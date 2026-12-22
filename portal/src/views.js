// Page shell and shared styles for the team portal.
import { esc } from './lib.js';

const CSS = `
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
:root{--pink:#e8006f;--cyan:#00b4d8;--dark:#12131a;--dark2:#1a1b25;--card:#1e1f2c;--line:rgba(255,255,255,.08);--gray:#9a9aaa;--green:#22c55e;--red:#ef4444}
html{-webkit-text-size-adjust:100%}
body{background:var(--dark);color:#fff;font:16px/1.5 'Barlow',system-ui,sans-serif;min-height:100vh;padding-bottom:84px}
a{color:var(--cyan)}
h1,h2,h3,.cond{font-family:'Barlow Condensed',sans-serif;letter-spacing:.3px}
h1{font-size:30px;font-weight:800;line-height:1.1;margin-bottom:4px}
h2{font-size:21px;font-weight:700;margin:26px 0 10px}
h3{font-size:18px;font-weight:700}
.top{display:flex;align-items:center;gap:10px;padding:12px 18px;border-bottom:1px solid var(--line);background:var(--dark2);position:sticky;top:0;z-index:10}
.top img{width:34px;height:auto}
.top b{font-family:'Barlow Condensed',sans-serif;font-size:19px;font-weight:800;letter-spacing:.5px}
.top .who{margin-left:auto;font-size:14px;color:var(--gray);text-align:right;line-height:1.2}
.top form{display:inline}
.linkbtn{background:none;border:0;color:var(--cyan);font:inherit;font-size:13px;cursor:pointer;padding:0}
main{max-width:760px;margin:0 auto;padding:22px 18px}
main.wide{max-width:1100px}
.sub{color:var(--gray);margin-bottom:18px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px;margin-bottom:14px}
.muted{color:var(--gray);font-size:14px}
.flash{border-radius:10px;padding:12px 14px;margin-bottom:16px;font-weight:600}
.flash.ok{background:rgba(34,197,94,.12);border:1px solid rgba(34,197,94,.4);color:#86efac}
.flash.err{background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.4);color:#fca5a5}
label{display:block;font-size:14px;color:var(--gray);margin:12px 0 5px;font-weight:600}
input,select,textarea{width:100%;background:var(--dark);border:1px solid rgba(255,255,255,.16);border-radius:8px;color:#fff;font:inherit;padding:11px 12px}
input:focus,select:focus,textarea:focus{outline:2px solid var(--cyan);border-color:transparent}
textarea{min-height:120px;resize:vertical}
input[type=checkbox]{width:auto;margin-right:8px;transform:scale(1.2)}
.check{display:flex;align-items:center;color:#fff;font-weight:500}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;background:var(--pink);color:#fff;border:0;border-radius:8px;padding:12px 18px;font:700 16px 'Barlow',sans-serif;cursor:pointer;text-decoration:none}
.btn{white-space:nowrap}
.btn.alt{background:transparent;border:1px solid rgba(255,255,255,.25)}
.btn.small{padding:7px 12px;font-size:14px}
.btn.block{width:100%}
.btn:disabled{opacity:.6;cursor:wait}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:0 14px}
@media(max-width:560px){.grid2{grid-template-columns:1fr}}
table{width:100%;border-collapse:collapse;font-size:15px}
th,td{text-align:left;padding:9px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:13px;color:var(--gray);text-transform:uppercase;letter-spacing:.5px;font-weight:600}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
tfoot td{font-weight:700;border-bottom:0}
.scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}
.pill{display:inline-block;font-size:12px;font-weight:700;border-radius:99px;padding:2px 9px;text-transform:uppercase;letter-spacing:.5px}
.pill.in{background:rgba(34,197,94,.15);color:#86efac}
.pill.out{background:rgba(154,154,170,.15);color:var(--gray)}
.pill.warn{background:rgba(239,68,68,.15);color:#fca5a5}
.pill.info{background:rgba(0,180,216,.15);color:#7dd3fc}
details>summary{cursor:pointer;list-style:none}
details>summary::-webkit-details-marker{display:none}
.weeknav{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:4px 0 14px}
.weeknav b{font-family:'Barlow Condensed',sans-serif;font-size:19px}
.tabs{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:18px}
.tabs a{color:#fff;text-decoration:none;padding:8px 14px;border-radius:8px;background:var(--card);border:1px solid var(--line);font-weight:600;font-size:15px}
.tabs a.on{background:var(--pink);border-color:var(--pink)}
nav.bottom{position:fixed;left:0;right:0;bottom:0;background:rgba(26,27,37,.97);backdrop-filter:blur(8px);border-top:1px solid var(--line);display:flex;justify-content:space-around;padding:6px 4px calc(6px + env(safe-area-inset-bottom));z-index:20}
nav.bottom a{flex:1;color:var(--gray);text-decoration:none;font-size:12px;font-weight:600;display:flex;flex-direction:column;align-items:center;gap:2px;padding:4px 0}
nav.bottom a.on{color:#fff}
nav.bottom a.on svg{stroke:var(--pink)}
nav.bottom svg{width:24px;height:24px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.prose p{margin-bottom:12px}
.prose p:last-child{margin-bottom:0}
`;

