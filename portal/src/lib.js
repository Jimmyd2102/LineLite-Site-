// Shared helpers for the team portal: database schema, PIN hashing, sessions, time zone math, HTML escaping.

export const TZ = 'America/Indiana/Indianapolis';
export const SESSION_DAYS = 30;
export const MAX_FAILED_LOGINS = 5;
export const LOCK_MINUTES = 15;
export const DOC_MAX_BYTES = 10 * 1024 * 1024;
export const CHUNK_CHARS = 1500000; // D1 caps one value at 2 MB, so files are stored as base64 pieces
export const DOC_CATEGORIES = ['Handbook', 'Policies', 'Safety', 'Training', 'Forms', 'Benefits', 'Other'];

// ── Access levels ──
// Field crew see the basics. Managers also see who's on the clock, applicants and manager docs.
// Admins see and edit everything.
export const ROLES = ['employee', 'manager', 'admin'];
export const ROLE_LABELS = { employee: 'Field crew', manager: 'Manager', admin: 'Admin' };
export const DOC_AUDIENCES = { all: 'Everyone', manager: 'Managers + admins', admin: 'Admins only' };
export function docAudiencesFor(role) {
  if (role === 'admin') return ['all', 'manager', 'admin'];
  if (role === 'manager') return ['all', 'manager'];
  return ['all'];
}
export const canSeeDoc = (role, visibility) => docAudiencesFor(role).includes(visibility || 'all');
// For SQL: the audiences a role may see, as a fixed list (never user input).
export const docAudienceSql = (role) => `(${docAudiencesFor(role).map((a) => `'${a}'`).join(', ')})`;

// Every table starts with team_ so it can't collide with the website's tables in the same database.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS team_employees (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    phone TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'employee',
    active INTEGER NOT NULL DEFAULT 1,
    pin_hash TEXT NOT NULL,
    pin_salt TEXT NOT NULL,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS team_sessions (
    token_hash TEXT PRIMARY KEY,
    employee_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS team_punches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL,
    clock_in INTEGER NOT NULL,
    clock_out INTEGER,
    in_lat REAL, in_lng REAL, in_acc REAL, in_geo_error TEXT,
    out_lat REAL, out_lng REAL, out_acc REAL, out_geo_error TEXT,
    note TEXT NOT NULL DEFAULT '',
    edited INTEGER NOT NULL DEFAULT 0,
    voided INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS team_punches_emp_in ON team_punches (employee_id, clock_in)`,
  // Every admin change to a punch is kept here (before + after), so time records can't be changed silently.
  `CREATE TABLE IF NOT EXISTS team_punch_edits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    punch_id INTEGER NOT NULL,
    editor_id INTEGER NOT NULL,
    edited_at INTEGER NOT NULL,
    reason TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS team_docs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    category TEXT NOT NULL,
    file_name TEXT NOT NULL,
    file_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    file_id TEXT NOT NULL,
    require_ack INTEGER NOT NULL DEFAULT 0,
    visibility TEXT NOT NULL DEFAULT 'all',
    uploaded_by INTEGER,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS team_doc_chunks (
    file_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (file_id, seq)
  )`,
  `CREATE TABLE IF NOT EXISTS team_doc_acks (
    doc_id INTEGER NOT NULL,
    employee_id INTEGER NOT NULL,
    acked_at INTEGER NOT NULL,
    PRIMARY KEY (doc_id, employee_id)
  )`,
  `CREATE TABLE IF NOT EXISTS team_posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    author_id INTEGER,
    created_at INTEGER NOT NULL
  )`,
  // Incident and HR reports filled out in the portal (see reports.js). Photos are stored like docs, in team_doc_chunks.
  `CREATE TABLE IF NOT EXISTS team_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    employee_id INTEGER NOT NULL,
    employee_name TEXT NOT NULL,
    data_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    dropbox_path TEXT,
    dropbox_error TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS team_report_files (
    report_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    file_name TEXT NOT NULL,
    file_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    file_id TEXT NOT NULL,
    PRIMARY KEY (report_id, seq)
  )`,
  `CREATE TABLE IF NOT EXISTS team_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
];

// Columns added after the portal first went live, so existing databases get them too.
async function migrate(env) {
  const { results } = await env.DB.prepare('PRAGMA table_info(team_docs)').all();
  if (!results.some((c) => c.name === 'visibility')) {
    await env.DB.prepare("ALTER TABLE team_docs ADD COLUMN visibility TEXT NOT NULL DEFAULT 'all'").run();
  }
  // pin_temp = 1 means the office set this PIN, so the employee is offered to choose their own at next login.
  const emp = await env.DB.prepare('PRAGMA table_info(team_employees)').all();
  if (!emp.results.some((c) => c.name === 'pin_temp')) {
    await env.DB.batch([
      env.DB.prepare('ALTER TABLE team_employees ADD COLUMN pin_temp INTEGER NOT NULL DEFAULT 0'),
      // Anyone added before this who hasn't logged in yet gets the prompt too
      env.DB.prepare('UPDATE team_employees SET pin_temp = 1 WHERE id NOT IN (SELECT employee_id FROM team_sessions)'),
    ]);
  }
}

