// Line Lite site Worker
// - Serves the static site from /public (Cloudflare static assets)
// - POST /api/apply  -> saves a job application to D1
// - POST /api/bid    -> saves a client bid request to D1
// - POST /api/subcontractor -> saves a subcontractor sign-up to D1
// - GET  /admin      -> password-protected list of submissions (+ CSV export, resume downloads, favorite applicants)
// - Optional: emails a notification for each submission if RESEND_API_KEY is set

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS applications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    full_name TEXT NOT NULL,
    email TEXT NOT NULL,
    phone TEXT NOT NULL,
    location TEXT,
    position TEXT,
    experience_years TEXT,
    drivers_license TEXT,
    start_date TEXT,
    experience TEXT,
    notes TEXT,
    willing_to_travel INTEGER NOT NULL DEFAULT 0,
    work_authorized INTEGER NOT NULL DEFAULT 0,
    consent INTEGER NOT NULL DEFAULT 0,
    ip TEXT,
    user_agent TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS bid_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    company TEXT NOT NULL,
    company_type TEXT,
    contact_name TEXT NOT NULL,
    title TEXT,
    email TEXT NOT NULL,
    phone TEXT NOT NULL,
    work_types TEXT,
    project_location TEXT,
    scope_size TEXT,
    start_timing TEXT,
    duration TEXT,
    prints_ready TEXT,
    crews_needed TEXT,
    details TEXT,
    referral TEXT,
    consent INTEGER NOT NULL DEFAULT 0,
    ip TEXT,
    user_agent TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS subcontractors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    company TEXT NOT NULL,
    company_website TEXT,
    contact_name TEXT NOT NULL,
    title TEXT,
    email TEXT NOT NULL,
    phone TEXT NOT NULL,
    home_base TEXT NOT NULL,
    years_in_business INTEGER,
    work_types TEXT,
    states_worked TEXT,
    travel TEXT,
    availability TEXT,
    crews_total INTEGER,
    crews_aerial INTEGER,
    crews_underground INTEGER,
    crews_splicing INTEGER,
    equipment TEXT,
    equipment_details TEXT,
    insurance_status TEXT,
    insurance_expires TEXT,
    coverages TEXT,
    liability_limits TEXT,
    certifications TEXT,
    recent_work TEXT,
    notes TEXT,
    referral TEXT,
    consent INTEGER NOT NULL DEFAULT 0,
    ip TEXT,
    user_agent TEXT
  )`,
  // Resume files, stored as base64 pieces because D1 caps a single value at 2 MB.
  `CREATE TABLE IF NOT EXISTS resume_chunks (
    file_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (file_id, seq)
  )`,
];

// Added after the applications table first went live, so existing databases need them too.
const APPLICATION_COLUMNS = [
  'resume_url TEXT',
  'resume_file_name TEXT',
  'resume_file_type TEXT',
  'resume_file_id TEXT',
  'favorite INTEGER NOT NULL DEFAULT 0',
];

const RESUME_MAX_BYTES = 5 * 1024 * 1024;
const RESUME_CHUNK_CHARS = 1500000;
const MAX_BODY_BYTES = 8 * 1024 * 1024; // 5 MB file as base64, plus the rest of the form
const RESUME_TYPES = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  rtf: 'application/rtf',
  txt: 'text/plain',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  heic: 'image/heic',
};

const FORMS = {
  apply: {
    table: 'applications',
    label: 'Job application',
    required: ['full_name', 'email', 'phone', 'location', 'position'],
    mustBeTrue: { work_authorized: 'Please confirm you are authorized to work in the U.S.', consent: 'Please check the consent box.' },
    text: ['full_name', 'email', 'phone', 'location', 'position', 'experience_years', 'drivers_license', 'start_date', 'experience', 'notes', 'resume_url'],
    bool: ['willing_to_travel', 'work_authorized', 'consent'],
    list: [],
    title: (d) => `New application: ${d.full_name} (${d.position || 'position n/a'})`,
  },
  bid: {
    table: 'bid_requests',
    label: 'Bid request',
    required: ['company', 'contact_name', 'email', 'phone', 'project_location', 'details'],
    mustBeTrue: { consent: 'Please check the consent box.' },
    text: ['company', 'company_type', 'contact_name', 'title', 'email', 'phone', 'project_location', 'scope_size', 'start_timing', 'duration', 'prints_ready', 'crews_needed', 'details', 'referral'],
    bool: ['consent'],
    list: ['work_types'],
    title: (d) => `New bid request: ${d.company} (${d.project_location || 'location n/a'})`,
  },
  sub: {
    table: 'subcontractors',
    label: 'Subcontractor sign-up',
    trap: 'fax_ext', // not "website": browsers could autofill that on a form that asks for one
    required: ['company', 'contact_name', 'email', 'phone', 'home_base', 'states_worked', 'crews_total', 'insurance_status'],
    mustBeTrue: { consent: 'Please check the consent box.' },
    text: ['company', 'company_website', 'contact_name', 'title', 'email', 'phone', 'home_base', 'states_worked', 'travel', 'availability', 'equipment_details', 'insurance_status', 'insurance_expires', 'liability_limits', 'certifications', 'recent_work', 'notes', 'referral'],
    number: ['years_in_business', 'crews_total', 'crews_aerial', 'crews_underground', 'crews_splicing'],
    bool: ['consent'],
    list: ['work_types', 'equipment', 'coverages'],
    title: (d) => `New subcontractor: ${d.company} (${d.home_base}, ${d.crews_total} ${d.crews_total === 1 ? 'crew' : 'crews'})`,
  },
};

const FIELD_NAMES = {
  full_name: 'name', contact_name: 'name', email: 'email', phone: 'phone', location: 'city & state',
  position: 'position', company: 'company name', project_location: 'project location', details: 'project details',
  home_base: 'home base', states_worked: 'states', crews_total: 'total crews', insurance_status: 'insurance status',
  years_in_business: 'years in business', crews_aerial: 'aerial crews', crews_underground: 'underground crews', crews_splicing: 'splicing crews',
};

let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = (async () => {
      await env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql)));
      for (const col of APPLICATION_COLUMNS) {
        try {
          await env.DB.prepare(`ALTER TABLE applications ADD COLUMN ${col}`).run();
        } catch (err) {
          if (!/duplicate column/i.test(String(err && err.message))) throw err;
        }
      }
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

function clean(value, max = 6000) {
  if (value === undefined || value === null) return '';
  return String(value).replace(/\u0000/g, '').trim().slice(0, max);
}

// Accepts "linkedin.com/in/x" or a full URL. Returns null if it isn't a web link.
function normalizeUrl(value) {
  if (!value) return '';
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`;
  try {
    const u = new URL(candidate);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !u.hostname.includes('.')) return null;
    return u.toString();
  } catch {
    return null;
  }
}