const ICONS = {
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  hours: '<rect x="3" y="4" width="18" height="17" rx="2"/><path d="M3 9h18M8 2v4M16 2v4"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>',
  docs: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>',
  admin: '<path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z"/><path d="M9 12l2 2 4-4"/>',
};

export function layout({ title, body, user = null, active = '', flash = null, wide = false, head = '' }) {
  const nav = user
    ? `<nav class="bottom">
${navLink('/', 'Clock', 'clock', active)}
${navLink('/hours', 'Hours', 'hours', active)}
${navLink('/info', 'Company', 'info', active)}
${navLink('/docs', 'Docs', 'docs', active)}
${user.role === 'admin' ? navLink('/admin', 'Admin', 'admin', active) : ''}
${user.role === 'manager' ? navLink('/admin', 'Manager', 'admin', active) : ''}
</nav>`
    : '';
  const who = user
    ? `<div class="who">${esc(user.name)}<br><a href="/pin" style="font-size:13px;text-decoration:none">Change PIN</a> \u00b7 <form method="post" action="/logout"><button class="linkbtn">Log out</button></form></div>`
    : '';
  const msg = flash ? `<div class="flash ${flash.type}">${esc(flash.text)}</div>` : '';
  return new Response(
    `<!DOCTYPE html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow"><meta name="theme-color" content="#12131a">
<title>${esc(title)} · Line Lite Team</title>
<link rel="icon" href="/favicon.ico"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><link rel="manifest" href="/site.webmanifest">
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Line Lite Team">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@600;700;800&family=Barlow:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>${CSS}</style>${head}
</head><body>
<header class="top"><img src="/logo.png" alt=""><b>LINE LITE TEAM</b>${who}</header>
<main class="${wide ? 'wide' : ''}">${msg}${body}</main>
${nav}
</body></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } },
  );
}

function navLink(href, label, icon, active) {
  return `<a href="${href}" class="${active === icon ? 'on' : ''}"><svg viewBox="0 0 24 24">${ICONS[icon]}</svg>${label}</a>`;
}

export function adminTabs(active, role = 'admin') {
  const tabs = role === 'manager'
    ? [
      ['now', '/admin', 'Who’s on'],
      ['applicants', '/admin/applicants', 'Applicants'],
      ['reports', '/admin/reports', 'Reports'],
    ]
    : [
      ['now', '/admin', 'Who’s on'],
      ['time', '/admin/time', 'Timesheets'],
      ['people', '/admin/people', 'Employees'],
      ['docs', '/admin/docs', 'Docs'],
      ['info', '/admin/info', 'Company info'],
      ['applicants', '/admin/applicants', 'Applicants'],
      ['bids', '/admin/bids', 'Bid requests'],
      ['subs', '/admin/subs', 'Subcontractors'],
      ['reports', '/admin/reports', 'Reports'],
    ];
  return `<div class="tabs">${tabs.map(([k, href, label]) => `<a href="${href}" class="${k === active ? 'on' : ''}">${label}</a>`).join('')}</div>`;
}
