// Line Lite team portal (team.linelite.net)
// Employees log in with their phone number + PIN to clock in/out (with GPS), see their hours,
// read company info and announcements, and open company documents like the handbook.
// Admins manage employees, timesheets (every edit is logged), documents and company info.
// Data lives in the same D1 database as the website, in tables that start with team_.

import {
  ensureSchema, esc, clean, richText, normalizePhone, formatPhone, validPin, randomHex, sha256, hashPin, safeEqual,
  localDate, localInputValue, parseLocalInput, isDateStr, addDays, weekOf, fmtTime, fmtDateTime, fmtLongDate, fmtDay,
  fmtDuration, hoursDecimal, mapLink, SESSION_DAYS, MAX_FAILED_LOGINS, LOCK_MINUTES, DOC_MAX_BYTES, CHUNK_CHARS, DOC_CATEGORIES,
  ROLES, ROLE_LABELS, DOC_AUDIENCES, canSeeDoc, docAudienceSql,
} from './lib.js';
import { layout, adminTabs } from './views.js';
import { FORMS, formsPage, formPage, submitForm, reportPage, reportPdf, reportPhoto, adminReports, retryDropbox, dropboxConnect, dropboxCallback } from './reports.js';

const COOKIE = 'tl_session';
const CABLE_LEDGER_URL = 'https://app.cableledger.com';

// Big link card to Cable Ledger, where crews do their daily production reports.
function cableLedgerCard(note) {
  return `<a href="${CABLE_LEDGER_URL}" target="_blank" rel="noopener" class="card" style="display:flex;align-items:center;gap:14px;text-decoration:none;color:#fff;border-color:rgba(103,173,126,.45)">
<img src="/cable-ledger.png" alt="" width="52" height="52" style="border-radius:12px;flex:none">
<div style="flex:1;min-width:0"><h3>Cable Ledger</h3><div class="muted">${note}</div></div>
<span class="btn small" style="background:#67ad7e">Open \u2192</span></a>`;
}
const LONG_SHIFT_MS = 14 * 3600000; // flag shifts left open longer than this
const DOC_TYPES = {
  pdf: 'application/pdf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain', csv: 'text/csv', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic',
};

// ── Small response helpers ──
function redirect(location, flash) {
  let target = location;
  if (flash) target += (target.includes('?') ? '&' : '?') + `${flash.type}=${encodeURIComponent(flash.text)}`;
  return new Response(null, { status: 303, headers: { location: target, 'cache-control': 'no-store' } });
}
const ok = (text) => ({ type: 'ok', text });
const err = (text) => ({ type: 'err', text });
const notFound = () => new Response('Not found', { status: 404, headers: { 'x-robots-tag': 'noindex' } });

function flashFrom(url) {
  if (url.searchParams.get('ok')) return ok(url.searchParams.get('ok').slice(0, 200));
  if (url.searchParams.get('err')) return err(url.searchParams.get('err').slice(0, 200));
  return null;
}

function cookieHeader(value, maxAge) {
  return `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

function readCookie(request) {
  const m = (request.headers.get('cookie') || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{64})`));
  return m ? m[1] : null;
}

async function form(request) {
  const fd = await request.formData();
  const out = {};
  for (const [k, v] of fd.entries()) out[k] = typeof v === 'string' ? v : v;
  return out;
}

