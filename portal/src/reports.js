// Fill-in forms: Incident Report and HR Report.
// Employees fill them out in the portal. Each report is saved in D1 (team_reports), and a PDF copy
// plus any photos is filed in Dropbox when the Dropbox secrets are set (see README).
// Who can read a submitted report: the person who sent it, plus
//   Incident reports: managers and admins.   HR reports: admins only.

import { esc, clean, fmtDateTime, localDate, CHUNK_CHARS } from './lib.js';
import { layout, adminTabs } from './views.js';

const ok = (text) => ({ type: 'ok', text });
const err = (text) => ({ type: 'err', text });
function redirect(location, flash) {
  let target = location;
  if (flash) target += (target.includes('?') ? '&' : '?') + `${flash.type}=${encodeURIComponent(flash.text)}`;
  return new Response(null, { status: 303, headers: { location: target, 'cache-control': 'no-store' } });
}
const notFound = () => new Response('Not found', { status: 404, headers: { 'x-robots-tag': 'noindex' } });
function flashFrom(url) {
  if (url.searchParams.get('ok')) return ok(url.searchParams.get('ok').slice(0, 200));
  if (url.searchParams.get('err')) return err(url.searchParams.get('err').slice(0, 200));
  return null;
}

const PHOTO_MAX = 5;
const PHOTO_TOTAL_BYTES = 20 * 1024 * 1024;
const PHOTO_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', heif: 'image/heif', webp: 'image/webp' };

// ── Form definitions ──
// type: text | date | time | textarea | select | checks | section | photos
export const FORMS = {
  incident: {
    title: 'Incident Report',
    short: 'Incident',
    readers: ['manager', 'admin'],
    intro: 'Fill this out the same day as any injury, near miss, vehicle accident, property or utility damage, or equipment failure. If anyone is hurt or a line is down, call 911 and your foreman first.',
    folderVar: 'DROPBOX_INCIDENT_FOLDER',
    defaultFolder: '/Line Lite CONCEPT/02 Line Lite Internal/Safety & Training/Incident Reports',
    fields: [
      { type: 'section', label: 'Who and where' },
      { name: 'date', label: 'Date of incident', type: 'date', required: true },
      { name: 'time', label: 'Time of incident', type: 'time' },
      { name: 'supervisor', label: 'Supervisor / foreman on site', type: 'text' },
      { name: 'client', label: 'Client / prime / project', type: 'text' },
      { name: 'location', label: 'Job site address or pole / span ID', type: 'text', required: true },
      { name: 'equipment', label: 'Truck or equipment # involved', type: 'text' },
      { type: 'section', label: 'What kind of incident' },
      { name: 'kinds', label: 'Mark all that apply', type: 'checks', options: ['Injury', 'Near miss', 'Vehicle accident', 'Damage to customer / third-party property', 'Utility strike or damage', 'Company equipment / tool damage', 'DOT stop or citation', 'Other'] },
      { type: 'section', label: 'What happened' },
      { name: 'what_happened', label: 'Step by step: what happened, what work was being done, and the conditions (weather, traffic, terrain)', type: 'textarea', required: true },
      { type: 'section', label: 'Injuries' },
      { name: 'injured', label: 'Was anyone hurt?', type: 'select', options: ['No', 'Yes'] },
      { name: 'injured_names', label: 'Name(s) of injured person(s)', type: 'text' },
      { name: 'injury_type', label: 'Body part / type of injury', type: 'text' },
      { name: 'first_aid', label: 'First aid given? By whom?', type: 'text' },
      { name: 'medical', label: 'Sent to clinic / ER? Where?', type: 'text' },
      { type: 'section', label: 'Damage' },
      { name: 'damage', label: 'Property or equipment damaged', type: 'textarea', small: true },
      { name: 'damage_owner', label: 'Owner of damaged property', type: 'text' },
      { name: 'police_report', label: 'Police report # (if any)', type: 'text' },
      { name: 'ticket_811', label: 'Utility / 811 ticket # (if any)', type: 'text' },
      { type: 'section', label: 'Witnesses' },
      { name: 'witnesses', label: 'Names and phone numbers', type: 'textarea', small: true },
      { type: 'section', label: 'Cause and fix' },
      { name: 'cause', label: 'What caused it, and what would stop it from happening again?', type: 'textarea', small: true },
      { type: 'section', label: 'Photos' },
      { name: 'photos', label: 'Scene, damage and vehicles, before anything is moved (up to 5)', type: 'photos' },
    ],
  },
  hr: {
    title: 'HR Report',
    short: 'HR',
    readers: ['admin'],
    intro: 'Report a workplace concern (safety, harassment, conduct, pay or time, housing, tools), request time off, or, for supervisors, document a write-up. Only you and Line Lite admins can read it. Stick to the facts: dates, times, what was said or done, and who saw it.',
    folderVar: 'DROPBOX_HR_FOLDER',
    defaultFolder: '/Line Lite CONCEPT/02 Line Lite Internal/HR & People/HR Reports',
    fields: [
      { type: 'section', label: 'Report type' },
      { name: 'report_type', label: 'What is this?', type: 'select', options: ['Employee concern / complaint', 'Supervisor write-up', 'Time off request', 'Other'], required: true },
      { type: 'section', label: 'Details' },
      { name: 'people', label: 'Person(s) involved', type: 'text' },
      { name: 'dates', label: 'Date(s) it happened (or dates requested off)', type: 'text', required: true },
      { name: 'location', label: 'Location / job site', type: 'text' },
      { type: 'section', label: 'Write-up reason (supervisors only)' },
      { name: 'writeup_reasons', label: 'Mark all that apply', type: 'checks', options: ['Late', 'No-call / no-show', 'Excessive laziness', 'Careless damage to company housing or tools', 'Unauthorized truck use', 'Other'] },
      { type: 'section', label: 'What happened' },
      { name: 'what_happened', label: 'Describe what happened in order. Include exact words if they matter.', type: 'textarea', required: true },
      { name: 'witnesses', label: 'Witnesses (names and phone numbers)', type: 'textarea', small: true },
      { name: 'outcome', label: 'Employee: what would you like to see happen? Supervisor: what action was taken?', type: 'textarea', small: true },
    ],
  },
};

