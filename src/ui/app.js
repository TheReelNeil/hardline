'use strict';
const H = window.hardline;
const $ = (id) => document.getElementById(id);
let S = null;
let tab = 'files';
let query = '';
let draggingOut = false;
const thumbs = new Map();
let thumbVer = 0;
const sig = {};

// key, label, line under it, hover note, true if it is set per machine rather than shared
const SWITCHES = [
  ['clipboard', 'Shared clipboard', 'Copy on one, paste on the other', 'Text and pictures you copy on one machine can be pasted on the other. Anything a password manager copies is never sent.'],
  ['wifi', 'Wi-Fi fallback', 'Syncs when the cable is out', 'If the cable is unplugged, carry on over Wi-Fi when both machines are on the same network. Slower than the cable.'],
  ['bin', '30 day bin', 'Deleted files stay on both', 'Deleted files are kept in the Bin for 30 days. Switched off, a delete is final.'],
  ['keepBoth', 'Keep both on a clash', 'If a file changes on both sides', 'If the same file is changed on both machines while unplugged, both copies are kept. Switched off, the newest one wins and the other goes to the bin.'],
  ['resume', 'Resume big copies', 'Picks up where it left off', 'If a copy is interrupted it carries on from where it stopped instead of starting again.'],
  ['activity', 'Recent activity', 'Keeps a list of what changed', 'Keeps the list shown on the Activity tab.'],
  ['thumbs', 'Thumbnails', 'Show a preview of each file', 'Shows a small picture of each file in the list instead of its type.'],
  ['watch', 'Watched folders', 'Adds new files from chosen folders', 'Copies new files from the folders listed under Watched folders into Hardline. Switched off, those folders are ignored.'],
  ['open', 'Open on the other machine', 'Send a file or link to open there', 'Lets either machine make a shared file or a web link open on the other one.'],
  ['clipHistory', 'Clipboard history', 'Keeps the last 20 things copied', 'Keeps the list on the Clipboard tab. Anything a password manager copies is never kept.'],
  ['notes', 'Shared notepad', 'One page of notes on both', 'Shows the Notes tab, one page that is the same on both machines.'],
  ['peerStatus', 'Other machine status', 'Battery and whether it is in use', 'Each machine tells the other its battery level and whether it is being used.'],
  ['startAtLogin', 'Start with the computer', 'Opens quietly in the tray', 'Starts Hardline when you sign in to this computer. This one is set separately on each machine.', true],
];

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function size(n) {
  if (n < 1024) return n + ' B';
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return (n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)) + ' ' + u[i];
}
function ago(t) {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) { const m = Math.floor(s / 60); return m + (m === 1 ? ' minute ago' : ' minutes ago'); }
  if (s < 86400) { const h = Math.floor(s / 3600); return h + (h === 1 ? ' hour ago' : ' hours ago'); }
  const d = new Date(t), now = new Date();
  const days = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
  if (days === 1) return 'yesterday';
  if (days < 7) return 'on ' + d.toLocaleDateString(undefined, { weekday: 'long' });
  return 'on ' + d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}
function dur(secs) {
  if (secs < 1.5) return '1 second';
  if (secs < 90) return Math.round(secs) + ' seconds';
  const m = Math.round(secs / 60);
  return m + (m === 1 ? ' minute' : ' minutes');
}
const peer = () => (S && S.peer) || 'the other machine';
const FOLDER = '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><path d="M2 6a2 2 0 012-2h4l2 2h6a2 2 0 012 2v6a2 2 0 01-2 2H4a2 2 0 01-2-2z"></path></svg>';
const ICON_OUT = '<svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 4H5a1 1 0 00-1 1v10a1 1 0 001 1h3M12 6l4 4-4 4M16 10H8"></path></svg>';
const ICON_OPEN = '<svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="14" height="10" rx="1.5"></rect><path d="M7 17h6M10 7v4M8 9l2-2 2 2"></path></svg>';
const ICON_X = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"></path></svg>';
const ICON_BIN = '<svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h12M8 6V4h4v2M6 6l1 10h6l1-10"></path></svg>';
function ext(name) {
  const i = name.lastIndexOf('.');
  const e = i > 0 ? name.slice(i + 1).toUpperCase() : '';
  return e && e.length <= 4 ? e : 'FILE';
}
function setHtml(el, key, html) { if (sig[key] === html) return false; sig[key] = html; el.innerHTML = html; return true; }