// ── Sessions ──
async function currentUser(request, env) {
  const token = readCookie(request);
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT e.id, e.name, e.phone, e.title, e.role, e.pin_temp FROM team_sessions s
     JOIN team_employees e ON e.id = s.employee_id
     WHERE s.token_hash = ? AND s.expires_at > ? AND e.active = 1`,
  ).bind(await sha256(token), Date.now()).first();
  return row || null;
}

async function startSession(env, employeeId, location) {
  const token = randomHex(32);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM team_sessions WHERE expires_at < ?').bind(now),
    env.DB.prepare('INSERT INTO team_sessions (token_hash, employee_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .bind(await sha256(token), employeeId, now, now + SESSION_DAYS * 86400000),
  ]);
  return new Response(null, {
    status: 303,
    headers: { location, 'set-cookie': cookieHeader(token, SESSION_DAYS * 86400), 'cache-control': 'no-store' },
  });
}

// ── Login ──
function loginPage(flash, phone = '') {
  return layout({
    title: 'Log in',
    flash,
    body: `<div style="max-width:380px;margin:30px auto 0">
<h1>Employee login</h1><p class="sub">Use the phone number and PIN Line Lite gave you.</p>
<form method="post" action="/login" class="card">
<label for="phone">Phone number</label><input id="phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" required value="${esc(phone)}">
<label for="pin">PIN</label><input id="pin" name="pin" type="password" inputmode="numeric" pattern="[0-9]*" autocomplete="current-password" required>
<button class="btn block" style="margin-top:18px">Log in</button>
</form>
<p class="muted" style="text-align:center">Forgot your PIN? Ask the office to reset it.</p></div>`,
  });
}

async function handleLogin(request, env) {
  const data = await form(request);
  const phone = normalizePhone(data.phone);
  const pin = clean(data.pin, 20);
  const wrong = () => loginPage(err('That phone number or PIN isn’t right.'), data.phone);
  if (!phone || !pin) return wrong();

  const emp = await env.DB.prepare('SELECT * FROM team_employees WHERE phone = ? AND active = 1').bind(phone).first();
  if (!emp) return wrong();
  const now = Date.now();
  if (emp.locked_until > now) {
    const mins = Math.ceil((emp.locked_until - now) / 60000);
    return loginPage(err(`Too many wrong tries. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`), data.phone);
  }
  if (!safeEqual(await hashPin(pin, emp.pin_salt), emp.pin_hash)) {
    const attempts = emp.failed_attempts + 1;
    const locked = attempts >= MAX_FAILED_LOGINS;
    await env.DB.prepare('UPDATE team_employees SET failed_attempts = ?, locked_until = ? WHERE id = ?')
      .bind(locked ? 0 : attempts, locked ? now + LOCK_MINUTES * 60000 : 0, emp.id).run();
    if (locked) return loginPage(err(`Too many wrong tries. Try again in ${LOCK_MINUTES} minutes.`), data.phone);
    return wrong();
  }
  await env.DB.prepare('UPDATE team_employees SET failed_attempts = 0, locked_until = 0 WHERE id = ?').bind(emp.id).run();
  return startSession(env, emp.id, emp.pin_temp ? '/pin' : '/');
}

async function handleLogout(request, env) {
  const token = readCookie(request);
  if (token) await env.DB.prepare('DELETE FROM team_sessions WHERE token_hash = ?').bind(await sha256(token)).run();
  return new Response(null, { status: 303, headers: { location: '/login', 'set-cookie': cookieHeader('', 0) } });
}

// ── First-time setup: creates the first admin, protected by the ADMIN_PASSWORD secret ──
async function handleSetup(request, env, url) {
  const admins = await env.DB.prepare("SELECT COUNT(*) AS n FROM team_employees WHERE role = 'admin'").first();
  if (admins.n > 0) return redirect('/login');
  if (!env.ADMIN_PASSWORD) {
    return layout({ title: 'Setup', body: '<h1>Setup</h1><p class="sub">Add the ADMIN_PASSWORD secret to this Worker in Cloudflare first.</p>' });
  }
  let flash = flashFrom(url);
  let data = {};
  if (request.method === 'POST') {
    data = await form(request);
    const phone = normalizePhone(data.phone);
    const name = clean(data.name, 100);
    const pin = clean(data.pin, 20);
    if (!safeEqual(await sha256(clean(data.password, 200)), await sha256(env.ADMIN_PASSWORD))) flash = err('Setup password is wrong.');
    else if (!name) flash = err('Enter your name.');
    else if (!phone) flash = err('Enter a 10-digit phone number.');
    else if (!validPin(pin)) flash = err('PIN must be 4 to 8 digits.');
    else {
      const salt = randomHex(16);
      const res = await env.DB.prepare(
        "INSERT INTO team_employees (name, phone, title, role, pin_hash, pin_salt, created_at) VALUES (?, ?, ?, 'admin', ?, ?, ?)",
      ).bind(name, phone, clean(data.title, 100), await hashPin(pin, salt), salt, Date.now()).run();
      return startSession(env, res.meta.last_row_id, '/admin/people?ok=' + encodeURIComponent('You’re set up. Now add your employees.'));
    }
  }
  return layout({
    title: 'Setup',
    flash,
    body: `<div style="max-width:420px;margin:20px auto 0"><h1>Set up the team portal</h1>
<p class="sub">Create the first admin account. You’ll only see this page once.</p>
<form method="post" class="card">
<label>Setup password (the ADMIN_PASSWORD secret)</label><input name="password" type="password" required>
<label>Your name</label><input name="name" required value="${esc(data.name || '')}">
<label>Title</label><input name="title" value="${esc(data.title || '')}" placeholder="e.g. Co-founder / HR">
<label>Your phone number</label><input name="phone" type="tel" required value="${esc(data.phone || '')}">
<label>Choose a PIN (4–8 digits)</label><input name="pin" type="password" inputmode="numeric" pattern="[0-9]*" required>
<button class="btn block" style="margin-top:18px">Create admin account</button></form></div>`,
  });
}

// ── Punches ──
const openPunchSql = 'SELECT * FROM team_punches WHERE employee_id = ? AND clock_out IS NULL AND voided = 0 ORDER BY clock_in DESC LIMIT 1';

async function weekPunches(env, employeeId, week) {
  const { results } = await env.DB.prepare(
    'SELECT * FROM team_punches WHERE employee_id = ? AND voided = 0 AND clock_in >= ? AND clock_in < ? ORDER BY clock_in',
  ).bind(employeeId, week.from, week.to).all();
  return results;
}

const punchMs = (p, now) => (p.clock_out || now) - p.clock_in;

function byDay(punches, now) {
  const days = {};
  for (const p of punches) {
    const d = localDate(p.clock_in);
    (days[d] ||= []).push(p);
  }
  const total = punches.reduce((sum, p) => sum + punchMs(p, now), 0);
  return { days, total };
}

function num(v) {
  const n = Number(v);
  return v === '' || v === undefined || v === null || !Number.isFinite(n) ? null : n;
}

async function handleClock(request, env, user) {
  const data = await form(request);
  const now = Date.now();
  const open = await env.DB.prepare(openPunchSql).bind(user.id).first();
  const lat = num(data.lat), lng = num(data.lng), acc = num(data.acc);
  const geoError = lat === null ? clean(data.geo_error, 100) || 'No location' : null;

  if (data.action === 'in') {
    if (open) return redirect('/', err('You’re already clocked in.'));
    await env.DB.prepare(
      'INSERT INTO team_punches (employee_id, clock_in, in_lat, in_lng, in_acc, in_geo_error, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(user.id, now, lat, lng, acc, geoError, clean(data.note, 300), now).run();
    return redirect('/', ok(`Clocked in at ${fmtTime(now)}.`));
  }
  if (data.action === 'out') {
    if (!open) return redirect('/', err('You’re not clocked in.'));
    const note = [open.note, clean(data.note, 300)].filter(Boolean).join(' / ');
    await env.DB.prepare(
      'UPDATE team_punches SET clock_out = ?, out_lat = ?, out_lng = ?, out_acc = ?, out_geo_error = ?, note = ? WHERE id = ?',
    ).bind(now, lat, lng, acc, geoError, note, open.id).run();
    return redirect('/', ok(`Clocked out at ${fmtTime(now)}. Shift: ${fmtDuration(now - open.clock_in)}.`));
  }
  return redirect('/');
}

async function homePage(env, user, url) {
  const now = Date.now();
  const open = await env.DB.prepare(openPunchSql).bind(user.id).first();
  const week = weekOf(localDate(now));
  const { days, total } = byDay(await weekPunches(env, user.id, week), now);
  const today = (days[localDate(now)] || []).reduce((s, p) => s + punchMs(p, now), 0);
  const post = await env.DB.prepare('SELECT * FROM team_posts ORDER BY created_at DESC LIMIT 1').first();
  const needAck = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM team_docs d WHERE d.require_ack = 1 AND d.visibility IN ${docAudienceSql(user.role)} AND NOT EXISTS (SELECT 1 FROM team_doc_acks a WHERE a.doc_id = d.id AND a.employee_id = ?)`,
  ).bind(user.id).first();

  const status = open
    ? `<span class="pill in">On the clock</span><div class="cond" style="font-size:54px;font-weight:800;line-height:1;margin:14px 0 6px" id="timer" data-since="${open.clock_in}">${fmtDuration(now - open.clock_in)}</div>
       <div class="muted">Clocked in at ${fmtTime(open.clock_in)}${open.clock_in < now - 86400000 ? ` on ${fmtDateTime(open.clock_in)}` : ''}</div>`
    : `<span class="pill out">Off the clock</span><div class="cond" style="font-size:40px;font-weight:800;line-height:1.1;margin:14px 0 6px">${fmtTime(now)}</div>
       <div class="muted">${fmtDay(localDate(now))}</div>`;

  const body = `
<h1>Hey ${esc(user.name.split(' ')[0])}</h1><p class="sub">${fmtDay(localDate(now))}</p>
${needAck.n ? `<a href="/docs" class="flash err" style="display:block;text-decoration:none">You have ${needAck.n} document${needAck.n === 1 ? '' : 's'} to read and sign. Tap to open.</a>` : ''}
<div class="card" id="a2hs" style="display:none;border-color:var(--cyan)"><div class="row" style="justify-content:space-between;flex-wrap:nowrap">
<div><b>Put Line Lite on your home screen</b><div class="muted">Opens like an app with the company logo.</div></div>
<div class="row" style="flex-wrap:nowrap"><a class="btn small" href="/install">Show me</a><button type="button" class="linkbtn" id="a2hs-x" aria-label="Dismiss" style="font-size:22px;color:var(--gray)">×</button></div></div></div>
<div class="card" style="text-align:center;padding:26px 18px">
  ${status}
  <form method="post" action="/clock" id="clockform" style="margin-top:22px">
    <input type="hidden" name="action" value="${open ? 'out' : 'in'}">
    <input type="hidden" name="lat"><input type="hidden" name="lng"><input type="hidden" name="acc"><input type="hidden" name="geo_error">
    <input name="note" placeholder="Note (optional): job, truck, etc." maxlength="300" style="margin-bottom:12px">
    <button class="btn block" style="font-size:22px;padding:20px;${open ? 'background:#2a2b3a;border:2px solid var(--pink)' : ''}">${open ? 'Clock out' : 'Clock in'}</button>
  </form>
  <p class="muted" style="margin-top:10px">Your location is saved when you clock in and out.</p>
</div>
${cableLedgerCard(open ? 'You\u2019re on the clock. Start or update today\u2019s daily report.' : 'Daily reports, prints and mapping.')}
<div class="grid2">
  <div class="card"><div class="muted">Today</div><div class="cond" style="font-size:30px;font-weight:800">${fmtDuration(today)}</div></div>
  <div class="card"><div class="muted">This week</div><div class="cond" style="font-size:30px;font-weight:800">${fmtDuration(total)}</div></div>
</div>
${post ? `<h2>Latest from the office</h2><a href="/info" class="card" style="display:block;color:#fff;text-decoration:none"><h3>${esc(post.title)}</h3><div class="muted">${fmtLongDate(post.created_at)}</div><div class="prose" style="margin-top:8px;max-height:7.5em;overflow:hidden">${richText(post.body)}</div></a>` : ''}
<script>
(() => {
  const t = document.getElementById('timer');
  if (t) {
    const since = Number(t.dataset.since);
    const tick = () => { const m = Math.max(0, Math.floor((Date.now() - since) / 60000)); t.textContent = Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm'; };
    setInterval(tick, 15000);
  }
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  let hidden = false; try { hidden = localStorage.getItem('a2hs-hide') === '1'; } catch {}
  if (!standalone && !hidden && /iPhone|iPad|iPod|Android/.test(navigator.userAgent)) {
    document.getElementById('a2hs').style.display = 'block';
    document.getElementById('a2hs-x').onclick = () => { document.getElementById('a2hs').style.display = 'none'; try { localStorage.setItem('a2hs-hide', '1'); } catch {} };
  }
  const f = document.getElementById('clockform');
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    const b = f.querySelector('button');
    if (b.disabled) return;
    b.disabled = true; b.textContent = 'Getting your location…';
    const send = (vals) => { for (const k in vals) f.elements[k].value = vals[k]; b.textContent = 'Saving…'; f.submit(); };
    if (!navigator.geolocation) return send({ geo_error: 'Not supported on this phone' });
    navigator.geolocation.getCurrentPosition(
      (p) => send({ lat: p.coords.latitude, lng: p.coords.longitude, acc: Math.round(p.coords.accuracy) }),
      (er) => send({ geo_error: er.code === 1 ? 'Location blocked' : er.code === 3 ? 'Location timed out' : 'Location unavailable' }),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  });
})();
</script>`;
  return layout({ title: 'Clock', body, user, active: 'clock', flash: flashFrom(url) });
}

function weekNav(base, week, extra = '') {
  const label = `${fmtDay(week.days[0])} – ${fmtDay(week.days[6])}`;
  const isCurrent = week.start === weekOf(localDate(Date.now())).start;
  return `<div class="weeknav"><a class="btn alt small" href="${base}?week=${addDays(week.start, -7)}${extra}">← Prev</a>
<b>${label}</b>${isCurrent ? '<span class="btn alt small" style="visibility:hidden">Next →</span>' : `<a class="btn alt small" href="${base}?week=${addDays(week.start, 7)}${extra}">Next →</a>`}</div>`;
}

function weekParam(url) {
  const w = url.searchParams.get('week');
  return weekOf(isDateStr(w) ? w : localDate(Date.now()));
}

async function hoursPage(env, user, url) {
  const now = Date.now();
  const week = weekParam(url);
  const { days, total } = byDay(await weekPunches(env, user.id, week), now);
  const rows = week.days.map((d) => {
    const list = days[d] || [];
    const dayTotal = list.reduce((s, p) => s + punchMs(p, now), 0);
    const shifts = list.map((p) => `${fmtTime(p.clock_in)} – ${p.clock_out ? fmtTime(p.clock_out) : '<span class="pill in">now</span>'}${p.edited ? ' <span class="pill info">edited</span>' : ''}`).join('<br>');
    return `<tr><td><b>${fmtDay(d)}</b></td><td>${shifts || '<span class="muted">—</span>'}</td><td class="num">${list.length ? fmtDuration(dayTotal) : ''}</td></tr>`;
  }).join('');
  const body = `<h1>My hours</h1><p class="sub">Weeks run Monday to Sunday. If something looks wrong, tell the office.</p>
${weekNav('/hours', week)}
<div class="card scroll"><table><thead><tr><th>Day</th><th>Shifts</th><th class="num">Hours</th></tr></thead><tbody>${rows}</tbody>
<tfoot><tr><td colspan="2">Week total</td><td class="num">${fmtDuration(total)}</td></tr></tfoot></table></div>`;
  return layout({ title: 'My hours', body, user, active: 'hours', flash: flashFrom(url) });
}

// ── Company info ──
async function getSetting(env, key) {
  const row = await env.DB.prepare('SELECT value FROM team_settings WHERE key = ?').bind(key).first();
  return row ? row.value : '';
}

