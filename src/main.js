'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, nativeImage, clipboard, screen, nativeTheme, powerMonitor } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { Engine } = require('./engine/engine');
const U = require('./engine/util');

if (!app.requestSingleInstanceLock()) { app.quit(); return; }

const isMac = process.platform === 'darwin';
const asset = (n) => path.join(__dirname, '..', 'build', n);
let win = null, tray = null, engine = null, quitting = false;
const RELEASES = 'https://github.com/TheReelNeil/hardline/releases/latest';
let update = { status: 'idle', version: null, pct: 0 };
let updater = null;

// Automatic updates. Hardline looks for a newer build, downloads it quietly, and installs it
// the next time the app is closed, or straight away from the Restart to update button.
function setupUpdates() {
  if (!app.isPackaged) return;
  let autoUpdater;
  try { ({ autoUpdater } = require('electron-updater')); } catch (e) { return; }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = null;
  const set = (o) => { update = Object.assign({}, update, o); push(); };
  autoUpdater.on('update-available', (i) => set({ status: 'downloading', version: i.version, pct: 0 }));
  autoUpdater.on('download-progress', (p) => set({ status: 'downloading', pct: Math.floor(p.percent || 0) }));
  autoUpdater.on('update-downloaded', (i) => set({ status: 'ready', version: i.version }));
  autoUpdater.on('update-not-available', () => set({ status: 'idle', version: null }));
  // If a newer version was found but could not be put in place by itself, offer the download page instead.
  autoUpdater.on('error', () => { if (update.version && update.status !== 'ready') set({ status: 'manual' }); });
  const check = () => { autoUpdater.checkForUpdates().catch(() => {}); };
  setTimeout(check, 8000);
  setInterval(check, 3 * 3600 * 1000);
  updater = { check, install: () => { quitting = true; autoUpdater.quitAndInstall(false, true); } };
}
let local = {};
const localFile = () => path.join(app.getPath('userData'), 'local.json');

function defaultName() {
  const h = os.hostname();
  if (process.platform === 'win32') return 'Windows PC';
  if (isMac) return /air/i.test(h) ? 'MacBook Air' : /macbook/i.test(h) ? 'MacBook' : 'Mac';
  return h;
}
const SURFACE = () => (nativeTheme.shouldUseDarkColors ? '#1E2024' : '#E8EBEF');
const overlay = () => ({ color: SURFACE(), symbolColor: nativeTheme.shouldUseDarkColors ? '#ECEEF2' : '#1B1F26', height: local.mini ? 36 : 68 });
const MINI = { width: 340, height: 204 };

function createWindow(show) {
  win = new BrowserWindow({
    width: 1180, height: 780, minWidth: 700, minHeight: 520, show: false, title: 'Hardline',
    backgroundColor: SURFACE(), icon: asset('icon.png'),
    titleBarStyle: 'hidden',
    ...(isMac ? { trafficLightPosition: { x: 20, y: 25 } } : { titleBarOverlay: overlay() }),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  win.once('ready-to-show', () => { if (local.mini) applyMini(true, true); if (show) win.show(); });
  // Closing the window keeps Hardline running in the tray so files keep moving.
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}
// Minimal mode: the window shrinks to a small box that stays on top of other windows
// and shows only the drop space and what is moving right now.
function applyMini(on, starting) {
  if (!win || win.isDestroyed()) return;
  win.setResizable(true);
  if (on) {
    if (!starting) local.bounds = win.getBounds();
    const area = screen.getDisplayMatching(win.getBounds()).workArea;
    win.setMinimumSize(MINI.width, MINI.height);
    win.setBounds({ x: area.x + area.width - MINI.width - 24, y: area.y + area.height - MINI.height - 24, width: MINI.width, height: MINI.height });
    win.setAlwaysOnTop(true, 'floating');
    win.setResizable(false);
  } else {
    win.setAlwaysOnTop(false);
    win.setMinimumSize(700, 520);
    if (local.bounds && local.bounds.width >= 700) win.setBounds(local.bounds); else { win.setSize(1180, 780); win.center(); }
  }
  if (isMac) { try { win.setWindowButtonVisibility(!on); } catch (e) {} } else { try { win.setTitleBarOverlay(overlay()); } catch (e) {} }
}
function setMini(on) {
  if (!!local.mini === !!on) return;
  local.mini = !!on;
  applyMini(local.mini, false);
  U.writeJson(localFile(), local);
  push();
}
function showWindow() { if (!win) return; if (win.isMinimized()) win.restore(); win.show(); win.focus(); }

function fullState() {
  return Object.assign(engine.state(), {
    platform: process.platform, startAtLogin: !!local.startAtLogin, mini: !!local.mini, version: app.getVersion(), update,
    clips: engine.settings.clipHistory ? clips.map((x) => ({ id: x.id, t: x.t, kind: x.kind, from: x.from, preview: x.kind === 'text' ? x.text.slice(0, 240) : x.label, thumb: x.thumb || null })) : [],
  });
}
let pushTimer = null;
function push() {
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    if (win && !win.isDestroyed()) win.webContents.send('state', fullState());
    updateTray();
  }, 120);
}