let schemaReady = null;
export function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql))).then(() => migrate(env)).catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

// ── Text ──
export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function clean(value, max = 4000) {
  if (value === undefined || value === null) return '';
  return String(value).replace(/\u0000/g, '').trim().slice(0, max);
}

// Turns plain text into paragraphs with clickable links, phone numbers and emails.
export function richText(text) {
  return String(text || '')
    .split(/\n{2,}/)
    .map((para) => {
      let html = esc(para.trim());
      html = html.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
      html = html.replace(/\b([\w.+-]+@[\w-]+\.[\w.-]+)\b/g, '<a href="mailto:$1">$1</a>');
      html = html.replace(/(?<![\d/])(\(?\d{3}\)?[\s.-]?\d{3}[\s.-]\d{4})(?!\d)/g, (m) => `<a href="tel:${m.replace(/\D/g, '')}">${m}</a>`);
      return html ? `<p>${html.replace(/\n/g, '<br>')}</p>` : '';
    })
    .join('');
}

export function normalizePhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  return digits.length === 10 ? digits : '';
}

export function formatPhone(digits) {
  return digits && digits.length === 10 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : digits || '';
}

export const validPin = (pin) => /^\d{4,8}$/.test(pin);

// ── Crypto ──
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export function randomHex(bytes = 32) {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256(text) {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

export async function hashPin(pin, salt) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: 100000 },
    key,
    256,
  );
  return hex(bits);
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ── Time (everything is stored as UTC milliseconds, shown in Indiana time) ──
const partsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

function tzParts(ms) {
  const out = {};
  for (const p of partsFmt.formatToParts(new Date(ms))) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return out;
}

function tzOffset(ms) {
  const p = tzParts(ms);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

// Indiana wall-clock time -> UTC ms
export function zonedToUtc(y, m, d, h = 0, min = 0) {
  const guess = Date.UTC(y, m - 1, d, h, min);
  const off = tzOffset(guess);
  let t = guess - off;
  const off2 = tzOffset(t);
  if (off2 !== off) t = guess - off2;
  return t;
}

export function localDate(ms) {
  const p = tzParts(ms);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

// "2026-12-08T07:30" for <input type="datetime-local">
export function localInputValue(ms) {
  if (!ms) return '';
  const p = tzParts(ms);
  return `${localDate(ms)}T${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

export function parseLocalInput(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(value || ''));
  return m ? zonedToUtc(+m[1], +m[2], +m[3], +m[4], +m[5]) : null;
}

export function isDateStr(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
}

export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// Pay weeks run Monday through Sunday.
export function weekOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const start = addDays(dateStr, -((dow + 6) % 7));
  const days = Array.from({ length: 7 }, (_, i) => addDays(start, i));
  const toMs = (s) => {
    const [yy, mm, dd] = s.split('-').map(Number);
    return zonedToUtc(yy, mm, dd);
  };
  return { start, days, from: toMs(start), to: toMs(addDays(start, 7)) };
}

const fmt = (opts) => new Intl.DateTimeFormat('en-US', { timeZone: TZ, ...opts });
const timeFmt = fmt({ hour: 'numeric', minute: '2-digit' });
const dayFmt = fmt({ weekday: 'short', month: 'short', day: 'numeric' });
const dateTimeFmt = fmt({ month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const longDateFmt = fmt({ month: 'short', day: 'numeric', year: 'numeric' });

export const fmtTime = (ms) => (ms ? timeFmt.format(new Date(ms)) : '');
export const fmtDateTime = (ms) => (ms ? dateTimeFmt.format(new Date(ms)) : '');
export const fmtLongDate = (ms) => (ms ? longDateFmt.format(new Date(ms)) : '');
export function fmtDay(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return dayFmt.format(new Date(zonedToUtc(y, m, d, 12)));
}

export function fmtDuration(ms) {
  const mins = Math.max(0, Math.round(ms / 60000));
  return `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, '0')}m`;
}

export const hoursDecimal = (ms) => (Math.max(0, ms) / 3600000).toFixed(2);

export function mapLink(lat, lng) {
  return lat == null || lng == null ? '' : `https://www.google.com/maps?q=${lat},${lng}`;
}