async function infoPage(env, user, url) {
  const info = await getSetting(env, 'company_info');
  const { results: posts } = await env.DB.prepare(
    'SELECT p.*, e.name AS author FROM team_posts p LEFT JOIN team_employees e ON e.id = p.author_id ORDER BY p.created_at DESC LIMIT 30',
  ).all();
  const body = `<h1>Company info</h1><p class="sub">Contacts, policies and news from the office.</p>
<div class="card prose">${info ? richText(info) : '<p class="muted">Nothing here yet.</p>'}</div>
${cableLedgerCard('Daily production reports, prints and mapping.')}
<h2>Announcements</h2>
${posts.map((p) => `<div class="card"><h3>${esc(p.title)}</h3><div class="muted">${fmtLongDate(p.created_at)}${p.author ? ` · ${esc(p.author)}` : ''}</div><div class="prose" style="margin-top:8px">${richText(p.body)}</div></div>`).join('') || '<p class="muted">No announcements yet.</p>'}`;
  return layout({ title: 'Company info', body, user, active: 'info', flash: flashFrom(url) });
}

// ── Documents ──
const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

async function docsPage(env, user, url) {
  const { results: docs } = await env.DB.prepare(
    `SELECT d.*, a.acked_at FROM team_docs d LEFT JOIN team_doc_acks a ON a.doc_id = d.id AND a.employee_id = ?
     WHERE d.visibility IN ${docAudienceSql(user.role)} ORDER BY d.title COLLATE NOCASE`,
  ).bind(user.id).all();
  const groups = DOC_CATEGORIES.map((cat) => {
    const list = docs.filter((d) => d.category === cat);
    if (!list.length) return '';
    return `<h2>${cat}</h2>${list.map((d) => `<div class="card">
<div class="row" style="justify-content:space-between"><div><h3>${esc(d.title)}</h3>${user.role !== 'employee' && d.visibility !== 'all' ? `<span class="pill info">${DOC_AUDIENCES[d.visibility]}</span>` : ''}<div class="muted">${esc(d.file_name)} · ${fmtSize(d.size)} · ${fmtLongDate(d.created_at)}</div></div>
<a class="btn small alt" href="${openHref(d)}" target="_blank" rel="noopener">Open</a></div>
${d.require_ack ? (d.acked_at
    ? `<div style="margin-top:10px"><span class="pill in">Signed ${fmtLongDate(d.acked_at)}</span></div>`
    : `<form method="post" action="/docs/${d.id}/ack" style="margin-top:12px;border-top:1px solid var(--line);padding-top:12px">
<label class="check"><input type="checkbox" name="agree" required>I have read and understand this document.</label>
<button class="btn small" style="margin-top:10px">Sign</button></form>`) : ''}
</div>`).join('')}`;
  }).join('');
  const forms = `<a href="/forms" class="card" style="display:block;text-decoration:none;color:#fff;border-color:rgba(232,0,111,.45)">
<div class="row" style="justify-content:space-between"><div><h3>Fill out a form</h3><div class="muted">${Object.values(FORMS).map((f) => f.title).join(' · ')}</div></div><span class="btn small">Open</span></div></a>`;
  const body = `<h1>Documents</h1><p class="sub">The handbook, policies, safety, training and forms.</p>${forms}${groups || '<p class="muted">No documents yet.</p>'}`;
  return layout({ title: 'Documents', body, user, active: 'docs', flash: flashFrom(url) });
}

// Word files can't be shown by the browser itself, so they open in a viewer page that draws them on screen.
const WORD_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const openHref = (d) => (d.file_type === WORD_TYPE ? `/docs/${d.id}/view` : `/docs/${d.id}`);

async function viewDoc(env, user, id) {
  const doc = await env.DB.prepare('SELECT id, title, file_name, file_type, visibility FROM team_docs WHERE id = ?').bind(id).first();
  if (!doc || !canSeeDoc(user.role, doc.visibility)) return notFound();
  if (doc.file_type !== WORD_TYPE) return redirect(`/docs/${id}`);
  const head = `<script src="https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/docx-preview@0.3.5/dist/docx-preview.min.js"></script>
<style>#doc{background:#fff;color:#000;border-radius:10px;overflow:auto}#doc .docx-wrapper{background:#e9e9ef;padding:16px}#doc .docx-wrapper>section.docx{box-shadow:0 2px 10px rgba(0,0,0,.2);margin-bottom:16px}
@media(max-width:820px){#doc .docx-wrapper{padding:6px}}</style>`;
  const body = `<p><a href="/docs">← Documents</a></p><div class="row" style="justify-content:space-between;margin-bottom:12px"><h1>${esc(doc.title)}</h1>
<a class="btn small alt" href="/docs/${doc.id}">Download</a></div>
<div id="doc"><p style="padding:20px;color:#555">Loading…</p></div>
<script>
(async () => {
  const box = document.getElementById('doc');
  try {
    const res = await fetch('/docs/${doc.id}', { credentials: 'same-origin' });
    if (!res.ok) throw new Error('load');
    box.innerHTML = '';
    await docx.renderAsync(await res.blob(), box, null, { inWrapper: true, breakPages: true, ignoreLastRenderedPageBreak: true });
  } catch (e) {
    box.innerHTML = '<p style="padding:20px;color:#555">This file can’t be shown here. Use Download to open it.</p>';
  }
})();
</script>`;
  return layout({ title: doc.title, body, user, active: 'docs', wide: true, head });
}