function updateTray() {
  if (!tray) return;
  const s = engine.state();
  const line = s.status === 'connected' ? (s.allSynced ? 'In sync with ' + s.peer : 'Copying') : s.status === 'pairing' ? 'Waiting to pair' : 'Looking for ' + (s.peer || 'the other machine');
  tray.setToolTip('Hardline: ' + line);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Hardline', click: showWindow },
    { label: line, enabled: false },
    { type: 'separator' },
    { label: 'Open the shared folder', click: () => shell.openPath(engine.sharedDir) },
    { type: 'separator' },
    { label: 'Quit Hardline', click: () => { quitting = true; app.quit(); } },
  ]));
}

// ---------- shared clipboard ----------
let lastClip = '';
const sha = (b) => crypto.createHash('sha1').update(b).digest('hex');
function concealed() {
  // Password managers mark what they copy as private. Those never leave this machine.
  try {
    for (const f of ['org.nspasteboard.ConcealedType', 'org.nspasteboard.TransientType', 'ExcludeClipboardContentFromMonitorProcessing', 'Clipboard Viewer Ignore']) {
      if (clipboard.has(f)) return true;
    }
  } catch (e) {}
  return false;
}
function clipSignature() {
  const text = clipboard.readText();
  if (text) return { sig: 't' + sha(text), text };
  const img = clipboard.readImage();
  if (!img.isEmpty()) {
    const size = img.getSize();
    return { sig: 'i' + size.width + 'x' + size.height + sha(img.resize({ width: 32 }).toBitmap()), img };
  }
  return { sig: '' };
}
// Clipboard history: the last 20 things copied on either machine, kept on this computer.
let clips = [];
const clipsFile = () => path.join(app.getPath('userData'), 'clips.json');
const clipsDir = () => path.join(app.getPath('userData'), 'clips');
function saveClips() { try { U.writeJson(clipsFile(), clips); } catch (e) {} }
function clipAdd(c, from) {
  if (!engine || !engine.settings.clipHistory || !c || !c.sig) return;
  const old = clips.find((x) => x.sig === c.sig);
  if (old) { old.t = Date.now(); old.from = from; clips = [old, ...clips.filter((x) => x !== old)]; }
  else {
    const item = { id: Date.now().toString(36) + crypto.randomBytes(2).toString('hex'), t: Date.now(), sig: c.sig, from };
    if (c.text) { item.kind = 'text'; item.text = c.text.slice(0, 100000); }
    else {
      try {
        fs.mkdirSync(clipsDir(), { recursive: true });
        fs.writeFileSync(path.join(clipsDir(), item.id + '.png'), c.img.toPNG());
        const s = c.img.getSize();
        item.kind = 'image'; item.label = 'Picture, ' + s.width + ' by ' + s.height; item.thumb = c.img.resize({ height: 84 }).toDataURL();
      } catch (e) { return; }
    }
    clips.unshift(item);
    while (clips.length > 20) { const x = clips.pop(); if (x.kind === 'image') fs.rm(path.join(clipsDir(), x.id + '.png'), { force: true }, () => {}); }
  }
  saveClips();
  push();
}
function clipUse(id) {
  const x = clips.find((c) => c.id === id);
  if (!x) return;
  try {
    if (x.kind === 'text') clipboard.writeText(x.text);
    else clipboard.writeImage(nativeImage.createFromPath(path.join(clipsDir(), x.id + '.png')));
  } catch (e) {}
}
function clipClear() {
  for (const x of clips) if (x.kind === 'image') fs.rm(path.join(clipsDir(), x.id + '.png'), { force: true }, () => {});
  clips = [];
  saveClips();
  push();
}
function clipboardTick() {
  if (!engine) return;
  const share = !!engine.link && engine.settings.clipboard;
  if (!share && !engine.settings.clipHistory) { lastClip = ''; return; }
  let c;
  try { c = clipSignature(); } catch (e) { return; }
  if (!lastClip) { lastClip = c.sig || 'empty'; return; }        // ignore whatever was copied before Hardline started watching
  if (!c.sig || c.sig === lastClip) return;
  lastClip = c.sig;
  if (concealed()) return;
  clipAdd(c, 'me');
  if (!share) return;
  if (c.text) { if (c.text.length < 2000000) engine.sendClipboard({ kind: 'text', data: c.text }); return; }
  const png = c.img.toPNG();
  if (png.length < 20 * 1024 * 1024) engine.sendClipboard({ kind: 'image', data: png.toString('base64') });
}
function clipboardIn(o) {
  try {
    if (o.kind === 'text' && typeof o.data === 'string') clipboard.writeText(o.data);
    else if (o.kind === 'image') clipboard.writeImage(nativeImage.createFromBuffer(Buffer.from(o.data, 'base64')));
    const c = clipSignature();
    lastClip = c.sig || 'empty';
    clipAdd(c, 'peer');
  } catch (e) {}
}