export const canReadReport = (user, report) =>
  report.employee_id === user.id || FORMS[report.kind].readers.includes(user.role);
const kindsFor = (role) => Object.keys(FORMS).filter((k) => FORMS[k].readers.includes(role));

// ── Pages ──
export async function formsPage(env, user, url) {
  const { results } = await env.DB.prepare('SELECT id, kind, created_at FROM team_reports WHERE employee_id = ? ORDER BY created_at DESC LIMIT 50').bind(user.id).all();
  const body = `<h1>Forms</h1><p class="sub">Fill these out right here. They’re sent to the office and filed automatically.</p>
${Object.entries(FORMS).map(([k, f]) => `<a href="/forms/${k}" class="card" style="display:block;text-decoration:none;color:#fff">
<div class="row" style="justify-content:space-between"><h3>${f.title}</h3><span class="btn small">Fill out</span></div>
<div class="muted" style="margin-top:6px">${esc(f.intro)}</div></a>`).join('')}
<h2>Reports you’ve sent</h2>
${results.map((r) => `<a href="/reports/${r.id}" class="card" style="display:block;text-decoration:none;color:#fff"><b>${FORMS[r.kind].title}</b><div class="muted">Sent ${fmtDateTime(r.created_at)}</div></a>`).join('') || '<p class="muted">None yet.</p>'}`;
  return layout({ title: 'Forms', body, user, active: 'docs', flash: flashFrom(url) });
}

function fieldHtml(f) {
  const req = f.required ? ' required' : '';
  const label = `<label>${esc(f.label)}${f.required ? ' *' : ''}</label>`;
  switch (f.type) {
    case 'section': return `<h2 style="margin-top:22px">${esc(f.label)}</h2>`;
    case 'textarea': return `${label}<textarea name="${f.name}" maxlength="8000" style="min-height:${f.small ? 90 : 160}px"${req}></textarea>`;
    case 'select': return `${label}<select name="${f.name}"${req}>${f.options.map((o) => `<option>${esc(o)}</option>`).join('')}</select>`;
    case 'checks': return `${label}${f.options.map((o) => `<label class="check" style="margin:8px 0"><input type="checkbox" name="${f.name}" value="${esc(o)}">${esc(o)}</label>`).join('')}`;
    case 'photos': return `${label}<input type="file" name="photos" accept="image/*" multiple>`;
    case 'date': return `${label}<input type="date" name="${f.name}" value="${localDate(Date.now())}"${req}>`;
    default: return `${label}<input type="${f.type}" name="${f.name}" maxlength="300"${req}>`;
  }
}