function renderBar() {
  let html;
  if (S.status === 'connected') {
    const busy = !S.allSynced;
    html = '<span class="name">' + esc(S.me) + '</span><span class="wire"></span><span class="mid"><span class="led' + (busy ? ' busy' : '') + '"></span><span>' + (busy ? 'Copying' : 'In sync') + '</span></span><span class="wire"></span><span class="name">' + esc(peer()) + '</span>';
  } else {
    html = '<span class="name">' + esc(S.me) + '</span><span class="wire off"></span><span class="mid"><span class="led off"></span><span>' + (S.status === 'pairing' ? 'Pairing' : 'Looking for ' + esc(peer())) + '</span></span>';
  }
  setHtml($('capsule'), 'capsule', html);
  $('well-sub').textContent = 'They show up on ' + peer() + ' straight away. No send button.';
}

function stateCell(f) {
  if (f.state === 'both') return '<div class="state"><span class="led"></span><span>On both</span></div>';
  if (f.state === 'copying') return '<div class="state pct" data-pct>' + (f.pct == null ? 'Copying' : f.pct + '%') + '</div>';
  return '<div class="state"><span class="led off"></span><span>' + (S.status === 'connected' ? 'Queued' : 'Waiting for the link') + '</span></div>';
}
function renderFiles() {
  const list = S.files.filter((f) => !query || f.name.toLowerCase().includes(query));
  // Rebuild the rows only when something other than the percentage changed, so hovering and dragging stay smooth.
  const shape = JSON.stringify([list.map((f) => [f.name, f.dir, f.size, f.count, f.mt, f.state, f.by, f.pct == null]), S.status, S.peer, S.settings.thumbs, S.settings.open, S.settings.bin, thumbVer, Math.floor(Date.now() / 60000)]);
  if (sig.filesShape !== shape) {
    sig.filesShape = shape;
    $('files').innerHTML = list.length ? list.map((f) => {
      const key = f.name + '|' + f.mt;
      let tile = '<div class="tile inset">' + (f.dir ? FOLDER : esc(ext(f.name))) + '</div>';
      if (S.settings.thumbs && !f.dir && f.state === 'both') {
        if (thumbs.get(key)) tile = '<div class="tile pic"><img alt="" src="' + thumbs.get(key) + '"></div>';
        else if (!thumbs.has(key)) { thumbs.set(key, null); H.thumb(f.name).then((d) => { if (d) { thumbs.set(key, d); thumbVer++; render(); } }); }
      }
      const where = f.by === 'me' ? 'from this machine' : 'from ' + esc(peer());
      const meta = f.dir ? 'Folder, ' + f.count + (f.count === 1 ? ' file, ' : ' files, ') + size(f.size) : size(f.size) + ', ' + where + ', changed ' + ago(f.mt);
      const bar = f.state === 'copying' ? '<div class="trough' + (f.pct == null ? ' busy' : '') + '"><div data-bar></div></div>' : '';
      return '<div class="row file" draggable="true" data-name="' + esc(f.name) + '" title="Double click to open. Drag it out of the window to move it out of Hardline.">' + tile +
        '<div class="info"><div class="name">' + esc(f.name) + '</div><div class="meta">' + meta + '</div>' + bar + '</div>' +
        '<div class="acts">' + (S.settings.open ? '<button class="icon-btn press" data-act="open" aria-label="Open on the other machine" title="Open this on ' + esc(peer()) + '">' + ICON_OPEN + '</button>' : '') + '<button class="icon-btn press" data-act="out" aria-label="Move out" title="Move this out of Hardline to a folder you choose. It leaves the shared space on both machines.">' + ICON_OUT + '</button>' +
        '<button class="icon-btn press" data-act="bin" aria-label="Move to the bin" title="' + (S.settings.bin ? 'Delete on both machines. A copy is kept in the Bin for 30 days.' : 'Delete on both machines for good. The bin is switched off.') + '">' + ICON_BIN + '</button></div>' +
        stateCell(f) + '</div>';
    }).join('') : '<div class="empty">' + (query ? 'Nothing matches that search.' : 'Nothing shared yet. Drop a file in to start.') + '</div>';
  }
  for (const f of list) {
    if (f.state !== 'copying' || f.pct == null) continue;
    const row = $('files').querySelector('[data-name="' + CSS.escape(f.name) + '"]');
    if (!row) continue;
    const bar = row.querySelector('[data-bar]'), pct = row.querySelector('[data-pct]');
    if (bar) bar.style.width = f.pct + '%';
    if (pct) pct.textContent = f.pct + '%';
  }
}
function renderActivity() {
  setHtml($('activity'), 'activity', S.activity.length ? S.activity.map((a) => '<div class="act-line"><div>' + esc(a.text) + '</div><div class="when">' + ago(a.t) + '</div></div>').join('') :
    '<div class="empty">' + (S.settings.activity ? 'Nothing has happened yet.' : 'Recent activity is switched off.') + '</div>');
}
function renderBin() {
  setHtml($('bin'), 'bin', S.bin.length ? S.bin.map((g) =>
    '<div class="row" data-id="' + esc(g.id) + '"><div class="tile inset">' + (g.dir ? FOLDER : esc(ext(g.name))) + '</div>' +
    '<div class="info"><div class="name">' + esc(g.name) + '</div><div class="meta">' + (g.dir ? g.count + (g.count === 1 ? ' file, ' : ' files, ') : '') + size(g.size) + ', deleted ' + ago(g.when) + ', ' + g.daysLeft + (g.daysLeft === 1 ? ' day left' : ' days left') + '</div></div>' +
    '<button class="btn small raised-sm press" data-act="restore" title="Put this back in the shared space on both machines">Restore</button></div>').join('') :
    '<div class="empty">The bin is empty.</div>');
  $('empty-bin').hidden = !S.bin.length;
}
function renderClips() {
  setHtml($('clips'), 'clips', S.clips.length ? S.clips.map((c) =>
    '<div class="row" data-id="' + esc(c.id) + '">' + (c.thumb ? '<div class="tile pic"><img alt="" src="' + c.thumb + '"></div>' : '<div class="tile inset">' + (c.kind === 'text' ? 'TXT' : 'PIC') + '</div>') +
    '<div class="info"><div class="clip-text">' + esc(c.preview || '') + '</div><div class="meta">' + (c.from === 'me' ? 'Copied on this machine' : 'Copied on ' + esc(peer())) + ', ' + ago(c.t) + '</div></div>' +
    '<button class="btn small raised-sm press" data-act="copy" title="Put this back on the clipboard, ready to paste on either machine">Copy</button></div>').join('') :
    '<div class="empty">Nothing copied yet.</div>');
  $('clips-clear').hidden = !S.clips.length;
}
function renderWatches() {
  setHtml($('watches'), 'watches', S.watches.map((w) =>
    '<div class="watch-row" data-dir="' + esc(w.dir) + '"><div class="txt"><div class="strong">' + esc(w.name) + '</div><div class="path" title="' + esc(w.dir) + '">' + esc(w.dir) + '</div></div>' +
    '<button class="icon-btn small press" data-act="unwatch" aria-label="Stop watching" title="Stop watching this folder. Nothing is deleted.">' + ICON_X + '</button></div>').join('') +
    (S.settings.watch ? '' : '<div class="muted small">Watched folders are switched off.</div>'));
}
function renderPeer() {
  const p = S.peerStatus;
  $('stat-peer-box').hidden = !S.settings.peerStatus;
  $('stat-peer').textContent = peer();
  let sub = S.status === 'connected' ? 'Connected' : 'Not reachable. It may be asleep, off, or have Hardline closed.';
  if (S.status === 'connected' && p) {
    const power = p.battery == null ? '' : (p.onBattery || p.battery < 100) ? p.battery + '% ' + (p.charging ? 'and charging' : 'on battery') : 'On mains power';
    const use = p.locked ? 'Screen locked' : p.idle < 120 ? 'In use' : 'Idle for ' + dur(p.idle);
    sub = (power ? power + '. ' : '') + use + '.' + (p.version && S.version && p.version !== S.version ? ' It is on version ' + p.version + ', this machine is on ' + S.version + '.' : '');
  }
  $('stat-peer-sub').textContent = sub;
}
function renderUpdate() {
  const u = S.update || { status: 'idle' };
  const show = u.status === 'downloading' || u.status === 'ready' || u.status === 'manual';
  $('update').hidden = !show;
  $('version').textContent = 'Version ' + S.version + '. Check for updates';
  if (!show) return;
  $('update-title').textContent = u.status === 'ready' ? 'Version ' + u.version + ' is ready' : u.status === 'manual' ? 'Version ' + u.version + ' is out' : 'Downloading version ' + u.version;
  $('update-sub').textContent = u.status === 'ready' ? 'It installs when you close Hardline, or now.' : u.status === 'manual' ? 'It could not install by itself on this machine.' : (u.pct || 0) + '% so far. Nothing to do.';
  $('update-btn').hidden = u.status === 'downloading';
  $('update-btn').textContent = u.status === 'ready' ? 'Restart to update' : 'Get it';
}
function renderSwitches() {
  const box = $('switches');
  if (!box.childElementCount) {
    box.innerHTML = SWITCHES.map(([k, label, desc, note]) =>
      '<div class="sw-row" title="' + esc(note) + '"><div class="txt"><div class="strong">' + esc(label) + '</div><div class="muted small">' + esc(desc) + '</div></div>' +
      '<button class="switch" role="switch" data-key="' + k + '" aria-label="' + esc(label) + '"><span class="track"><span class="knob"><span class="led"></span></span></span></button></div>').join('');
  }
  for (const [k, , , , isLocal] of SWITCHES) {
    const on = isLocal ? !!S[k] : !!S.settings[k];
    const b = box.querySelector('[data-key="' + k + '"]');
    b.setAttribute('aria-checked', on ? 'true' : 'false');
    b.querySelector('.led').classList.toggle('off', !on);
  }
}
function renderStats() {
  $('stat-link').textContent = S.status !== 'connected' ? 'Not connected' : (S.kind === 'wifi' ? 'Wi-Fi' : 'Cable');
  let sub = '';
  if (S.status === 'connected') {
    if (S.speed > 1024) sub = 'Copying at ' + size(S.speed) + ' a second';
    else if (S.testing) sub = 'Measuring the speed';
    else if (S.linkSpeed > 1024) sub = 'About ' + size(S.linkSpeed) + ' a second. 1 GB takes about ' + dur(1073741824 / S.linkSpeed) + '.';
    else sub = 'Click to measure the speed';
  }
  $('stat-link-sub').textContent = sub;
  $('stat-shared').textContent = S.files.length + (S.files.length === 1 ? ' item, ' : ' items, ') + size(S.total);
  $('unpair').hidden = !S.peer;
  let html;
  if (S.status === 'connected') html = S.allSynced ? '<span class="led"></span><span>Everything is on both machines</span>' : '<span class="led busy"></span><span>Copying' + (S.speed > 1024 ? ', ' + size(S.speed) + ' a second' : '') + '</span>';
  else if (S.status === 'pairing') html = '<span class="led busy"></span><span>Pairing with ' + esc(S.pairing.name) + '</span>';
  else html = '<span class="led off"></span><span>' + (S.peer ? 'Not connected. Changes will catch up when the link is back.' : 'Open Hardline on the other machine and plug in the cable') + '</span>';
  setHtml($('status'), 'status', html);
}
function renderMini() {
  document.body.classList.toggle('mini', !!S.mini);
  if (!S.mini) return;
  const cur = S.files.find((f) => f.state === 'copying');
  const waiting = S.files.filter((f) => f.state === 'waiting').length;
  let html;
  if (cur) {
    html = '<div class="live-row"><span class="led busy"></span><span class="live-name">' + esc(cur.name) + '</span><span class="strong" data-pct>' + (cur.pct == null ? '' : cur.pct + '%') + '</span></div>' +
      '<div class="trough' + (cur.pct == null ? ' busy' : '') + '"><div data-bar></div></div>' +
      '<div class="live-sub">' + (S.speed > 1024 ? size(S.speed) + ' a second' : 'Copying') + (waiting ? ', ' + waiting + ' more waiting' : '') + '</div>';
  } else {
    const last = S.activity[0];
    const line = S.status === 'connected' ? (waiting ? waiting + ' waiting to copy' : 'Everything is on both machines') : S.status === 'pairing' ? 'Pairing' : S.peer ? 'Not connected to ' + esc(peer()) : 'Looking for the other machine';
    html = '<div class="live-row"><span class="led' + (S.status === 'connected' ? (waiting ? ' busy' : '') : ' off') + '"></span><span class="live-name">' + line + '</span></div>' +
      (last ? '<div class="live-sub">' + esc(last.text) + ', ' + ago(last.t) + '</div>' : '');
  }
  const shape = html.replace(/>\d+%</, '><');
  if (sig.mini !== shape) { sig.mini = shape; $('mini-live').innerHTML = html; }
  if (cur && cur.pct != null) {
    const bar = $('mini-live').querySelector('[data-bar]'), pct = $('mini-live').querySelector('[data-pct]');
    if (bar) bar.style.width = cur.pct + '%';
    if (pct) pct.textContent = cur.pct + '%';
  }
}
function renderPair() {
  const p = S.pairing;
  $('pair').hidden = !p;
  if (!p) return;
  $('pair-title').textContent = 'Pair with ' + p.name + '?';
  $('pair-code').textContent = p.code;
  $('pair-yes').hidden = $('pair-no').hidden = !!p.accepted;
  $('pair-wait').hidden = !p.accepted;
}
function render() {
  if (!S) return;
  const hidden = { clips: !S.settings.clipHistory, notes: !S.settings.notes };
  if (hidden[tab]) tab = 'files';
  renderBar(); renderFiles(); renderActivity(); renderBin(); renderClips(); renderWatches(); renderPeer(); renderUpdate(); renderSwitches(); renderStats(); renderMini(); renderPair();
  for (const t of document.querySelectorAll('.tab')) t.hidden = !!hidden[t.dataset.tab];
  for (const t of document.querySelectorAll('.tab')) { t.classList.toggle('on', t.dataset.tab === tab); t.setAttribute('aria-pressed', t.dataset.tab === tab ? 'true' : 'false'); }
  for (const v of ['files', 'activity', 'bin', 'clips', 'notes']) $('view-' + v).hidden = v !== tab;
}