// What this machine tells the other one about itself.
let battery = null, locked = false;
function sendStatus() {
  if (!engine) return;
  let onBattery = false, idle = 0;
  try { onBattery = powerMonitor.isOnBatteryPower(); idle = powerMonitor.getSystemIdleTime(); } catch (e) {}
  engine.sendStatus({ battery: battery ? Math.round(battery.level * 100) : null, charging: battery ? !!battery.charging : false, onBattery, idle, locked, version: app.getVersion() });
}

// ---------- thumbnails ----------
const IMAGE = /\.(png|jpe?g|gif|webp|bmp)$/i;
async function thumb(name) {
  const abs = path.join(engine.sharedDir, name);
  try {
    const img = await nativeImage.createThumbnailFromPath(abs, { width: 96, height: 96 });
    if (!img.isEmpty()) return img.toDataURL();
  } catch (e) {}
  try {
    if (IMAGE.test(name) && fs.statSync(abs).size < 40 * 1024 * 1024) {
      const img = nativeImage.createFromPath(abs);
      if (!img.isEmpty()) return img.resize({ width: 96 }).toDataURL();
    }
  } catch (e) {}
  return null;
}

const safeName = (n) => typeof n === 'string' && n && !n.includes('/') && !n.includes('\\') && n !== '..' && n !== '.';