export function formPage(user, kind, url) {
  const f = FORMS[kind];
  const body = `<p><a href="/forms">← Forms</a></p><h1>${f.title}</h1><p class="sub">${esc(f.intro)}</p>
<form method="post" action="/forms/${kind}" enctype="multipart/form-data" class="card" onsubmit="this.querySelector('button').disabled=true;this.querySelector('button').textContent='Sending…'">
<div class="muted">Filed by <b style="color:#fff">${esc(user.name)}</b>${user.title ? ` · ${esc(user.title)}` : ''}</div>
${f.fields.map(fieldHtml).join('')}
<p class="muted" style="margin-top:18px">Sending this counts as your signature. You’ll get a copy in Forms → Reports you’ve sent.</p>
<button class="btn block" style="margin-top:12px">Send ${f.title}</button></form>`;
  return layout({ title: f.title, body, user, active: 'docs', flash: flashFrom(url) });
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export async function submitForm(request, env, ctx, user, kind) {
  const f = FORMS[kind];
  const back = `/forms/${kind}`;
  if (Number(request.headers.get('content-length')) > PHOTO_TOTAL_BYTES + 500000) return redirect(back, err('Photos are too big. Send 20 MB or less in total.'));
  const fd = await request.formData();
  const data = {};
  for (const field of f.fields) {
    if (!field.name || field.type === 'photos') continue;
    if (field.type === 'checks') data[field.name] = fd.getAll(field.name).map(String).filter((v) => field.options.includes(v));
    else if (field.type === 'select') data[field.name] = field.options.includes(fd.get(field.name)) ? fd.get(field.name) : field.options[0];
    else data[field.name] = clean(fd.get(field.name), field.type === 'textarea' ? 8000 : 300);
    if (field.required && !data[field.name]) return redirect(back, err(`Fill in: ${field.label}`));
  }
  const photos = fd.getAll('photos').filter((p) => p && typeof p !== 'string' && p.size);
  if (photos.length > PHOTO_MAX) return redirect(back, err(`Up to ${PHOTO_MAX} photos.`));
  if (photos.reduce((s, p) => s + p.size, 0) > PHOTO_TOTAL_BYTES) return redirect(back, err('Photos are too big. Send 20 MB or less in total.'));

  const now = Date.now();
  const res = await env.DB.prepare('INSERT INTO team_reports (kind, employee_id, employee_name, data_json, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(kind, user.id, user.name, JSON.stringify(data), now).run();
  const reportId = res.meta.last_row_id;
  for (let i = 0; i < photos.length; i++) {
    const p = photos[i];
    const ext = (p.name.split('.').pop() || '').toLowerCase();
    const type = PHOTO_TYPES[ext] || (p.type.startsWith('image/') ? p.type : null);
    if (!type) continue;
    const fileId = crypto.randomUUID();
    const base64 = toBase64(await p.arrayBuffer());
    const statements = [env.DB.prepare('INSERT INTO team_report_files (report_id, seq, file_name, file_type, size, file_id) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(reportId, i, clean(p.name, 150).replace(/[\\/\r\n"]/g, '_') || `photo-${i + 1}.jpg`, type, p.size, fileId)];
    for (let j = 0, seq = 0; j < base64.length; j += CHUNK_CHARS, seq++) {
      statements.push(env.DB.prepare('INSERT INTO team_doc_chunks (file_id, seq, data) VALUES (?, ?, ?)').bind(fileId, seq, base64.slice(j, j + CHUNK_CHARS)));
    }
    await env.DB.batch(statements);
  }
  if (ctx) ctx.waitUntil(fileToDropbox(env, reportId).catch((e) => console.error('Dropbox', e)));
  return redirect(`/reports/${reportId}`, ok(`${f.title} sent. Thank you.`));
}

async function loadReport(env, id) {
  const r = await env.DB.prepare('SELECT * FROM team_reports WHERE id = ?').bind(id).first();
  if (!r || !FORMS[r.kind]) return null;
  r.data = JSON.parse(r.data_json || '{}');
  const { results } = await env.DB.prepare('SELECT * FROM team_report_files WHERE report_id = ? ORDER BY seq').bind(id).all();
  r.files = results;
  return r;
}

// Field label/value pairs in form order, for the page and the PDF.
function reportLines(r) {
  const out = [];
  for (const f of FORMS[r.kind].fields) {
    if (f.type === 'section') { out.push({ section: f.label }); continue; }
    if (f.type === 'photos') continue;
    const v = r.data[f.name];
    const text = Array.isArray(v) ? v.join(', ') : v;
    if (text) out.push({ label: f.label, value: text });
  }
  // Drop sections that ended up with nothing under them
  return out.filter((l, i) => !l.section || (out[i + 1] && !out[i + 1].section));
}

export async function reportPage(env, user, url, id) {
  const r = await loadReport(env, id);
  if (!r || !canReadReport(user, r)) return notFound();
  const f = FORMS[r.kind];
  const staff = f.readers.includes(user.role);
  const lines = reportLines(r).map((l) => (l.section
    ? `<h2>${esc(l.section)}</h2>`
    : `<div style="margin-top:10px"><div class="muted">${esc(l.label)}</div><div style="white-space:pre-wrap;word-break:break-word">${esc(l.value)}</div></div>`)).join('');
  const dropbox = staff ? (r.dropbox_path
    ? `<span class="pill in">Filed in Dropbox</span> <span class="muted">${esc(r.dropbox_path)}</span>`
    : `<span class="pill warn">Not in Dropbox yet</span> <span class="muted">${esc(r.dropbox_error || 'Waiting…')}</span>
<form method="post" action="/admin/reports/${r.id}/dropbox" style="display:inline"><button class="btn small alt">Try again</button></form>`) : '';
  const body = `<p><a href="${staff ? '/admin/reports' : '/forms'}">← ${staff ? 'All reports' : 'Forms'}</a></p>
<h1>${f.title}</h1><p class="sub">Filed by ${esc(r.employee_name)} · ${fmtDateTime(r.created_at)}</p>
<div class="row" style="margin-bottom:14px"><a class="btn small alt" href="/reports/${r.id}/pdf">Download PDF</a>${dropbox}</div>
<div class="card">${lines}
${r.files.length ? `<h2>Photos</h2><div class="row">${r.files.map((p) => `<a href="/reports/${r.id}/photo/${p.seq}" target="_blank" rel="noopener"><img src="/reports/${r.id}/photo/${p.seq}" alt="${esc(p.file_name)}" style="width:140px;height:140px;object-fit:cover;border-radius:8px"></a>`).join('')}</div>` : ''}</div>`;
  return layout({ title: f.title, body, user, active: staff ? 'admin' : 'docs', flash: flashFrom(url), wide: staff });
}

async function readFile(env, fileId) {
  const { results } = await env.DB.prepare('SELECT data FROM team_doc_chunks WHERE file_id = ? ORDER BY seq').bind(fileId).all();
  const bin = atob(results.map((c) => c.data).join(''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export async function reportPhoto(env, user, id, seq) {
  const r = await env.DB.prepare('SELECT id, kind, employee_id FROM team_reports WHERE id = ?').bind(id).first();
  if (!r || !canReadReport(user, r)) return notFound();
  const p = await env.DB.prepare('SELECT * FROM team_report_files WHERE report_id = ? AND seq = ?').bind(id, seq).first();
  if (!p) return notFound();
  return new Response(await readFile(env, p.file_id), {
    headers: { 'content-type': p.file_type, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' },
  });
}

function pdfName(r) {
  const who = r.employee_name.replace(/[^\w .-]/g, '').trim() || 'Employee';
  return `${localDate(r.created_at)} ${FORMS[r.kind].short} Report - ${who} (#${r.id})`;
}

export async function reportPdf(env, user, id) {
  const r = await loadReport(env, id);
  if (!r || !canReadReport(user, r)) return notFound();
  return new Response(buildPdf(r), {
    headers: { 'content-type': 'application/pdf', 'content-disposition': `attachment; filename="${pdfName(r)}.pdf"`, 'cache-control': 'private, no-store' },
  });
}

// ── Admin / manager: all reports ──
export async function adminReports(env, user, url) {
  const kinds = kindsFor(user.role);
  const filter = kinds.includes(url.searchParams.get('kind')) ? [url.searchParams.get('kind')] : kinds;
  const { results } = await env.DB.prepare(
    `SELECT id, kind, employee_name, data_json, created_at, dropbox_path FROM team_reports WHERE kind IN (${filter.map(() => '?').join(',')}) ORDER BY created_at DESC LIMIT 300`,
  ).bind(...filter).all();
  const tag = (r) => {
    const d = JSON.parse(r.data_json || '{}');
    return r.kind === 'incident' ? [d.kinds && d.kinds.join(', '), d.location].filter(Boolean).join(' · ') : [d.report_type, d.people].filter(Boolean).join(' · ');
  };
  const st = user.role === 'admin' ? await dropboxStatus(env) : null;
  const dbx = st ? `<div class="card row" style="justify-content:space-between"><div><b>Dropbox</b> <span class="pill ${st.connected ? 'in' : 'warn'}">${st.connected ? 'On' : 'Off'}</span><div class="muted">${esc(st.text)}${st.connected ? ' PDFs and photos are filed in Safety &amp; Training/Incident Reports and HR &amp; People/HR Reports.' : ''}</div></div>
${st.ready ? `<a class="btn small ${st.connected ? 'alt' : ''}" href="/admin/dropbox/connect">${st.connected ? 'Reconnect' : 'Connect Dropbox'}</a>` : ''}</div>` : '';
  const body = `<h1>Reports</h1><p class="sub">${user.role === 'admin' ? 'Incident and HR reports' : 'Incident reports'} sent from the portal. Each one is also filed in Dropbox as a PDF.</p>${adminTabs('reports', user.role)}${dbx}
${kinds.length > 1 ? `<div class="row" style="margin-bottom:14px">${[['', 'All'], ...kinds.map((k) => [k, FORMS[k].title + 's'])].map(([k, l]) => `<a class="btn small ${(url.searchParams.get('kind') || '') === k ? '' : 'alt'}" href="/admin/reports${k ? `?kind=${k}` : ''}">${l}</a>`).join('')}</div>` : ''}
${results.map((r) => `<a href="/reports/${r.id}" class="card" style="display:block;text-decoration:none;color:#fff">
<div class="row" style="justify-content:space-between"><div><span class="pill ${r.kind === 'hr' ? 'warn' : 'info'}">${FORMS[r.kind].short}</span> <b>${esc(r.employee_name)}</b>
<div class="muted">${esc(tag(r))}</div><div class="muted">${fmtDateTime(r.created_at)}</div></div>
${r.dropbox_path ? '' : '<span class="pill warn">Not in Dropbox</span>'}</div></a>`).join('') || '<p class="muted">No reports yet.</p>'}`;
  return layout({ title: 'Reports', body, user, active: 'admin', flash: flashFrom(url), wide: true });
}

export async function retryDropbox(env, user, id) {
  const r = await env.DB.prepare('SELECT id, kind, employee_id FROM team_reports WHERE id = ?').bind(id).first();
  if (!r || !FORMS[r.kind].readers.includes(user.role)) return notFound();
  try {
    await fileToDropbox(env, id);
    return redirect(`/reports/${id}`, ok('Filed in Dropbox.'));
  } catch (e) {
    return redirect(`/reports/${id}`, err(`Dropbox: ${String(e.message || e).slice(0, 150)}`));
  }
}

// ── Dropbox ──
// Needs two Worker secrets, DROPBOX_APP_KEY and DROPBOX_APP_SECRET. An admin then taps
// Connect Dropbox on Admin → Reports, and the long-lived refresh token is kept in team_settings.
// Each report gets its own folder: <form folder>/<date> <type> Report - <name> (#id)/ with the PDF and photos.
const getSetting = async (env, key) => ((await env.DB.prepare('SELECT value FROM team_settings WHERE key = ?').bind(key).first()) || {}).value || '';
const setSetting = (env, key, value) => env.DB.prepare('INSERT INTO team_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, value).run();
const basicAuth = (env) => 'Basic ' + btoa(`${env.DROPBOX_APP_KEY}:${env.DROPBOX_APP_SECRET}`);
const callbackUrl = (url) => `${url.origin}/admin/dropbox/callback`;

export async function dropboxStatus(env) {
  if (!env.DROPBOX_APP_KEY || !env.DROPBOX_APP_SECRET) return { ready: false, text: 'Dropbox app keys aren’t added to the portal yet.' };
  const who = await getSetting(env, 'dropbox_account');
  if (!(await getSetting(env, 'dropbox_refresh_token'))) return { ready: true, connected: false, text: 'Not connected.' };
  return { ready: true, connected: true, text: `Connected${who ? ` as ${who}` : ''}.` };
}

export async function dropboxConnect(env, url) {
  if (!env.DROPBOX_APP_KEY) return redirect('/admin/reports', err('Add the Dropbox app keys first.'));
  const state = crypto.randomUUID();
  await setSetting(env, 'dropbox_oauth_state', `${state}|${Date.now()}`);
  const q = new URLSearchParams({ client_id: env.DROPBOX_APP_KEY, response_type: 'code', token_access_type: 'offline', redirect_uri: callbackUrl(url), state });
  return Response.redirect(`https://www.dropbox.com/oauth2/authorize?${q}`, 302);
}

export async function dropboxCallback(env, url) {
  const [state, at] = (await getSetting(env, 'dropbox_oauth_state')).split('|');
  if (!state || url.searchParams.get('state') !== state || Date.now() - Number(at) > 15 * 60000) return redirect('/admin/reports', err('Dropbox connection timed out. Try again.'));
  await setSetting(env, 'dropbox_oauth_state', '');
  const code = url.searchParams.get('code');
  if (!code) return redirect('/admin/reports', err('Dropbox wasn’t connected.'));
  const res = await fetch('https://api.dropbox.com/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: basicAuth(env) },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: callbackUrl(url) }),
  });
  const j = await res.json().catch(() => ({}));
  if (!j.refresh_token) return redirect('/admin/reports', err(`Dropbox said: ${j.error_description || j.error || res.status}`));
  await setSetting(env, 'dropbox_refresh_token', j.refresh_token);
  const acct = await fetch('https://api.dropboxapi.com/2/users/get_current_account', { method: 'POST', headers: { authorization: `Bearer ${j.access_token}` } });
  const a = await acct.json().catch(() => ({}));
  await setSetting(env, 'dropbox_account', (a.email || (a.name && a.name.display_name) || '').slice(0, 120));
  return redirect('/admin/reports', ok('Dropbox connected. New reports will be filed there.'));
}

async function dropboxToken(env) {
  const refresh = await getSetting(env, 'dropbox_refresh_token');
  if (!env.DROPBOX_APP_KEY || !env.DROPBOX_APP_SECRET || !refresh) throw new Error('Dropbox isn’t connected yet. An admin can connect it on the Reports tab.');
  const res = await fetch('https://api.dropbox.com/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: basicAuth(env) },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error(`Dropbox login failed (${j.error_description || j.error || res.status})`);
  // Team accounts keep shared folders in the team space, so work from the account's root namespace.
  const acct = await fetch('https://api.dropboxapi.com/2/users/get_current_account', { method: 'POST', headers: { authorization: `Bearer ${j.access_token}` } });
  const a = await acct.json().catch(() => ({}));
  const root = a.root_info && a.root_info.root_namespace_id;
  return { token: j.access_token, pathRoot: root ? JSON.stringify({ '.tag': 'root', root }) : null };
}

// Dropbox-API-Arg is a header, so anything outside ASCII must be \u-escaped.
const asciiJson = (o) => JSON.stringify(o).replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

async function dropboxUpload(auth, path, bytes) {
  const headers = { authorization: `Bearer ${auth.token}`, 'content-type': 'application/octet-stream', 'dropbox-api-arg': asciiJson({ path, mode: 'add', autorename: true, mute: true }) };
  if (auth.pathRoot) headers['dropbox-api-path-root'] = auth.pathRoot;
  const res = await fetch('https://content.dropboxapi.com/2/files/upload', { method: 'POST', headers, body: bytes });
  if (!res.ok) throw new Error(`Upload failed: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

export async function fileToDropbox(env, id) {
  const r = await loadReport(env, id);
  if (!r) return;
  try {
    const auth = await dropboxToken(env);
    const base = (env[FORMS[r.kind].folderVar] || FORMS[r.kind].defaultFolder).replace(/\/+$/, '');
    const folder = `${base}/${pdfName(r)}`;
    await dropboxUpload(auth, `${folder}/${pdfName(r)}.pdf`, buildPdf(r));
    for (const p of r.files) await dropboxUpload(auth, `${folder}/Photo ${p.seq + 1} - ${p.file_name}`, await readFile(env, p.file_id));
    await env.DB.prepare('UPDATE team_reports SET dropbox_path = ?, dropbox_error = NULL WHERE id = ?').bind(folder, id).run();
  } catch (e) {
    await env.DB.prepare('UPDATE team_reports SET dropbox_error = ? WHERE id = ?').bind(String(e.message || e).slice(0, 300), id).run();
    throw e;
  }
}

// ── Plain PDF writer (text only, Helvetica, US Letter) ──
const toAscii = (s) => String(s)
  .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...').replace(/·/g, '-')
  .replace(/[^\x09\x0a\x0d\x20-\x7e]/g, '?');
const pdfStr = (s) => toAscii(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

function wrap(text, max) {
  const out = [];
  for (const para of toAscii(text).split(/\r?\n/)) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      if (!word) continue;
      if ((line + ' ' + word).trim().length > max) {
        if (line) out.push(line);
        line = word;
        while (line.length > max) { out.push(line.slice(0, max)); line = line.slice(max); }
      } else line = (line + ' ' + word).trim();
    }
    out.push(line);
  }
  return out;
}

export function buildPdf(r) {
  const f = FORMS[r.kind];
  const items = [
    { font: 'F2', size: 18, text: `Line Lite - ${f.title}`, gap: 6 },
    { font: 'F1', size: 10, text: `Filed by ${r.employee_name} on ${fmtDateTime(r.created_at)} (portal report #${r.id})`, gap: 2 },
    { font: 'F1', size: 9, text: 'Submitted electronically through team.linelite.net. Submitting counts as the employee\'s signature.', gap: 10 },
  ];
  for (const l of reportLines(r)) {
    if (l.section) items.push({ font: 'F2', size: 13, text: l.section, gap: 4, before: 10 });
    else {
      items.push({ font: 'F2', size: 9, text: l.label, gap: 1, before: 4 });
      for (const w of wrap(l.value, 100)) items.push({ font: 'F1', size: 10, text: w, gap: 1 });
    }
  }
  if (r.files.length) items.push({ font: 'F1', size: 10, text: `Photos attached: ${r.files.length} (saved in the same folder)`, gap: 1, before: 10 });

  const pages = [];
  let ops = [];
  let y = 742;
  for (const it of items) {
    const h = it.size + 3 + (it.before || 0);
    if (y - h < 50) { pages.push(ops); ops = []; y = 742; }
    y -= h;
    ops.push(`BT /${it.font} ${it.size} Tf 50 ${y} Td (${pdfStr(it.text)}) Tj ET`);
    y -= it.gap;
  }
  pages.push(ops);

  const objs = [];
  const add = (s) => { objs.push(s); return objs.length; };
  const catalog = add(null);
  const pagesObj = add(null);
  const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const kids = [];
  pages.forEach((p, i) => {
    const stream = [...p, `BT /F1 8 Tf 50 30 Td (Line Lite, A Telecom Company, LLC - page ${i + 1} of ${pages.length}) Tj ET`].join('\n');
    const content = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${content} 0 R >>`));
  });
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(out); // all ASCII, so byte offsets match string offsets
}