let toastTimer = null;
function toast(t) {
  const el = $('toast');
  el.innerHTML = '<span>' + esc(t.text) + '</span>' + (t.undo ? '<button class="press" data-undo="' + esc(t.undo) + '">Undo</button>' : '');
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, t.undo ? 9000 : 4500);
}

// ---------- wiring ----------
$('bar').classList.add(H.platform === 'darwin' ? 'mac' : H.platform === 'win32' ? 'win' : 'other');
$('tabs').addEventListener('click', (e) => { const b = e.target.closest('.tab'); if (b) { tab = b.dataset.tab; render(); } });
$('search').addEventListener('input', (e) => { query = e.target.value.trim().toLowerCase(); tab = 'files'; render(); });
$('add').addEventListener('click', () => H.addDialog());
$('mini').addEventListener('click', () => H.setMini(true));
$('update-btn').addEventListener('click', () => H.updateInstall());
$('version').addEventListener('click', () => H.updateCheck().then((ok) => toast({ text: ok ? 'Checking for a newer version.' : 'Updates only work in the installed app.' })));
$('stat-link-box').addEventListener('click', () => H.testSpeed());
$('expand').addEventListener('click', () => H.setMini(false));
$('mini-top').classList.add(H.platform === 'win32' ? 'win' : 'other');
$('open-folder').addEventListener('click', () => H.openFolder());
$('unpair').addEventListener('click', () => { if (confirm('Forget ' + peer() + '? The two machines will stop sharing until you pair them again. No files are deleted.')) H.unpair(); });
$('empty-bin').addEventListener('click', () => { if (confirm('Empty the bin on this machine? This cannot be undone.')) H.binDelete(null); });
$('switches').addEventListener('click', (e) => {
  const b = e.target.closest('.switch');
  if (!b) return;
  const on = b.getAttribute('aria-checked') !== 'true';
  const local = SWITCHES.find((s) => s[0] === b.dataset.key)[4];
  if (local) H.setLocal(b.dataset.key, on); else H.set(b.dataset.key, on);
});
$('files').addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const name = b.closest('.row').dataset.name;
  if (b.dataset.act === 'bin') H.remove(name);
  else if (b.dataset.act === 'open') H.openOnPeer(name).then((ok) => toast({ text: ok ? name + ' is opening on ' + peer() : 'Not connected to ' + peer() + ', so it could not be opened there.' }));
  else H.moveOut(name);
});
$('files').addEventListener('dblclick', (e) => { const r = e.target.closest('.row'); if (r && !e.target.closest('[data-act]')) H.open(r.dataset.name); });
$('files').addEventListener('dragstart', (e) => {
  const r = e.target.closest('.row');
  e.preventDefault();
  if (!r) return;
  draggingOut = true;
  H.dragOut(r.dataset.name);
});
$('bin').addEventListener('click', (e) => { const b = e.target.closest('[data-act="restore"]'); if (b) H.restore(b.closest('.row').dataset.id); });
$('toast').addEventListener('click', (e) => { const b = e.target.closest('[data-undo]'); if (b) { H.undo(b.dataset.undo); $('toast').hidden = true; } });
$('clips').addEventListener('click', (e) => { const b = e.target.closest('[data-act="copy"]'); if (b) { H.clipUse(b.closest('.row').dataset.id); toast({ text: 'Copied. Paste it on either machine.' }); } });
$('clips-clear').addEventListener('click', () => H.clipClear());
$('watch-add').addEventListener('click', () => H.watchAdd().then((err) => { if (err) toast({ text: err }); }));
$('watches').addEventListener('click', (e) => { const b = e.target.closest('[data-act="unwatch"]'); if (b) H.watchRemove(b.closest('.watch-row').dataset.dir); });
// Shared notes: save shortly after typing stops, and take in changes made on the other machine.
let noteTimer = null;
$('note').addEventListener('input', () => { clearTimeout(noteTimer); noteTimer = setTimeout(() => H.noteSet($('note').value), 350); });
function noteIn(text) {
  const el = $('note');
  if (el.value === text) return;
  const at = el.selectionStart;
  el.value = text;
  if (document.activeElement === el) el.setSelectionRange(Math.min(at, text.length), Math.min(at, text.length));
}
H.onNote(noteIn);
H.noteGet().then(noteIn);
// Tell the other machine about this one's battery.
if (navigator.getBattery) navigator.getBattery().then((b) => {
  const tell = () => H.battery({ level: b.level, charging: b.charging });
  tell(); b.addEventListener('levelchange', tell); b.addEventListener('chargingchange', tell);
}).catch(() => {});
$('pair-yes').addEventListener('click', () => H.pair(true));
$('pair-no').addEventListener('click', () => H.pair(false));