app.whenReady().then(async () => {
  local = U.readJson(localFile(), {});
  engine = new Engine({
    dataDir: path.join(app.getPath('userData'), 'engine'),
    sharedDir: path.join(app.getPath('home'), 'Hardline'),
    name: defaultName(),
    log: (...a) => console.log('[hardline]', ...a),
  });
  await engine.start();
  engine.on('change', push);
  engine.on('progress', push);
  engine.on('pair-request', () => { setMini(false); push(); showWindow(); });
  engine.on('clipboard', clipboardIn);
  clips = U.readJson(clipsFile(), []);
  engine.on('note', () => { if (win && !win.isDestroyed()) win.webContents.send('note', engine.note.text); });
  engine.on('open-request', async (o) => {
    const toast = (text) => { if (win && !win.isDestroyed()) win.webContents.send('toast', { text }); };
    if (o.kind === 'url') {
      if (typeof o.url === 'string' && /^https?:\/\//i.test(o.url) && o.url.length < 4000) { shell.openExternal(o.url); toast('Opened a link sent from ' + engine.peerName); }
      return;
    }
    if (!safeName(o.name)) return;
    const abs = await engine.whenHere(o.name, 30000);
    if (abs) { shell.openPath(abs); toast(o.name + ' opened, sent from ' + engine.peerName); }
  });
  setInterval(sendStatus, 20000);
  setTimeout(sendStatus, 3000);
  try {
    powerMonitor.on('lock-screen', () => { locked = true; sendStatus(); });
    powerMonitor.on('unlock-screen', () => { locked = false; sendStatus(); });
    powerMonitor.on('resume', () => { locked = false; sendStatus(); });
  } catch (e) {}
  setInterval(clipboardTick, 800);
  if (isMac) U.refreshMacPorts();

  const hidden = process.argv.includes('--hidden') || (isMac && app.getLoginItemSettings().wasOpenedAtLogin);
  createWindow(!hidden);

  try {
    let icon = nativeImage.createFromPath(asset(isMac ? 'trayTemplate.png' : 'tray.png'));
    if (isMac) icon.setTemplateImage(true);
    tray = new Tray(icon);
    tray.on('click', () => { if (!isMac) showWindow(); });
    updateTray();
  } catch (e) { console.log('tray unavailable', e.message); }

  nativeTheme.on('updated', () => {
    if (!win || win.isDestroyed()) return;
    win.setBackgroundColor(SURFACE());
    if (!isMac) { try { win.setTitleBarOverlay(overlay()); } catch (e) {} }
  });

  ipcMain.handle('state', () => fullState());
  ipcMain.handle('add-dialog', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Add to Hardline', buttonLabel: 'Add', properties: isMac ? ['openFile', 'openDirectory', 'multiSelections'] : ['openFile', 'multiSelections'] });
    if (!r.canceled && r.filePaths.length) await engine.addPaths(r.filePaths);
  });
  ipcMain.handle('add-paths', (_e, paths) => engine.addPaths((paths || []).filter((p) => typeof p === 'string' && path.isAbsolute(p))));
  ipcMain.handle('remove', (_e, name) => safeName(name) && engine.remove(name));
  ipcMain.handle('restore', (_e, id) => engine.restore(String(id)));
  ipcMain.handle('bin-delete', (_e, id) => engine.binDelete(id ? String(id) : null));
  ipcMain.handle('open', (_e, name) => safeName(name) && shell.openPath(path.join(engine.sharedDir, name)));
  ipcMain.handle('open-folder', () => shell.openPath(engine.sharedDir));
  ipcMain.handle('move-out', async (_e, name) => {
    if (!safeName(name)) return;
    const r = await dialog.showOpenDialog(win, { title: 'Move "' + name + '" out of Hardline to', buttonLabel: 'Move here', properties: ['openDirectory', 'createDirectory'], defaultPath: app.getPath('desktop') });
    if (r.canceled || !r.filePaths[0]) return;
    await engine.moveOut(name, r.filePaths[0]);
    win.webContents.send('toast', { text: name + ' moved out. It has left Hardline on both machines.' });
  });
  ipcMain.handle('set', (_e, k, v) => engine.setSetting(String(k), !!v));
  ipcMain.handle('set-local', (_e, k, v) => {
    if (k !== 'startAtLogin') return;
    local.startAtLogin = !!v;
    U.writeJson(localFile(), local);
    app.setLoginItemSettings({ openAtLogin: !!v, args: ['--hidden'] });
    push();
  });
  ipcMain.handle('set-mini', (_e, on) => setMini(!!on));
  ipcMain.handle('update-install', () => { if (updater && update.status === 'ready') updater.install(); else shell.openExternal(RELEASES); });
  ipcMain.handle('update-check', () => { if (updater) updater.check(); return !!updater; });
  setupUpdates();
  ipcMain.handle('open-on-peer', (_e, name) => safeName(name) && engine.openOnPeer({ kind: 'file', name }));
  ipcMain.handle('open-url-on-peer', (_e, url) => typeof url === 'string' && /^https?:\/\//i.test(url) && url.length < 4000 && engine.openOnPeer({ kind: 'url', url }));
  ipcMain.handle('watch-add', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose a folder to watch', buttonLabel: 'Watch this folder', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    return engine.addWatch(r.filePaths[0]);
  });
  ipcMain.handle('watch-remove', (_e, dir) => engine.removeWatch(String(dir)));
  ipcMain.handle('note-get', () => engine.note.text);
  ipcMain.handle('note-set', (_e, text) => engine.setNote(String(text)));
  ipcMain.handle('clip-use', (_e, id) => clipUse(String(id)));
  ipcMain.handle('clip-clear', () => clipClear());
  ipcMain.on('battery', (_e, b) => { if (b && typeof b.level === 'number') { battery = { level: Math.min(1, Math.max(0, b.level)), charging: !!b.charging }; sendStatus(); } });
  ipcMain.handle('test-speed', () => engine.testSpeed());
  ipcMain.handle('pair', (_e, yes) => (yes ? engine.pairAccept() : engine.pairReject()));
  ipcMain.handle('unpair', () => engine.unpair());
  ipcMain.handle('thumb', (_e, name) => (safeName(name) ? thumb(name) : null));

  // Dragging a file out of the window is a move: it leaves the shared space on both machines.
  ipcMain.on('drag-out', (e, name) => {
    if (!safeName(name)) return;
    const abs = path.join(engine.sharedDir, name);
    if (!fs.existsSync(abs)) return;
    e.sender.startDrag({ file: abs, icon: nativeImage.createFromPath(asset('drag.png')) });
    // startDrag hands back control once the drop has happened.
    setTimeout(async () => {
      if (!win || win.isDestroyed()) return;
      if (!fs.existsSync(abs)) { engine.wantScan(0); return; }         // the system moved it for us
      const p = screen.getCursorScreenPoint();
      const b = win.getBounds();
      const inside = p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height;
      if (inside) return;                                             // dropped back on the window, nothing to do
      await engine.remove(name);                                      // the system copied it, so take ours out
      const g = engine.state().bin.find((x) => x.name === name);
      win.webContents.send('toast', { text: name + ' moved out of Hardline', undo: g ? g.id : null });
    }, 300);
  });

  app.on('second-instance', showWindow);
  app.on('activate', showWindow);
});

app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => {});