// Checks the uploaded resume. Returns { error } or { name, type, base64 }.
function parseResume(file) {
  if (!file || typeof file !== 'object' || typeof file.data !== 'string') return { error: 'We couldn\u2019t read your resume file' };
  const name = clean(file.name, 200).replace(/[\\/\r\n"]/g, '_');
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  const type = RESUME_TYPES[ext];
  if (!type) return { error: 'Resume must be a PDF, Word document, text file, or photo' };
  let bytes;
  try {
    bytes = atob(file.data).length;
  } catch {
    return { error: 'We couldn\u2019t read your resume file' };
  }
  if (!bytes) return { error: 'That resume file is empty' };
  if (bytes > RESUME_MAX_BYTES) return { error: 'Resume file must be 5 MB or smaller' };
  return { name, type, base64: file.data };
}

async function handleSubmit(kind, request, env, ctx) {
  const cfg = FORMS[kind];

  // Only accept posts from our own pages
  const origin = request.headers.get('origin');
  if (origin && new URL(origin).host !== new URL(request.url).host) {
    return json({ ok: false, error: 'Bad origin' }, 403);
  }

  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) {
    return json({ ok: false, error: 'Resume file must be 5 MB or smaller' }, 413);
  }

  let data;
  try {
    data = await request.json();
  } catch {
    return json({ ok: false, error: 'Invalid form data' }, 400);
  }
  if (!data || typeof data !== 'object') return json({ ok: false, error: 'Invalid form data' }, 400);

  // Bots: filled the hidden field, or submitted faster than a human could
  if (clean(data[cfg.trap || 'website']) || (typeof data._elapsed_ms === 'number' && data._elapsed_ms < 2500)) {
    return json({ ok: true });
  }

  const row = {};
  for (const f of cfg.text) row[f] = clean(data[f]);
  for (const f of cfg.number || []) {
    const v = clean(data[f], 10);
    if (v && !/^\d{1,3}$/.test(v)) return json({ ok: false, error: `Please enter a whole number for ${FIELD_NAMES[f] || f}` }, 400);
    row[f] = v ? Number(v) : null;
  }
  for (const f of cfg.bool) row[f] = data[f] === true || data[f] === 'on' || data[f] === 'true' ? 1 : 0;
  for (const f of cfg.list) {
    const arr = Array.isArray(data[f]) ? data[f] : data[f] ? [data[f]] : [];
    row[f] = arr.map((v) => clean(v, 100)).filter(Boolean).join(', ');
  }

  for (const f of cfg.required) {
    if (!row[f] && row[f] !== 0) return json({ ok: false, error: `Please fill in your ${FIELD_NAMES[f] || f}` }, 400);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email)) {
    return json({ ok: false, error: 'Please enter a valid email address' }, 400);
  }
  for (const [f, msg] of Object.entries(cfg.mustBeTrue)) {
    if (!row[f]) return json({ ok: false, error: msg }, 400);
  }
  if ((kind === 'bid' || kind === 'sub') && !row.work_types) {
    return json({ ok: false, error: 'Please pick at least one type of work' }, 400);
  }

  if (kind === 'sub') {
    const link = normalizeUrl(row.company_website);
    if (link === null) return json({ ok: false, error: 'Please check your website address, or leave it blank' }, 400);
    row.company_website = link;
  }

  let resume = null;
  if (kind === 'apply') {
    const link = normalizeUrl(row.resume_url);
    if (link === null) return json({ ok: false, error: 'Please check your resume link' }, 400);
    row.resume_url = link;

    if (data.resume_file) {
      resume = parseResume(data.resume_file);
      if (resume.error) return json({ ok: false, error: resume.error }, 400);
      row.resume_file_name = resume.name;
      row.resume_file_type = resume.type;
      row.resume_file_id = crypto.randomUUID();
    }
  }

  row.ip = request.headers.get('cf-connecting-ip') || '';
  row.user_agent = clean(request.headers.get('user-agent'), 300);

  try {
    await ensureSchema(env);
    const cols = Object.keys(row);
    const sql = `INSERT INTO ${cfg.table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
    const statements = [env.DB.prepare(sql).bind(...cols.map((c) => row[c]))];
    if (resume) {
      for (let i = 0, seq = 0; i < resume.base64.length; i += RESUME_CHUNK_CHARS, seq++) {
        statements.push(
          env.DB.prepare('INSERT INTO resume_chunks (file_id, seq, data) VALUES (?, ?, ?)')
            .bind(row.resume_file_id, seq, resume.base64.slice(i, i + RESUME_CHUNK_CHARS)),
        );
      }
    }
    // A batch is all-or-nothing, so an application is never saved with half a resume.
    const results = await env.DB.batch(statements);
    row.id = results[0].meta && results[0].meta.last_row_id;
  } catch (err) {
    console.error('D1 insert failed', err);
    return json({ ok: false, error: 'Server error' }, 500);
  }

  if (env.RESEND_API_KEY && env.NOTIFY_TO) {
    ctx.waitUntil(sendNotification(env, cfg, row, request, resume).catch((err) => console.error('Email failed', err)));
  }

  return json({ ok: true });
}

// ── Email notification (optional, via Resend) ──
async function sendNotification(env, cfg, row, request, resume) {
  const skip = new Set(['ip', 'user_agent', 'id', 'resume_file_type', 'resume_file_id']);
  const lines = Object.entries(row)
    .filter(([k]) => !skip.has(k))
    .map(([k, v]) => `<tr><td style="padding:4px 12px 4px 0;color:#666;vertical-align:top;white-space:nowrap">${esc(labelize(k))}</td><td style="padding:4px 0">${esc(BOOL_FIELDS.has(k) ? (v ? 'Yes' : 'No') : v).replace(/\n/g, '<br>')}</td></tr>`)
    .join('');
  const adminUrl = new URL('/admin', request.url).toString();
  const html = `<h2 style="font-family:sans-serif">${esc(cfg.label)}</h2><table style="font-family:sans-serif;font-size:14px">${lines}</table><p style="font-family:sans-serif"><a href="${adminUrl}">View all submissions</a></p>`;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      from: env.NOTIFY_FROM || 'Line Lite Website <onboarding@resend.dev>',
      to: env.NOTIFY_TO.split(',').map((s) => s.trim()),
      reply_to: row.email,
      subject: cfg.title(row),
      html,
      ...(resume ? { attachments: [{ filename: resume.name, content: resume.base64 }] } : {}),
    }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
}

// ── Admin ──
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
const BOOL_FIELDS = new Set(['willing_to_travel', 'work_authorized', 'consent']);
function fmtTime(t) {
  if (!t) return '';
  const d = new Date(String(t).replace(' ', 'T') + 'Z');
  if (isNaN(d)) return t;
  return d.toLocaleString('en-US', { timeZone: 'America/Indianapolis', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ET';
}
function fmtVal(k, v) {
  if (BOOL_FIELDS.has(k)) return v ? 'Yes' : 'No';
  if (k === 'created_at') return fmtTime(v);
  return v;
}
function fmtDetail(k, r) {
  if ((k === 'resume_url' || k === 'company_website') && r[k]) {
    return `<a href="${esc(r[k])}" target="_blank" rel="noopener noreferrer">${esc(r[k])}</a>`;
  }
  if (k === 'resume_file_name' && r.resume_file_id) {
    return `<a href="/admin/resume?id=${encodeURIComponent(r.resume_file_id)}">${esc(r.resume_file_name)}</a>`;
  }
  return esc(fmtVal(k, r[k]));
}
function labelize(k) {
  return k.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a), y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

function checkAuth(request, env) {
  if (!env.ADMIN_PASSWORD) return 'disabled';
  const header = request.headers.get('authorization') || '';
  if (!header.startsWith('Basic ')) return false;
  let decoded = '';
  try { decoded = atob(header.slice(6)); } catch { return false; }
  const pass = decoded.slice(decoded.indexOf(':') + 1);
  return timingSafeEqual(pass, env.ADMIN_PASSWORD);
}

const pickKind = (v) => (v === 'bid' || v === 'sub' ? v : 'apply');

async function handleAdmin(request, env, url) {
  const auth = checkAuth(request, env);
  if (auth === 'disabled') {
    return new Response('Admin is turned off. Add an ADMIN_PASSWORD secret to this Worker in Cloudflare to turn it on.', { status: 503 });
  }
  if (!auth) {
    return new Response('Login required', {
      status: 401,
      headers: { 'www-authenticate': 'Basic realm="Line Lite admin", charset="UTF-8"' },
    });
  }

  await ensureSchema(env);

  if (url.pathname === '/admin/favorite') {
    if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405);
    // The browser re-sends the admin login by itself, so another site must not be able to post here.
    const origin = request.headers.get('origin');
    if (!origin || new URL(origin).host !== url.host) return json({ ok: false, error: 'Bad origin' }, 403);
    const body = await request.json().catch(() => null);
    const id = body && body.id;
    if (!Number.isInteger(id) || typeof body.favorite !== 'boolean') return json({ ok: false, error: 'Invalid request' }, 400);
    const result = await env.DB.prepare('UPDATE applications SET favorite = ? WHERE id = ?').bind(body.favorite ? 1 : 0, id).run();
    if (!result.meta.changes) return json({ ok: false, error: 'Application not found' }, 404);
    return json({ ok: true });
  }

  if (url.pathname === '/admin/export') {
    const kind = pickKind(url.searchParams.get('type'));
    const favOnly = kind === 'apply' && url.searchParams.get('fav') === '1';
    const { results } = await env.DB.prepare(`SELECT * FROM ${FORMS[kind].table} ${favOnly ? 'WHERE favorite = 1' : ''} ORDER BY id DESC`).all();
    const cols = results.length ? Object.keys(results[0]) : [];
    // A leading = + - @ would run as a formula in Excel, so those cells get a ' in front.
    const csvCell = (v) => `"${String(v ?? '').replace(/^(?=[=+\-@])/, "'").replace(/"/g, '""')}"`;
    const csv = [cols.join(','), ...results.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\r\n');
    return new Response(csv, {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="linelite-${{ apply: 'applications', bid: 'bid-requests', sub: 'subcontractors' }[kind]}.csv"`,
        'cache-control': 'no-store',
      },
    });
  }

  if (url.pathname === '/admin/resume') {
    const id = url.searchParams.get('id') || '';
    const app = await env.DB.prepare('SELECT resume_file_name, resume_file_type FROM applications WHERE resume_file_id = ?').bind(id).first();
    if (!id || !app) return new Response('Resume not found', { status: 404 });
    const { results } = await env.DB.prepare('SELECT data FROM resume_chunks WHERE file_id = ? ORDER BY seq').bind(id).all();
    const binary = atob(results.map((c) => c.data).join(''));
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    // Always a download, never opened on this site: these files come from the public.
    return new Response(bytes, {
      headers: {
        'content-type': app.resume_file_type || 'application/octet-stream',
        'content-disposition': `attachment; filename="${app.resume_file_name.replace(/[^\w.() -]/g, '_')}"`,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      },
    });
  }

  const tab = pickKind(url.searchParams.get('tab'));
  const isApply = tab === 'apply';
  const favOnly = isApply && url.searchParams.get('fav') === '1';
  const [apps, bids, subs, favs] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) AS n FROM applications').first(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM bid_requests').first(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM subcontractors').first(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM applications WHERE favorite = 1').first(),
  ]);
  const { results } = await env.DB.prepare(`SELECT * FROM ${FORMS[tab].table} ${favOnly ? 'WHERE favorite = 1' : ''} ORDER BY id DESC LIMIT 500`).all();

  const summary = {
    apply: (r) => [r.full_name, r.position, r.location, r.phone, r.email],
    bid: (r) => [r.company, r.contact_name, r.project_location, r.work_types, r.phone, r.email],
    sub: (r) => [r.company, r.home_base, `${r.crews_total} ${r.crews_total === 1 ? 'crew' : 'crews'}`, r.work_types, r.insurance_status, r.phone],
  }[tab];
  const heads = {
    apply: ['Name', 'Position', 'Location', 'Phone', 'Email'],
    bid: ['Company', 'Contact', 'Location', 'Work', 'Phone', 'Email'],
    sub: ['Company', 'Home base', 'Crews', 'Work', 'Insurance', 'Phone'],
  }[tab];

  const rows = results.map((r) => {
    const detail = Object.entries(r)
      .filter(([k]) => !['id', 'resume_file_type', 'resume_file_id', 'favorite'].includes(k))
      .map(([k]) => `<div class="kv"><span>${esc(labelize(k))}</span><p>${fmtDetail(k, r)}</p></div>`)
      .join('');
    const star = isApply
      ? `<button type="button" class="fav" data-id="${r.id}" aria-pressed="${r.favorite ? 'true' : 'false'}" aria-label="Favorite ${esc(r.full_name)}" title="Favorite">\u2605</button>`
      : '';
    return `<details><summary><span class="date">${esc(fmtTime(r.created_at))}</span>${summary(r)
      .map((v) => `<span>${esc(v)}</span>`)
      .join('')}${star}</summary><div class="detail">${detail}</div></details>`;
  }).join('');

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Submissions | Line Lite</title><link rel="icon" href="/favicon.ico"><meta name="robots" content="noindex">
<style>
:root{--pink:#e8006f;--cyan:#00b4d8;--dark:#12131a;--dark2:#1a1b25;--line:rgba(255,255,255,.09)}
*{box-sizing:border-box}body{margin:0;background:var(--dark);color:#fff;font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
header{display:flex;align-items:center;gap:12px;padding:16px;border-bottom:3px solid var(--pink)}
header img{width:36px;height:36px}header b{font-size:18px;letter-spacing:.5px;text-transform:uppercase}
main{max-width:1200px;margin:0 auto;padding:20px 16px 60px}
.tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px;align-items:center}
.tabs a{color:#fff;text-decoration:none;padding:8px 14px;border:1px solid var(--line);border-radius:3px}
.tabs a.on{background:var(--pink);border-color:var(--pink)}.tabs .favs{color:#ffc53d;border-color:rgba(255,197,61,.4)}.tabs .favs.on{background:#ffc53d;border-color:#ffc53d;color:var(--dark)}.tabs .csv{margin-left:auto;color:var(--cyan);border-color:rgba(0,180,216,.4)}
.head,summary{display:grid;grid-template-columns:175px repeat(${heads.length},minmax(0,1fr))${isApply ? ' 36px' : ''};gap:12px;padding:10px 12px}
.head{color:#9a9aaa;font-size:12px;text-transform:uppercase;letter-spacing:1px}
details{border-top:1px solid var(--line)}summary{cursor:pointer;list-style:none}summary::-webkit-details-marker{display:none}
summary:hover{background:var(--dark2)}summary span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.date{color:#9a9aaa}
.detail{background:var(--dark2);padding:12px 16px;display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:10px 24px}
.kv span{color:#9a9aaa;font-size:12px;text-transform:uppercase;letter-spacing:1px}.kv p{margin:2px 0 0;white-space:pre-wrap;word-break:break-word}.kv a{color:var(--cyan)}
.empty{color:#9a9aaa;padding:30px 12px}
#search{width:100%;margin-bottom:12px;padding:11px 14px;background:var(--dark2);border:1px solid var(--line);border-radius:3px;color:#fff;font:inherit;font-size:16px}
.fav{width:36px;height:36px;margin:-6px 0;padding:0;background:none;border:0;color:#55566a;font-size:22px;line-height:1;cursor:pointer}
.fav:hover{color:#ffc53d}.fav[aria-pressed="true"]{color:#ffc53d}
@media(max-width:800px){.head{display:none}summary{grid-template-columns:1fr;position:relative;padding-right:56px}summary span:nth-child(n+5){display:none}.fav{position:absolute;top:8px;right:6px;width:44px;height:44px;margin:0}}
</style></head><body>
<header><img src="/img/logo.png" alt=""><b>Line Lite · Submissions</b></header>
<main>
<div class="tabs">
<a href="/admin?tab=apply" class="${tab === 'apply' ? 'on' : ''}">Job applications (${apps.n})</a>
<a href="/admin?tab=bid" class="${tab === 'bid' ? 'on' : ''}">Bid requests (${bids.n})</a>
<a href="/admin?tab=sub" class="${tab === 'sub' ? 'on' : ''}">Subcontractors (${subs.n})</a>
${isApply ? `<a class="favs ${favOnly ? 'on' : ''}" href="/admin?tab=apply${favOnly ? '' : '&fav=1'}">\u2605 Favorites (<span id="fav-count">${favs.n}</span>)</a>` : ''}
<a class="csv" href="/admin/export?type=${tab}${favOnly ? '&fav=1' : ''}">Download CSV</a>
</div>
${tab === 'sub' ? '<input id="search" type="search" placeholder="Search subs: state, city, boring, splicing, bucket trucks…" aria-label="Search subcontractors">' : ''}
<div class="head"><span>Received</span>${heads.map((h) => `<span>${h}</span>`).join('')}${isApply ? '<span></span>' : ''}</div>
${rows || `<div class="empty">${favOnly ? 'No favorites yet. Tap the star on an applicant to add them.' : 'Nothing here yet.'}</div>`}
</main>
<script>
// Every word typed has to appear somewhere in the sub's details
const search = document.getElementById('search');
if (search) search.addEventListener('input', () => {
  const words = search.value.toLowerCase().split(/[\\s,]+/).filter(Boolean);
  document.querySelectorAll('details').forEach((d) => {
    const text = [...d.querySelectorAll('.kv p')].map((p) => p.textContent).join(' ').toLowerCase();
    d.hidden = !words.every((w) => w.length === 2 ? new RegExp('\\\\b' + w.replace(/\\W/g, '') + '\\\\b').test(text) : text.includes(w));
  });
});
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('.fav');
  if (!btn) return;
  e.preventDefault(); // Don't open the row
  if (btn.disabled) return;
  const on = btn.getAttribute('aria-pressed') !== 'true';
  const count = document.getElementById('fav-count');
  const show = (state, delta) => {
    btn.setAttribute('aria-pressed', String(state));
    count.textContent = Number(count.textContent) + delta;
  };
  show(on, on ? 1 : -1);
  btn.disabled = true;
  try {
    const res = await fetch('/admin/favorite', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: Number(btn.dataset.id), favorite: on }),
    });
    if (!res.ok) throw new Error(res.status);
  } catch {
    show(!on, on ? -1 : 1);
    btn.title = 'Could not save. Try again.';
  }
  btn.disabled = false;
});
</script>
</body></html>`;
  return new Response(html, {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    // Never handle passwords or form data over plain http
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(url.hostname)) {
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 301);
    }

    // Old Wix URLs
    if (path === '/apply-today') return Response.redirect(new URL('/apply', url).toString(), 301);

    const kind = { '/api/apply': 'apply', '/api/bid': 'bid', '/api/subcontractor': 'sub' }[path];
    if (kind) {
      if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405);
      return handleSubmit(kind, request, env, ctx);
    }

    if (path === '/admin' || path === '/admin/export' || path === '/admin/resume' || path === '/admin/favorite') {
      try {
        return await handleAdmin(request, env, url);
      } catch (err) {
        console.error('Admin error', err);
        return new Response('Something went wrong loading submissions. Check that the D1 database is bound as DB.', { status: 500 });
      }
    }

    return env.ASSETS.fetch(request);
  },
};