async function serveDoc(env, user, id) {
  const doc = await env.DB.prepare('SELECT * FROM team_docs WHERE id = ?').bind(id).first();
  if (!doc || !canSeeDoc(user.role, doc.visibility)) return notFound();
  const { results } = await env.DB.prepare('SELECT data FROM team_doc_chunks WHERE file_id = ? ORDER BY seq').bind(doc.file_id).all();
  const bin = atob(results.map((r) => r.data).join(''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const inline = /^(application\/pdf|image\/|text\/plain)/.test(doc.file_type);
  return new Response(bytes, {
    headers: {
      'content-type': doc.file_type,
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${doc.file_name.replace(/"/g, '')}"`,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex',
    },
  });
}

async function ackDoc(request, env, user, id) {
  const data = await form(request);
  if (!data.agree) return redirect('/docs', err('Check the box to sign.'));
  const doc = await env.DB.prepare('SELECT id, title, visibility FROM team_docs WHERE id = ? AND require_ack = 1').bind(id).first();
  if (!doc || !canSeeDoc(user.role, doc.visibility)) return redirect('/docs');
  await env.DB.prepare('INSERT OR IGNORE INTO team_doc_acks (doc_id, employee_id, acked_at) VALUES (?, ?, ?)').bind(id, user.id, Date.now()).run();
  return redirect('/docs', ok(`Signed: ${doc.title}`));
}

// ── Admin: who's on the clock ──
async function adminNow(env, user, url) {
  const now = Date.now();
  const { results } = await env.DB.prepare(
    `SELECT e.id, e.name, e.title, p.id AS punch_id, p.clock_in, p.in_lat, p.in_lng, p.in_geo_error FROM team_employees e
     LEFT JOIN team_punches p ON p.employee_id = e.id AND p.clock_out IS NULL AND p.voided = 0
     WHERE e.active = 1 ORDER BY (p.id IS NULL), e.name COLLATE NOCASE`,
  ).all();
  const on = results.filter((r) => r.punch_id);
  const off = results.filter((r) => !r.punch_id);
  const week = weekOf(localDate(now));
  const isAdmin = user.role === 'admin';
  // Managers see who's on, but timesheets stay admin-only, so names aren't links for them.
  const nameLink = (r, week) => (isAdmin ? `<a href="/admin/time/${r.id}?week=${week}"><b>${esc(r.name)}</b></a>` : `<b>${esc(r.name)}</b>`);
  const body = `<h1>${isAdmin ? 'Admin' : 'Manager'}</h1><p class="sub">${on.length} of ${results.length} employees on the clock right now.</p>${adminTabs('now', user.role)}
<div class="card scroll"><table><thead><tr><th>On the clock</th><th>Since</th><th class="num">Time</th><th>Location</th></tr></thead><tbody>
${on.map((r) => {
    const long = now - r.clock_in > LONG_SHIFT_MS;
    return `<tr><td>${nameLink(r, weekOf(localDate(r.clock_in)).start)}<div class="muted">${esc(r.title)}</div></td>
<td>${fmtDateTime(r.clock_in)}</td><td class="num">${fmtDuration(now - r.clock_in)}${long ? '<br><span class="pill warn">Forgot to clock out?</span>' : ''}</td>
<td>${r.in_lat != null ? `<a href="${mapLink(r.in_lat, r.in_lng)}" target="_blank" rel="noopener">Map</a>` : `<span class="pill warn">${esc(r.in_geo_error || 'None')}</span>`}</td></tr>`;
  }).join('') || '<tr><td colspan="4" class="muted">Nobody is clocked in.</td></tr>'}
</tbody></table></div>
<div class="card"><div class="muted" style="margin-bottom:6px">Off the clock</div>${off.map((r) => (isAdmin ? `<a href="/admin/time/${r.id}?week=${week.start}">${esc(r.name)}</a>` : esc(r.name))).join(' · ') || '<span class="muted">—</span>'}</div>`;
  return layout({ title: isAdmin ? 'Admin' : 'Manager', body, user, active: 'admin', flash: flashFrom(url), wide: true });
}

// ── Admin: timesheets ──
async function weekTotals(env, week) {
  const { results: emps } = await env.DB.prepare(
    `SELECT DISTINCT e.id, e.name, e.title, e.active FROM team_employees e
     LEFT JOIN team_punches p ON p.employee_id = e.id AND p.voided = 0 AND p.clock_in >= ? AND p.clock_in < ?
     WHERE e.active = 1 OR p.id IS NOT NULL ORDER BY e.name COLLATE NOCASE`,
  ).bind(week.from, week.to).all();
  const { results: punches } = await env.DB.prepare(
    'SELECT * FROM team_punches WHERE voided = 0 AND clock_in >= ? AND clock_in < ? ORDER BY clock_in',
  ).bind(week.from, week.to).all();
  return { emps, punches };
}

async function adminTime(env, user, url) {
  const now = Date.now();
  const week = weekParam(url);
  const { emps, punches } = await weekTotals(env, week);
  let grand = 0;
  const rows = emps.map((e) => {
    const mine = punches.filter((p) => p.employee_id === e.id);
    const { days, total } = byDay(mine, now);
    grand += total;
    const flags = mine.some((p) => !p.clock_out) ? ' <span class="pill in">on</span>' : '';
    const noGps = mine.some((p) => p.in_lat == null || (p.clock_out && p.out_lat == null)) ? ' <span class="pill warn" title="Some punches have no GPS">no GPS</span>' : '';
    return `<tr><td><a href="/admin/time/${e.id}?week=${week.start}"><b>${esc(e.name)}</b></a>${flags}${noGps}</td>
${week.days.map((d) => { const t = (days[d] || []).reduce((s, p) => s + punchMs(p, now), 0); return `<td class="num">${t ? hoursDecimal(t) : '<span class="muted">–</span>'}</td>`; }).join('')}
<td class="num"><b>${hoursDecimal(total)}</b></td></tr>`;
  }).join('');
  const body = `<h1>Timesheets</h1><p class="sub">Hours in decimals. Tap a name to see shifts, GPS and to fix punches.</p>${adminTabs('time')}
${weekNav('/admin/time', week)}
<div class="row" style="margin-bottom:12px"><a class="btn small" href="/admin/time.csv?week=${week.start}">Download CSV</a></div>
<div class="card scroll"><table><thead><tr><th>Employee</th>${week.days.map((d) => `<th class="num">${fmtDay(d).replace(/,.*/, '')}<br>${d.slice(5).replace('-', '/')}</th>`).join('')}<th class="num">Total</th></tr></thead>
<tbody>${rows || '<tr><td colspan="9" class="muted">No employees yet.</td></tr>'}</tbody>
<tfoot><tr><td>All employees</td><td colspan="7"></td><td class="num">${hoursDecimal(grand)}</td></tr></tfoot></table></div>`;
  return layout({ title: 'Timesheets', body, user, active: 'admin', flash: flashFrom(url), wide: true });
}

function csvCell(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function adminTimeCsv(env, url) {
  const now = Date.now();
  const week = weekParam(url);
  const { emps, punches } = await weekTotals(env, week);
  const names = Object.fromEntries(emps.map((e) => [e.id, e.name]));
  const lines = [['Employee', 'Date', 'Clock in', 'Clock out', 'Hours', 'Clock-in location', 'Clock-out location', 'Note', 'Edited by admin']];
  for (const p of punches) {
    lines.push([
      names[p.employee_id] || `#${p.employee_id}`, localDate(p.clock_in), fmtDateTime(p.clock_in), p.clock_out ? fmtDateTime(p.clock_out) : 'Still clocked in',
      hoursDecimal(punchMs(p, now)), p.in_lat != null ? `${p.in_lat},${p.in_lng}` : p.in_geo_error || '',
      p.out_lat != null ? `${p.out_lat},${p.out_lng}` : p.clock_out ? p.out_geo_error || '' : '', p.note, p.edited ? 'Yes' : '',
    ]);
  }
  return new Response(lines.map((l) => l.map(csvCell).join(',')).join('\r\n'), {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="line-lite-hours-${week.start}.csv"`,
      'cache-control': 'no-store',
    },
  });
}

function gpsCell(lat, lng, acc, error, isOut, open) {
  if (isOut && open) return '';
  if (lat != null) return `<a href="${mapLink(lat, lng)}" target="_blank" rel="noopener">Map</a>${acc != null ? `<span class="muted"> ±${Math.round(acc)}m</span>` : ''}`;
  if (error === 'Added by admin') return '<span class="pill info">Added by admin</span>';
  return `<span class="pill warn">${esc(error || 'No GPS')}</span>`;
}

async function adminEmployeeTime(env, user, url, empId) {
  const emp = await env.DB.prepare('SELECT * FROM team_employees WHERE id = ?').bind(empId).first();
  if (!emp) return notFound();
  const now = Date.now();
  const week = weekParam(url);
  const { results: punches } = await env.DB.prepare(
    'SELECT * FROM team_punches WHERE employee_id = ? AND clock_in >= ? AND clock_in < ? ORDER BY clock_in',
  ).bind(empId, week.from, week.to).all();
  const live = punches.filter((p) => !p.voided);
  const total = live.reduce((s, p) => s + punchMs(p, now), 0);
  const ids = punches.map((p) => p.id);
  const history = ids.length
    ? (await env.DB.prepare(
      `SELECT h.*, e.name AS editor FROM team_punch_edits h LEFT JOIN team_employees e ON e.id = h.editor_id
       WHERE h.punch_id IN (${ids.map(() => '?').join(',')}) ORDER BY h.edited_at DESC`,
    ).bind(...ids).all()).results
    : [];
  const back = `/admin/time/${empId}?week=${week.start}`;

  const rows = punches.map((p) => `<tr style="${p.voided ? 'opacity:.45;text-decoration:line-through' : ''}">
<td><b>${fmtDay(localDate(p.clock_in))}</b>${p.edited ? ' <span class="pill info">edited</span>' : ''}${p.voided ? ' <span class="pill warn">voided</span>' : ''}${p.note ? `<div class="muted">${esc(p.note)}</div>` : ''}</td>
<td>${fmtTime(p.clock_in)}<br>${gpsCell(p.in_lat, p.in_lng, p.in_acc, p.in_geo_error)}</td>
<td>${p.clock_out ? fmtTime(p.clock_out) + (localDate(p.clock_out) !== localDate(p.clock_in) ? ` <span class="muted">(${fmtDay(localDate(p.clock_out))})</span>` : '') : '<span class="pill in">on the clock</span>'}<br>${gpsCell(p.out_lat, p.out_lng, p.out_acc, p.out_geo_error, true, !p.clock_out)}</td>
<td class="num">${fmtDuration(punchMs(p, now))}</td>
<td><details><summary class="btn small alt">Fix</summary>
<form method="post" action="/admin/punch" style="min-width:240px;margin-top:10px">
<input type="hidden" name="id" value="${p.id}"><input type="hidden" name="employee_id" value="${empId}"><input type="hidden" name="back" value="${esc(back)}">
<label>Clock in</label><input type="datetime-local" name="clock_in" value="${localInputValue(p.clock_in)}" required>
<label>Clock out (blank = still on the clock)</label><input type="datetime-local" name="clock_out" value="${localInputValue(p.clock_out)}">
<label>Reason for the change</label><input name="reason" required maxlength="300" placeholder="e.g. Forgot to clock out">
<label class="check" style="margin-top:10px"><input type="checkbox" name="voided" ${p.voided ? 'checked' : ''}>Void this shift (doesn’t count)</label>
<button class="btn small" style="margin-top:10px">Save change</button></form></details></td></tr>`).join('');

  const body = `<p><a href="/admin/time?week=${week.start}">← All timesheets</a></p>
<h1>${esc(emp.name)}</h1><p class="sub">${esc(emp.title || '')}${emp.title ? ' · ' : ''}${formatPhone(emp.phone)}${emp.active ? '' : ' · inactive'}</p>${adminTabs('time')}
${weekNav(`/admin/time/${empId}`, week)}
<div class="card scroll"><table><thead><tr><th>Day</th><th>In</th><th>Out</th><th class="num">Time</th><th></th></tr></thead>
<tbody>${rows || '<tr><td colspan="5" class="muted">No shifts this week.</td></tr>'}</tbody>
<tfoot><tr><td colspan="3">Week total</td><td class="num">${fmtDuration(total)} <span class="muted">(${hoursDecimal(total)})</span></td><td></td></tr></tfoot></table></div>
<details class="card"><summary><h3>+ Add a missed shift</h3></summary>
<form method="post" action="/admin/punch"><input type="hidden" name="employee_id" value="${empId}"><input type="hidden" name="back" value="${esc(back)}">
<div class="grid2"><div><label>Clock in</label><input type="datetime-local" name="clock_in" required></div>
<div><label>Clock out</label><input type="datetime-local" name="clock_out"></div></div>
<label>Reason</label><input name="reason" required maxlength="300" placeholder="e.g. Phone died, worked 7–5:30">
<button class="btn" style="margin-top:12px">Add shift</button></form></details>
${history.length ? `<h2>Change log</h2><div class="card scroll"><table><thead><tr><th>When</th><th>By</th><th>Reason</th><th>Change</th></tr></thead><tbody>
${history.map((h) => `<tr><td>${fmtDateTime(h.edited_at)}</td><td>${esc(h.editor || '')}</td><td>${esc(h.reason)}</td><td class="muted">${describeEdit(h)}</td></tr>`).join('')}
</tbody></table></div>` : ''}`;
  return layout({ title: emp.name, body, user, active: 'admin', flash: flashFrom(url), wide: true });
}

function describeEdit(h) {
  const before = h.before_json ? JSON.parse(h.before_json) : null;
  const after = JSON.parse(h.after_json);
  const span = (p) => `${fmtDateTime(p.clock_in)} – ${p.clock_out ? fmtDateTime(p.clock_out) : 'open'}${p.voided ? ' (void)' : ''}`;
  return before ? `${esc(span(before))} → ${esc(span(after))}` : `Added ${esc(span(after))}`;
}

async function savePunch(request, env, user) {
  const data = await form(request);
  const empId = Number(data.employee_id);
  const back = /^\/admin\/time\/\d+\?week=\d{4}-\d{2}-\d{2}$/.test(data.back || '') ? data.back : '/admin/time';
  const clockIn = parseLocalInput(data.clock_in);
  const clockOut = data.clock_out ? parseLocalInput(data.clock_out) : null;
  const reason = clean(data.reason, 300);
  const voided = data.voided ? 1 : 0;
  const now = Date.now();

  if (!clockIn) return redirect(back, err('Enter a clock-in time.'));
  if (data.clock_out && !clockOut) return redirect(back, err('Clock-out time isn’t valid.'));
  if (!reason) return redirect(back, err('Enter a reason for the change.'));
  if (clockIn > now + 5 * 60000 || (clockOut && clockOut > now + 5 * 60000)) return redirect(back, err('Times can’t be in the future.'));
  if (clockOut && clockOut <= clockIn) return redirect(back, err('Clock out has to be after clock in.'));
  if (clockOut && clockOut - clockIn > 24 * 3600000) return redirect(back, err('A shift can’t be longer than 24 hours. Split it into two.'));

  const emp = await env.DB.prepare('SELECT id FROM team_employees WHERE id = ?').bind(empId).first();
  if (!emp) return redirect('/admin/time', err('Employee not found.'));

  const id = data.id ? Number(data.id) : null;
  const before = id ? await env.DB.prepare('SELECT * FROM team_punches WHERE id = ? AND employee_id = ?').bind(id, empId).first() : null;
  if (id && !before) return redirect(back, err('Shift not found.'));

  if (!clockOut && !voided) {
    const open = await env.DB.prepare('SELECT id FROM team_punches WHERE employee_id = ? AND clock_out IS NULL AND voided = 0 AND id != ?')
      .bind(empId, id || 0).first();
    if (open) return redirect(back, err('They already have an open shift. Give this one a clock-out time.'));
  }

  if (!voided) {
    const overlap = await env.DB.prepare(
      'SELECT clock_in, clock_out FROM team_punches WHERE employee_id = ? AND voided = 0 AND id != ? AND clock_in < ? AND COALESCE(clock_out, ?) > ?',
    ).bind(empId, id || 0, clockOut || now, now, clockIn).first();
    if (overlap) {
      return redirect(back, err(`That overlaps their shift from ${fmtDateTime(overlap.clock_in)} to ${overlap.clock_out ? fmtDateTime(overlap.clock_out) : 'now'}. Fix or void that one first.`));
    }
  }

  const after = { clock_in: clockIn, clock_out: clockOut, voided };
  const pick = (p) => p && { clock_in: p.clock_in, clock_out: p.clock_out, voided: p.voided };
  if (before && before.clock_in === clockIn && before.clock_out === clockOut && before.voided === voided) return redirect(back, ok('No changes.'));

  let punchId = id;
  if (before) {
    await env.DB.prepare('UPDATE team_punches SET clock_in = ?, clock_out = ?, voided = ?, edited = 1 WHERE id = ?').bind(clockIn, clockOut, voided, id).run();
  } else {
    const res = await env.DB.prepare(
      "INSERT INTO team_punches (employee_id, clock_in, clock_out, in_geo_error, out_geo_error, edited, created_at) VALUES (?, ?, ?, 'Added by admin', ?, 1, ?)",
    ).bind(empId, clockIn, clockOut, clockOut ? 'Added by admin' : null, now).run();
    punchId = res.meta.last_row_id;
  }
  await env.DB.prepare('INSERT INTO team_punch_edits (punch_id, editor_id, edited_at, reason, before_json, after_json) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(punchId, user.id, now, reason, before ? JSON.stringify(pick(before)) : null, JSON.stringify(after)).run();

  const target = `/admin/time/${empId}?week=${weekOf(localDate(clockIn)).start}`;
  return redirect(target, ok(before ? 'Shift updated.' : 'Shift added.'));
}

// ── Add to home screen guide (public, so the invite link works before they log in) ──
function installPage(user) {
  const body = `<h1>Put Line Lite on your phone</h1>
<p class="sub">Add the team app to your home screen. It opens like a regular app with the Line Lite logo.</p>
<div class="card" id="ios"><h3>iPhone (Safari)</h3><ol style="margin:10px 0 0 20px;line-height:1.9">
<li>Open <b>team.linelite.net</b> in <b>Safari</b> (not Chrome or Facebook).</li>
<li>Tap the <b>Share</b> button: the square with the arrow pointing up, at the bottom of the screen.</li>
<li>Scroll down and tap <b>Add to Home Screen</b>.</li>
<li>Tap <b>Add</b> in the top right corner.</li></ol></div>
<div class="card" id="android"><h3>Android (Chrome)</h3><ol style="margin:10px 0 0 20px;line-height:1.9">
<li>Open <b>team.linelite.net</b> in <b>Chrome</b>.</li>
<li>Tap the <b>⋮</b> menu in the top right corner.</li>
<li>Tap <b>Add to Home screen</b> (or <b>Install app</b>).</li>
<li>Tap <b>Install</b> or <b>Add</b>.</li></ol>
<button class="btn block" id="installbtn" style="display:none;margin-top:14px">Install Line Lite now</button></div>
<div class="card"><h3>Then log in</h3><p class="muted" style="margin-top:6px">Open the Line Lite app from your home screen and log in with your phone number and the PIN the office gave you. You stay logged in for 30 days.</p>
<a class="btn block" style="margin-top:14px" href="${user ? '/' : '/login'}">${user ? 'Go to the clock' : 'Log in'}</a></div>
<script>
(() => {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const android = /Android/.test(ua);
  if (ios) document.getElementById('ios').after(document.getElementById('android'));
  if (android) document.getElementById('android').parentNode.insertBefore(document.getElementById('android'), document.getElementById('ios'));
  let prompt;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); prompt = e;
    const b = document.getElementById('installbtn'); b.style.display = 'flex';
    b.onclick = async () => { prompt.prompt(); await prompt.userChoice; b.style.display = 'none'; };
  });
})();
</script>`;
  return layout({ title: 'Add to home screen', body, user, active: '' });
}

// Text message invite. The PIN is only included right after it's set, since PINs aren't stored readable.
function inviteText(origin, name, phone, pin) {
  return `Hi ${name.split(' ')[0]}, you're set up on the Line Lite team app. Use it to clock in and out, check your hours, and read the handbook and company docs.

1. Open ${origin}/install and add it to your home screen.
2. Log in with your phone number ${formatPhone(phone)}${pin ? ` and PIN ${pin}` : ' and the PIN the office gave you'}.`;
}

function inviteCard(origin, emp, pin) {
  const text = inviteText(origin, emp.name, emp.phone, pin);
  return `<div class="card" style="border-color:var(--cyan)"><h3>Send ${esc(emp.name.split(' ')[0])} their invite</h3>
<p class="muted" style="margin:4px 0 10px">${pin ? 'This message includes their PIN. Once you leave this page, the PIN can’t be shown again (you can reset it).' : 'This message doesn’t include a PIN. Reset their PIN to send one.'}</p>
<textarea readonly style="min-height:150px" class="invite-text">${esc(text)}</textarea>
<div class="row" style="margin-top:10px"><a class="btn" href="sms:+1${emp.phone}?&body=${encodeURIComponent(text)}">Text invite</a>
<button type="button" class="btn alt copy-invite">Copy message</button></div></div>`;
}

const COPY_SCRIPT = `<script>
document.addEventListener('click', async (e) => {
  const b = e.target.closest('.copy-invite'); if (!b) return;
  const t = b.closest('.card').querySelector('.invite-text');
  try { await navigator.clipboard.writeText(t.value); } catch { t.select(); document.execCommand('copy'); }
  b.textContent = 'Copied'; setTimeout(() => (b.textContent = 'Copy message'), 2000);
});
</script>`;

// ── Admin: employees ──
async function adminPeople(env, user, url, invite = null) {
  const { results: emps } = await env.DB.prepare('SELECT * FROM team_employees ORDER BY active DESC, name COLLATE NOCASE').all();
  const field = (e) => `
<div class="grid2"><div><label>Name</label><input name="name" required maxlength="100" value="${esc(e.name || '')}"></div>
<div><label>Title</label><input name="title" maxlength="100" value="${esc(e.title || '')}" placeholder="e.g. Foreman"></div>
<div><label>Phone (they log in with this)</label><input name="phone" type="tel" required value="${esc(e.phone ? formatPhone(e.phone) : '')}"></div>
<div><label>${e.id ? 'New PIN (leave blank to keep)' : 'PIN (4–8 digits)'}</label><input name="pin" inputmode="numeric" pattern="[0-9]*" maxlength="8" ${e.id ? '' : 'required'} autocomplete="off"></div>
<div><label>Access</label><select name="role"><option value="employee">Field crew (clock, hours, company info, crew docs)</option><option value="manager" ${e.role === 'manager' ? 'selected' : ''}>Manager (also who’s on, applicants, manager docs)</option><option value="admin" ${e.role === 'admin' ? 'selected' : ''}>Admin (everything: timesheets, payroll, bids, all docs)</option></select></div>
${e.id ? `<div><label>Status</label><select name="active"><option value="1">Active</option><option value="0" ${e.active ? '' : 'selected'}>Inactive (can’t log in)</option></select></div>` : ''}</div>`;
  const origin = url.origin;
  const body = `<h1>Employees</h1><p class="sub">Add someone, then text them their invite. They log in with phone + PIN.</p>${adminTabs('people')}
${invite ? inviteCard(origin, invite.emp, invite.pin) : ''}
<details class="card" ${emps.length <= 1 && !invite ? 'open' : ''}><summary><h3>+ Add an employee</h3></summary>
<form method="post" action="/admin/people">${field({})}<button class="btn" style="margin-top:14px">Add employee</button></form></details>
${emps.map((e) => `<details class="card"><summary class="row" style="justify-content:space-between">
<div><b>${esc(e.name)}</b> ${e.role !== 'employee' ? `<span class="pill info">${ROLE_LABELS[e.role] || e.role}</span>` : ''} ${e.active ? '' : '<span class="pill out">inactive</span>'}${e.locked_until > Date.now() ? ' <span class="pill warn">locked out</span>' : ''}
<div class="muted">${esc(e.title || '')}${e.title ? ' · ' : ''}${formatPhone(e.phone)}</div></div><span class="btn small alt">Edit</span></summary>
<form method="post" action="/admin/people"><input type="hidden" name="id" value="${e.id}">${field(e)}
<button class="btn" style="margin-top:14px">Save</button></form>
${e.active ? `<div style="margin-top:16px;border-top:1px solid var(--line);padding-top:6px">${inviteCard(origin, e, null).replace('class="card" style="border-color:var(--cyan)"', 'style="padding-top:10px"')}</div>` : ''}</details>`).join('')}${COPY_SCRIPT}`;
  return layout({ title: 'Employees', body, user, active: 'admin', flash: invite ? invite.flash : flashFrom(url), wide: true });
}

async function savePerson(request, env, user) {
  const data = await form(request);
  const id = data.id ? Number(data.id) : null;
  const name = clean(data.name, 100);
  const title = clean(data.title, 100);
  const phone = normalizePhone(data.phone);
  const pin = clean(data.pin, 20);
  const role = ROLES.includes(data.role) ? data.role : 'employee';
  const active = id ? (data.active === '0' ? 0 : 1) : 1;

  if (!name) return redirect('/admin/people', err('Enter a name.'));
  if (!phone) return redirect('/admin/people', err('Enter a 10-digit phone number.'));
  if ((!id || pin) && !validPin(pin)) return redirect('/admin/people', err('PIN must be 4 to 8 digits.'));
  const clash = await env.DB.prepare('SELECT id, name FROM team_employees WHERE phone = ? AND id != ?').bind(phone, id || 0).first();
  if (clash) return redirect('/admin/people', err(`${clash.name} already uses that phone number.`));

  if (id) {
    if (id === user.id && (role !== 'admin' || !active)) return redirect('/admin/people', err('You can’t remove your own admin access.'));
    const fields = ['name = ?', 'title = ?', 'phone = ?', 'role = ?', 'active = ?'];
    const values = [name, title, phone, role, active];
    if (pin) {
      const salt = randomHex(16);
      fields.push('pin_hash = ?', 'pin_salt = ?', 'failed_attempts = 0', 'locked_until = 0', 'pin_temp = 1');
      values.push(await hashPin(pin, salt), salt);
    }
    const statements = [env.DB.prepare(`UPDATE team_employees SET ${fields.join(', ')} WHERE id = ?`).bind(...values, id)];
    // A new PIN or deactivation logs them out everywhere
    if (pin || !active) statements.push(env.DB.prepare('DELETE FROM team_sessions WHERE employee_id = ?').bind(id));
    await env.DB.batch(statements);
    if (pin) return adminPeople(env, user, new URL(request.url), { emp: { name, phone }, pin, flash: ok(`Saved ${name}. New PIN is set. Send it to them below.`) });
    return redirect('/admin/people', ok(`Saved ${name}.`));
  }
  const salt = randomHex(16);
  await env.DB.prepare('INSERT INTO team_employees (name, title, phone, role, pin_hash, pin_salt, pin_temp, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)')
    .bind(name, title, phone, role, await hashPin(pin, salt), salt, Date.now()).run();
  return adminPeople(env, user, new URL(request.url), { emp: { name, phone }, pin, flash: ok(`Added ${name}. Now send them their invite.`) });
}

// ── Admin: documents ──
async function adminDocs(env, user, url) {
  const { results: docs } = await env.DB.prepare('SELECT * FROM team_docs ORDER BY category, title COLLATE NOCASE').all();
  const { results: allEmps } = await env.DB.prepare('SELECT id, name, role FROM team_employees WHERE active = 1 ORDER BY name COLLATE NOCASE').all();
  const { results: acks } = await env.DB.prepare('SELECT * FROM team_doc_acks').all();
  const body = `<h1>Documents</h1><p class="sub">Upload the handbook, policies and forms. Turn on “must sign” and every employee has to confirm they read it.</p>${adminTabs('docs')}
<details class="card" ${docs.length ? '' : 'open'}><summary><h3>+ Upload a document</h3></summary>
<form method="post" action="/admin/docs" enctype="multipart/form-data">
<div class="grid2"><div><label>Title</label><input name="title" required maxlength="150" placeholder="e.g. Employee Handbook 2027"></div>
<div><label>Category</label><select name="category">${DOC_CATEGORIES.map((c) => `<option>${c}</option>`).join('')}</select></div></div>
<label>Who can see it</label><select name="visibility">${Object.entries(DOC_AUDIENCES).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select>
<label>File (PDF, Word, Excel, photo; up to 10 MB)</label><input type="file" name="file" required>
<label class="check" style="margin-top:12px"><input type="checkbox" name="require_ack">Everyone who can see it must sign that they read it</label>
<button class="btn" style="margin-top:14px">Upload</button></form></details>
${docs.map((d) => {
    const emps = allEmps.filter((e) => canSeeDoc(e.role, d.visibility)); // only people who can see it need to sign
    const signed = acks.filter((a) => a.doc_id === d.id);
    const signedIds = new Set(signed.map((a) => a.employee_id).filter((id) => emps.some((e) => e.id === id)));
    const missing = emps.filter((e) => !signedIds.has(e.id));
    return `<div class="card"><div class="row" style="justify-content:space-between"><div><span class="pill info">${esc(d.category)}</span> <span class="pill ${d.visibility === 'all' ? 'in' : 'warn'}">${DOC_AUDIENCES[d.visibility] || 'Everyone'}</span>
<h3 style="margin-top:6px">${esc(d.title)}</h3><div class="muted">${esc(d.file_name)} · ${fmtSize(d.size)} · uploaded ${fmtLongDate(d.created_at)}</div></div>
<div class="row"><a class="btn small alt" href="${openHref(d)}" target="_blank" rel="noopener">Open</a>
<form method="post" action="/admin/docs/${d.id}/visibility" class="row" style="gap:6px"><select name="visibility" style="width:auto;padding:6px 8px" onchange="this.form.submit()">${Object.entries(DOC_AUDIENCES).map(([k, v]) => `<option value="${k}" ${k === (d.visibility || 'all') ? 'selected' : ''}>${v}</option>`).join('')}</select></form>
<form method="post" action="/admin/docs/${d.id}/delete" onsubmit="return confirm('Delete this document? Signatures for it are deleted too.')"><button class="btn small alt">Delete</button></form></div></div>
${d.require_ack ? `<details style="margin-top:12px"><summary><span class="pill ${missing.length ? 'warn' : 'in'}">${signedIds.size} of ${emps.length} signed</span> <span class="muted">tap for names</span></summary>
<div class="muted" style="margin-top:8px">${signed.map((a) => `${esc((allEmps.find((e) => e.id === a.employee_id) || {}).name || 'Former employee')} ✓ ${fmtLongDate(a.acked_at)}`).join('<br>') || 'Nobody yet.'}
${missing.length ? `<br><br><b>Still need to sign:</b> ${missing.map((e) => esc(e.name)).join(', ')}` : ''}</div></details>` : ''}
</div>`;
  }).join('') || '<p class="muted">No documents yet.</p>'}`;
  return layout({ title: 'Documents', body, user, active: 'admin', flash: flashFrom(url), wide: true });
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function uploadDoc(request, env, user) {
  if (Number(request.headers.get('content-length')) > DOC_MAX_BYTES + 100000) return redirect('/admin/docs', err('File must be 10 MB or smaller.'));
  const fd = await request.formData();
  const file = fd.get('file');
  const title = clean(fd.get('title'), 150);
  const category = DOC_CATEGORIES.includes(fd.get('category')) ? fd.get('category') : 'Other';
  const visibility = DOC_AUDIENCES[fd.get('visibility')] ? fd.get('visibility') : 'all';
  if (!title) return redirect('/admin/docs', err('Enter a title.'));
  if (!file || typeof file === 'string' || !file.size) return redirect('/admin/docs', err('Pick a file.'));
  if (file.size > DOC_MAX_BYTES) return redirect('/admin/docs', err('File must be 10 MB or smaller.'));
  const name = clean(file.name, 200).replace(/[\\/\r\n"]/g, '_');
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  const type = DOC_TYPES[ext];
  if (!type) return redirect('/admin/docs', err('That file type isn’t supported. Use PDF, Word, Excel, PowerPoint, text or a photo.'));

  const base64 = toBase64(await file.arrayBuffer());
  const fileId = crypto.randomUUID();
  const statements = [
    env.DB.prepare('INSERT INTO team_docs (title, category, file_name, file_type, size, file_id, require_ack, visibility, uploaded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(title, category, name, type, file.size, fileId, fd.get('require_ack') ? 1 : 0, visibility, user.id, Date.now()),
  ];
  for (let i = 0, seq = 0; i < base64.length; i += CHUNK_CHARS, seq++) {
    statements.push(env.DB.prepare('INSERT INTO team_doc_chunks (file_id, seq, data) VALUES (?, ?, ?)').bind(fileId, seq, base64.slice(i, i + CHUNK_CHARS)));
  }
  await env.DB.batch(statements); // all-or-nothing, so a doc is never saved half uploaded
  return redirect('/admin/docs', ok(`Uploaded ${title}.`));
}

async function deleteDoc(env, id) {
  const doc = await env.DB.prepare('SELECT * FROM team_docs WHERE id = ?').bind(id).first();
  if (!doc) return redirect('/admin/docs');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM team_doc_chunks WHERE file_id = ?').bind(doc.file_id),
    env.DB.prepare('DELETE FROM team_doc_acks WHERE doc_id = ?').bind(id),
    env.DB.prepare('DELETE FROM team_docs WHERE id = ?').bind(id),
  ]);
  return redirect('/admin/docs', ok(`Deleted ${doc.title}.`));
}

// ── Applicants, bid requests and subcontractors ──
// These come from the forms on linelite.net and live in the website's tables in the same database.
const SUBMISSIONS = {
  apply: {
    table: 'applications',
    file: 'linelite-applications.csv',
    summary: (r) => [r.full_name, r.position, r.location],
    skip: ['id', 'resume_file_type', 'resume_file_id', 'favorite', 'ip', 'user_agent', 'consent'],
  },
  bid: {
    table: 'bid_requests',
    file: 'linelite-bid-requests.csv',
    summary: (r) => [r.company, r.contact_name, r.project_location],
    skip: ['id', 'ip', 'user_agent', 'consent'],
  },
  sub: {
    table: 'subcontractors',
    file: 'linelite-subcontractors.csv',
    summary: (r) => [r.company, r.home_base, `${r.crews_total} ${r.crews_total === 1 ? 'crew' : 'crews'}`],
    skip: ['id', 'ip', 'user_agent', 'consent'],
  },
};
const SUB_BOOLS = new Set(['willing_to_travel', 'work_authorized', 'consent']);
const labelize = (k) => k.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const sqliteTime = (t) => (t ? new Date(String(t).replace(' ', 'T') + 'Z').getTime() : 0);

async function loadSubmissions(env, kind, favOnly) {
  try {
    const { results } = await env.DB.prepare(
      `SELECT * FROM ${SUBMISSIONS[kind].table} ${favOnly ? 'WHERE favorite = 1' : ''} ORDER BY id DESC LIMIT 500`,
    ).all();
    return results;
  } catch {
    return []; // the website hasn't created the table yet
  }
}

function submissionDetail(kind, r) {
  return Object.keys(r).filter((k) => !SUBMISSIONS[kind].skip.includes(k) && r[k] !== null && r[k] !== '').map((k) => {
    let v;
    if (k === 'created_at') v = esc(fmtDateTime(sqliteTime(r[k])));
    else if (SUB_BOOLS.has(k)) v = r[k] ? 'Yes' : 'No';
    else if (k === 'email') v = `<a href="mailto:${esc(r[k])}">${esc(r[k])}</a>`;
    else if (k === 'phone') v = `<a href="tel:${esc(String(r[k]).replace(/[^\d+]/g, ''))}">${esc(r[k])}</a>`;
    else if (k === 'resume_file_name' && r.resume_file_id) v = `<a href="/admin/resume?id=${encodeURIComponent(r.resume_file_id)}">${esc(r[k])}</a>`;
    else if ((k === 'resume_url' || k === 'company_website') && /^https?:\/\//i.test(r[k])) v = `<a href="${esc(r[k])}" target="_blank" rel="noopener noreferrer">${esc(r[k])}</a>`;
    else v = esc(r[k]);
    return `<div style="margin-top:8px"><div class="muted" style="font-size:12px;text-transform:uppercase;letter-spacing:.5px">${esc(labelize(k))}</div><div style="white-space:pre-wrap;word-break:break-word">${v}</div></div>`;
  }).join('');
}

function submissionCards(kind, rows) {
  return rows.map((r) => {
    const [title, sub1, sub2] = SUBMISSIONS[kind].summary(r);
    const star = kind === 'apply'
      ? `<form method="post" action="/admin/applicants/${r.id}/favorite"><input type="hidden" name="favorite" value="${r.favorite ? 0 : 1}">
<button class="btn small alt" style="color:${r.favorite ? '#ffc53d' : 'var(--gray)'};font-size:18px;padding:4px 10px" title="${r.favorite ? 'Remove favorite' : 'Favorite'}">★</button></form>`
      : '';
    return `<details class="card"><summary class="row" style="justify-content:space-between;flex-wrap:nowrap">
<div style="min-width:0"><b>${esc(title || '(no name)')}</b><div class="muted">${[sub1, sub2].filter(Boolean).map(esc).join(' · ')}</div>
<div class="muted">${esc(fmtDateTime(sqliteTime(r.created_at)))}</div></div>
<div class="row" style="flex-wrap:nowrap">${star}<span class="btn small alt">Open</span></div></summary>
<div style="margin-top:6px;border-top:1px solid var(--line);padding-top:4px">${submissionDetail(kind, r)}</div></details>`;
  }).join('');
}

async function adminApplicants(env, user, url) {
  const favOnly = url.searchParams.get('fav') === '1';
  const rows = await loadSubmissions(env, 'apply', favOnly);
  const body = `<h1>Applicants</h1><p class="sub">Job applications from linelite.net. Tap one to see everything they sent and download their resume.</p>${adminTabs('applicants', user.role)}
<div class="row" style="margin-bottom:14px"><a class="btn small ${favOnly ? '' : 'alt'}" href="/admin/applicants${favOnly ? '' : '?fav=1'}">★ Favorites only</a>
<a class="btn small alt" href="/admin/applicants.csv${favOnly ? '?fav=1' : ''}">Download CSV</a></div>
${submissionCards('apply', rows) || `<p class="muted">${favOnly ? 'No favorites yet. Tap the star on an applicant to add them.' : 'No applications yet.'}</p>`}`;
  return layout({ title: 'Applicants', body, user, active: 'admin', flash: flashFrom(url), wide: true });
}

async function adminBids(env, user, url) {
  const rows = await loadSubmissions(env, 'bid', false);
  const body = `<h1>Bid requests</h1><p class="sub">Companies asking Line Lite to bid on work, from the form on linelite.net.</p>${adminTabs('bids', user.role)}
<div class="row" style="margin-bottom:14px"><a class="btn small alt" href="/admin/bids.csv">Download CSV</a></div>
${submissionCards('bid', rows) || '<p class="muted">No bid requests yet.</p>'}`;
  return layout({ title: 'Bid requests', body, user, active: 'admin', flash: flashFrom(url), wide: true });
}

async function adminSubs(env, user, url) {
  const all = await loadSubmissions(env, 'sub', false);
  // Every word has to match somewhere; two letters match whole words only, so "in" finds Indiana's IN and not "splicing".
  const q = (url.searchParams.get('q') || '').slice(0, 100);
  const words = q.toLowerCase().split(/[\s,]+/).filter(Boolean);
  const rows = all.filter((r) => {
    const text = Object.keys(r).filter((k) => !SUBMISSIONS.sub.skip.includes(k)).map((k) => r[k] ?? '').join(' ').toLowerCase();
    return words.every((w) => (w.length === 2 ? text.split(/\W+/).includes(w) : text.includes(w)));
  });
  const body = `<h1>Subcontractors</h1><p class="sub">Companies that signed up to sub for Line Lite, from the form on linelite.net/subcontractors.</p>${adminTabs('subs', user.role)}
<form method="get" action="/admin/subs" class="row" style="margin-bottom:14px;flex-wrap:nowrap"><input type="search" name="q" value="${esc(q)}" placeholder="State, city, boring, splicing…" aria-label="Search subcontractors"><button class="btn small">Search</button></form>
<div class="row" style="margin-bottom:14px"><a class="btn small alt" href="/admin/subs.csv">Download CSV</a></div>
${submissionCards('sub', rows) || `<p class="muted">${q ? 'No subs match that search.' : 'No subcontractors yet.'}</p>`}`;
  return layout({ title: 'Subcontractors', body, user, active: 'admin', flash: flashFrom(url), wide: true });
}

async function toggleFavorite(request, env, id) {
  const data = await form(request);
  await env.DB.prepare('UPDATE applications SET favorite = ? WHERE id = ?').bind(data.favorite === '1' ? 1 : 0, id).run();
  return redirect('/admin/applicants', ok(data.favorite === '1' ? 'Added to favorites.' : 'Removed from favorites.'));
}

async function submissionsCsv(env, kind, url) {
  const rows = await loadSubmissions(env, kind, kind === 'apply' && url.searchParams.get('fav') === '1');
  const cols = rows.length ? Object.keys(rows[0]).filter((c) => !['ip', 'user_agent', 'resume_file_id', 'resume_file_type'].includes(c)) : [];
  // A leading = + - @ would run as a formula in Excel, so those cells get a ' in front.
  const cell = (v) => { let t = String(v ?? ''); if (/^[=+\-@]/.test(t)) t = "'" + t; return `"${t.replace(/"/g, '""')}"`; };
  const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n');
  return new Response(csv, {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${SUBMISSIONS[kind].file}"`, 'cache-control': 'no-store' },
  });
}

async function serveResume(env, url) {
  const id = url.searchParams.get('id') || '';
  const app = id ? await env.DB.prepare('SELECT resume_file_name, resume_file_type FROM applications WHERE resume_file_id = ?').bind(id).first() : null;
  if (!app) return notFound();
  const { results } = await env.DB.prepare('SELECT data FROM resume_chunks WHERE file_id = ? ORDER BY seq').bind(id).all();
  const bin = atob(results.map((c) => c.data).join(''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  // Always a download, never opened in the portal: these files come from the public.
  return new Response(bytes, {
    headers: {
      'content-type': app.resume_file_type || 'application/octet-stream',
      'content-disposition': `attachment; filename="${String(app.resume_file_name).replace(/[^\w.() -]/g, '_')}"`,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
    },
  });
}

// ── Admin: company info + announcements ──
async function adminInfo(env, user, url) {
  const info = await getSetting(env, 'company_info');
  const { results: posts } = await env.DB.prepare('SELECT * FROM team_posts ORDER BY created_at DESC').all();
  const body = `<h1>Company info</h1><p class="sub">What employees see on the Company tab.</p>${adminTabs('info')}
<form method="post" action="/admin/info" class="card"><h3>Company info</h3>
<p class="muted">Office contacts, addresses, emergency numbers, pay day, policies. Leave a blank line between sections. Links, emails and phone numbers become tappable.</p>
<textarea name="company_info" style="min-height:260px;margin-top:10px">${esc(info)}</textarea>
<button class="btn" style="margin-top:12px">Save</button></form>
<h2>Announcements</h2>
<form method="post" action="/admin/posts" class="card"><label>Title</label><input name="title" required maxlength="150">
<label>Message</label><textarea name="body" required maxlength="5000"></textarea><button class="btn" style="margin-top:12px">Post announcement</button></form>
${posts.map((p) => `<div class="card"><div class="row" style="justify-content:space-between"><div><h3>${esc(p.title)}</h3><div class="muted">${fmtLongDate(p.created_at)}</div></div>
<form method="post" action="/admin/posts/${p.id}/delete" onsubmit="return confirm('Delete this announcement?')"><button class="btn small alt">Delete</button></form></div>
<div class="prose" style="margin-top:8px">${richText(p.body)}</div></div>`).join('')}`;
  return layout({ title: 'Company info', body, user, active: 'admin', flash: flashFrom(url), wide: true });
}

// ── Change PIN ──
function pinPage(user, url, flash = null) {
  const first = !!user.pin_temp;
  const body = `<div style="max-width:400px;margin:10px auto 0">
<h1>${first ? `Welcome, ${esc(user.name.split(' ')[0])}` : 'Change your PIN'}</h1>
<p class="sub">${first ? 'The office set your PIN. Want to pick your own? Choose something easy for you to remember (4–8 digits). Don’t share it.' : 'Pick a new 4–8 digit PIN.'}</p>
<form method="post" action="/pin" class="card">
<input type="hidden" name="action" value="change">
${first ? '' : '<label>Current PIN</label><input name="current" type="password" inputmode="numeric" pattern="[0-9]*" autocomplete="current-password" required>'}
<label>New PIN</label><input name="pin" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="8" autocomplete="new-password" required>
<label>Type it again</label><input name="pin2" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="8" autocomplete="new-password" required>
<button class="btn block" style="margin-top:18px">Save my new PIN</button></form>
${first
    ? '<form method="post" action="/pin"><input type="hidden" name="action" value="keep"><button class="btn alt block">Keep the PIN I was given</button></form>'
    : '<p style="text-align:center"><a href="/">Cancel</a></p>'}
</div>`;
  return layout({ title: 'Your PIN', body, user: first ? null : user, flash: flash || flashFrom(url) });
}

async function savePin(request, env, user) {
  const data = await form(request);
  if (data.action === 'keep') {
    await env.DB.prepare('UPDATE team_employees SET pin_temp = 0 WHERE id = ?').bind(user.id).run();
    return redirect('/', ok('You’re all set. You can change your PIN anytime from the top of the screen.'));
  }
  const pin = clean(data.pin, 20);
  if (!validPin(pin)) return pinPage(user, new URL(request.url), err('PIN must be 4 to 8 digits.'));
  if (pin !== clean(data.pin2, 20)) return pinPage(user, new URL(request.url), err('The two PINs don’t match. Try again.'));
  const emp = await env.DB.prepare('SELECT pin_hash, pin_salt FROM team_employees WHERE id = ?').bind(user.id).first();
  if (!user.pin_temp && !safeEqual(await hashPin(clean(data.current, 20), emp.pin_salt), emp.pin_hash)) {
    return pinPage(user, new URL(request.url), err('Your current PIN isn’t right.'));
  }
  if (safeEqual(await hashPin(pin, emp.pin_salt), emp.pin_hash)) {
    if (user.pin_temp) await env.DB.prepare('UPDATE team_employees SET pin_temp = 0 WHERE id = ?').bind(user.id).run();
    return redirect('/', ok('That’s the same PIN, so nothing changed.'));
  }
  const salt = randomHex(16);
  const current = await sha256(readCookie(request));
  await env.DB.batch([
    env.DB.prepare('UPDATE team_employees SET pin_hash = ?, pin_salt = ?, pin_temp = 0, failed_attempts = 0, locked_until = 0 WHERE id = ?')
      .bind(await hashPin(pin, salt), salt, user.id),
    // Log out their other devices, keep this one signed in
    env.DB.prepare('DELETE FROM team_sessions WHERE employee_id = ? AND token_hash != ?').bind(user.id, current),
  ]);
  return redirect('/', ok('Your new PIN is saved. Use it next time you log in.'));
}

// ── Router ──
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method;

    if (url.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(url.hostname)) {
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 301);
    }
    if (method === 'POST') {
      const origin = request.headers.get('origin');
      if (!origin || new URL(origin).host !== url.host) return new Response('Bad origin', { status: 403 });
    } else if (method !== 'GET' && method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405 });
    }

    try {
      await ensureSchema(env);
      if (path === '/setup') return handleSetup(request, env, url);
      if (path === '/login') {
        if (method === 'POST') return handleLogin(request, env);
        const first = await env.DB.prepare('SELECT COUNT(*) AS n FROM team_employees').first();
        if (!first.n) return redirect('/setup');
        if (await currentUser(request, env)) return redirect('/');
        return loginPage(flashFrom(url));
      }
      if (path === '/logout' && method === 'POST') return handleLogout(request, env);
      if (path === '/install') return installPage(await currentUser(request, env));

      const user = await currentUser(request, env);
      if (!user) return method === 'GET' ? redirect('/login') : new Response('Logged out', { status: 401 });

      // Choose-your-own-PIN page; first login with an office-set PIN lands here until they pick or keep one
      if (path === '/pin') return method === 'POST' ? savePin(request, env, user) : pinPage(user, url);
      if (user.pin_temp && method === 'GET') return redirect('/pin');

      // Employee pages
      let m;
      if (path === '/') return homePage(env, user, url);
      if (path === '/clock' && method === 'POST') return handleClock(request, env, user);
      if (path === '/hours') return hoursPage(env, user, url);
      if (path === '/info') return infoPage(env, user, url);
      if (path === '/docs') return docsPage(env, user, url);
      if (path === '/forms') return formsPage(env, user, url);
      m = path.match(/^\/forms\/(incident|hr)$/);
      if (m) return method === 'POST' ? submitForm(request, env, ctx, user, m[1]) : formPage(user, m[1], url);
      m = path.match(/^\/reports\/(\d+)$/);
      if (m) return reportPage(env, user, url, Number(m[1]));
      m = path.match(/^\/reports\/(\d+)\/pdf$/);
      if (m) return reportPdf(env, user, Number(m[1]));
      m = path.match(/^\/reports\/(\d+)\/photo\/(\d+)$/);
      if (m) return reportPhoto(env, user, Number(m[1]), Number(m[2]));
      m = path.match(/^\/docs\/(\d+)$/);
      if (m && method !== 'POST') return serveDoc(env, user, Number(m[1]));
      m = path.match(/^\/docs\/(\d+)\/view$/);
      if (m) return viewDoc(env, user, Number(m[1]));
      m = path.match(/^\/docs\/(\d+)\/ack$/);
      if (m && method === 'POST') return ackDoc(request, env, user, Number(m[1]));

      // Admin pages
      if (path === '/admin' || path.startsWith('/admin/')) {
        if (user.role !== 'admin' && user.role !== 'manager') return redirect('/', err('That page is for admins.'));
        // Pages managers can use too
        if (path === '/admin') return adminNow(env, user, url);
        if (path === '/admin/applicants') return adminApplicants(env, user, url);
        if (path === '/admin/applicants.csv') return submissionsCsv(env, 'apply', url);
        if (path === '/admin/resume') return serveResume(env, url);
        m = path.match(/^\/admin\/applicants\/(\d+)\/favorite$/);
        if (m && method === 'POST') return toggleFavorite(request, env, Number(m[1]));
        if (path === '/admin/reports') return adminReports(env, user, url);
        m = path.match(/^\/admin\/reports\/(\d+)\/dropbox$/);
        if (m && method === 'POST') return retryDropbox(env, user, Number(m[1]));
        if (user.role !== 'admin') return redirect('/admin', err('That page is for admins.'));
        // Admin-only pages
        if (path === '/admin/bids') return adminBids(env, user, url);
        if (path === '/admin/bids.csv') return submissionsCsv(env, 'bid', url);
        if (path === '/admin/subs') return adminSubs(env, user, url);
        if (path === '/admin/subs.csv') return submissionsCsv(env, 'sub', url);
        if (path === '/admin/dropbox/connect') return dropboxConnect(env, url);
        if (path === '/admin/dropbox/callback') return dropboxCallback(env, url);
        m = path.match(/^\/admin\/docs\/(\d+)\/visibility$/);
        if (m && method === 'POST') {
          const data = await form(request);
          const visibility = DOC_AUDIENCES[data.visibility] ? data.visibility : 'all';
          await env.DB.prepare('UPDATE team_docs SET visibility = ? WHERE id = ?').bind(visibility, Number(m[1])).run();
          return redirect('/admin/docs', ok(`Now visible to: ${DOC_AUDIENCES[visibility]}.`));
        }
        if (path === '/admin/time') return adminTime(env, user, url);
        if (path === '/admin/time.csv') return adminTimeCsv(env, url);
        m = path.match(/^\/admin\/time\/(\d+)$/);
        if (m) return adminEmployeeTime(env, user, url, Number(m[1]));
        if (path === '/admin/punch' && method === 'POST') return savePunch(request, env, user);
        if (path === '/admin/people') return method === 'POST' ? savePerson(request, env, user) : adminPeople(env, user, url);
        if (path === '/admin/docs') return method === 'POST' ? uploadDoc(request, env, user) : adminDocs(env, user, url);
        m = path.match(/^\/admin\/docs\/(\d+)\/delete$/);
        if (m && method === 'POST') return deleteDoc(env, Number(m[1]));
        if (path === '/admin/info') {
          if (method === 'GET') return adminInfo(env, user, url);
          const data = await form(request);
          await env.DB.prepare('INSERT INTO team_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
            .bind('company_info', clean(data.company_info, 20000)).run();
          return redirect('/admin/info', ok('Company info saved.'));
        }
        if (path === '/admin/posts' && method === 'POST') {
          const data = await form(request);
          const title = clean(data.title, 150);
          const body = clean(data.body, 5000);
          if (!title || !body) return redirect('/admin/info', err('Add a title and a message.'));
          await env.DB.prepare('INSERT INTO team_posts (title, body, author_id, created_at) VALUES (?, ?, ?, ?)').bind(title, body, user.id, Date.now()).run();
          return redirect('/admin/info', ok('Announcement posted.'));
        }
        m = path.match(/^\/admin\/posts\/(\d+)\/delete$/);
        if (m && method === 'POST') {
          await env.DB.prepare('DELETE FROM team_posts WHERE id = ?').bind(Number(m[1])).run();
          return redirect('/admin/info', ok('Announcement deleted.'));
        }
      }
      return notFound();
    } catch (e) {
      console.error('Portal error', e);
      return new Response('Something went wrong. Check that the D1 database is bound as DB.', { status: 500 });
    }
  },
};