// Dropping files anywhere on the window adds them.
let depth = 0;
const types = (e) => Array.from((e.dataTransfer && e.dataTransfer.types) || []);
const isLink = (e) => !draggingOut && !types(e).includes('Files') && types(e).includes('text/uri-list') && S && S.settings.open;
const hasFiles = (e) => !draggingOut && e.dataTransfer && (types(e).includes('Files') || isLink(e));
window.addEventListener('mousemove', (e) => { if (draggingOut && e.buttons === 0) draggingOut = false; });
window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; $('veil-text').textContent = isLink(e) ? 'Let go to open this link on ' + peer() : 'Let go to add to Hardline'; $('veil').hidden = false; });
window.addEventListener('dragover', (e) => { e.preventDefault(); if (hasFiles(e)) e.dataTransfer.dropEffect = 'copy'; });
window.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) $('veil').hidden = true; });
window.addEventListener('drop', (e) => {
  e.preventDefault();
  depth = 0; $('veil').hidden = true;
  if (draggingOut) { draggingOut = false; return; }
  if (isLink(e)) {
    const url = (e.dataTransfer.getData('text/uri-list') || '').split('\n').map((x) => x.trim()).find((x) => /^https?:\/\//i.test(x));
    if (url) H.openUrl(url).then((ok) => toast({ text: ok ? 'Link is opening on ' + peer() : 'Not connected to ' + peer() + ', so the link was not sent.' }));
    return;
  }
  const paths = [];
  for (const f of Array.from(e.dataTransfer.files || [])) { const p = H.pathFor(f); if (p) paths.push(p); }
  if (paths.length) { tab = 'files'; H.addPaths(paths); render(); }
  else if (e.dataTransfer.files && e.dataTransfer.files.length) toast({ text: 'That could not be added. Try the Add files button instead.' });
});

H.onState((s) => { S = s; render(); });
H.onToast(toast);
H.state().then((s) => { S = s; render(); });
setInterval(render, 30000);
