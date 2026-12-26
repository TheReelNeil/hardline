'use strict';
const { EventEmitter } = require('events');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { Link } = require('./link');
const { Discovery } = require('./discovery');
const U = require('./util');

const DEFAULTS = { clipboard: true, wifi: true, bin: true, keepBoth: true, resume: true, activity: true, thumbs: true, watch: true, open: true, clipHistory: true, notes: true, peerStatus: true };
const STABLE_MS = 400;        // a file must sit still this long before it is sent
const BIN_DAYS = 30;
const CHUNK = 256 * 1024;

function parseRev(r) { const i = r.indexOf(':'); return [parseInt(r.slice(0, i), 10), r.slice(i + 1)]; }
function revMax(a, b) {
  const [an, ad] = parseRev(a), [bn, bd] = parseRev(b);
  return an > bn || (an === bn && ad > bd) ? a : b;
}
const pub = (e) => ({ size: e.size, mt: e.mt, h: e.h, rev: e.rev, del: !!e.del, dt: e.dt || 0 });
const baseName = (rel) => rel.split('/').pop();

/*
 How two machines stay the same
 ------------------------------
 Every file in the shared folder has an index entry with a revision ("rev").
 "base" is the last revision both machines agreed on. So for any file:
   rev === base  -> unchanged here since the two machines last matched
   rev !== base  -> changed here and the other machine has not confirmed it yet
 Comparing our entry with the other machine's entry tells us who changed what,
 including while the cable was out, and that is what drives every decision.
*/
class Engine extends EventEmitter {
  constructor(o) {
    super();
    this.o = o;
    this.dataDir = o.dataDir;
    this.sharedDir = o.sharedDir;
    this.binDir = path.join(o.dataDir, 'bin');
    this.tmpDir = path.join(o.dataDir, 'tmp');
    this.q = Promise.resolve();
    this.index = new Map();
    this.pending = new Map();
    this.wants = new Map();
    this.retry = new Map();
    this.skipped = new Set();
    this.badOnce = new Set();
    this.pendingLinks = new Set();
    this.dialing = new Set();
    this.blockUntil = {};
    this.activity = [];
    this.bin = [];
    this.link = null; this.pairing = null; this.rx = null; this.tx = null;
    this.txQ = []; this.txBusy = false;
    this.nextId = 1; this.clock = 0; this.pairedAt = 0; this.lastProgress = 0;
    this.linkSpeed = 0; this.probing = false; this.probeWait = null; this.probeRx = null;
    this.peerStatus = null; this.myStatus = null; this.watchBusy = false;
    this.winRules = o.winRules === undefined ? process.platform === 'win32' : o.winRules;
    this.log = o.log || (() => {});
  }

  // Everything that touches the index runs one at a time through this queue.
  run(fn) {
    const p = this.q.then(fn).catch((e) => this.log('error', e && e.stack || e));
    this.q = p;
    return p;
  }
  abs(rel) { return path.join(this.sharedDir, ...rel.split('/')); }
  newRev() { return (++this.clock) + ':' + this.device.id; }
  get peerName() { return (this.device.peer && this.device.peer.name) || 'the other machine'; }

  // ---------- start and stop ----------
  async start() {
    for (const d of [this.dataDir, this.sharedDir, this.binDir, this.tmpDir]) fs.mkdirSync(d, { recursive: true });
    this._load();
    await this._listen();
    if (this.o.discovery !== false) {
      this.disc = new Discovery({
        port: this.o.discoveryPort || 47800,
        info: () => ({ id: this.device.id, name: this.device.name, port: this.port }),
        interval: () => (this.link ? 6000 : 2000),
      });
      this.disc.on('peer', (p) => this._peerSeen(p));
      this.disc.start();
    }
    try {
      this.watcher = fs.watch(this.sharedDir, { recursive: true }, () => this.wantScan(250));
      this.watcher.on('error', () => {});
    } catch (e) { this.log('watch unavailable', e.message); }
    this.poll = setInterval(() => this.wantScan(0), this.o.pollMs || 4000);
    this.keeper = setInterval(() => this.run(() => this._purge()), 6 * 3600 * 1000);
    this.watchTimer = setInterval(() => this._watchTick(), this.o.watchMs || 3000);
    this.run(() => this._purge());
    this.wantScan(0);
  }
  async stop() {
    this.stopped = true;
    clearInterval(this.poll); clearInterval(this.keeper); clearInterval(this.watchTimer); clearTimeout(this.scanTimer); clearTimeout(this.saveTimer);
    if (this.disc) this.disc.stop();
    if (this.watcher) this.watcher.close();
    for (const l of [...this.pendingLinks, this.link]) if (l) l.close();
    if (this.server) await new Promise((r) => this.server.close(r));
    await this.q;
    this._save();
  }
  _load() {
    const f = (n) => path.join(this.dataDir, n);
    this.device = U.readJson(f('device.json'), null);
    if (!this.device) {
      const kp = crypto.generateKeyPairSync('x25519');
      this.device = {
        id: crypto.randomBytes(6).toString('hex'),
        name: this.o.name || 'Computer',
        priv: kp.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
        pub: kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        peer: null,
      };
      U.writeJson(f('device.json'), this.device);
    }
    const s = U.readJson(f('settings.json'), {});
    this.settings = Object.assign({}, DEFAULTS, s.s || {});
    this.settingsAt = s.at || 0;
    const idx = U.readJson(f('index.json'), { entries: {}, clock: 0 });
    const cutoff = Date.now() - 60 * 86400000;
    for (const [p, e] of Object.entries(idx.entries || {})) {
      if (e.del && e.base === e.rev && e.dt < cutoff) continue;   // very old delete markers
      this.index.set(p, e);
    }
    this.clock = idx.clock || 0;
    this.activity = U.readJson(f('activity.json'), []);
    this.bin = U.readJson(path.join(this.binDir, 'index.json'), []);
    this.note = Object.assign({ text: '', at: 0, base: 0 }, U.readJson(f('note.json'), {}));
    this.watches = U.readJson(f('watches.json'), []);
  }
  _save() {
    try {
      U.writeJson(path.join(this.dataDir, 'index.json'), { clock: this.clock, entries: Object.fromEntries(this.index) });
      U.writeJson(path.join(this.dataDir, 'activity.json'), this.activity);
      U.writeJson(path.join(this.binDir, 'index.json'), this.bin);
    } catch (e) { this.log('save failed', e.message); }
  }
  _dirty() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this._save(); }, 400);
  }
  _saveDevice() { U.writeJson(path.join(this.dataDir, 'device.json'), this.device); }
  _act(text) {
    if (!this.settings.activity) return;
    this.activity.unshift({ t: Date.now(), text });
    if (this.activity.length > 200) this.activity.length = 200;
    this._dirty();
    this.emit('change');
  }
  _send(o) { if (this.link) this.link.sendJson(o); }

  // ---------- finding and connecting ----------
  _listen() {
    return new Promise((resolve) => {
      const srv = net.createServer((s) => this._onSocket(s, false));
      let fellBack = false;
      srv.on('error', (e) => {
        if (!fellBack) { fellBack = true; srv.listen(this.o.port || 0, '0.0.0.0'); } else { this.log('listen failed', e.message); resolve(); }
      });
      srv.on('listening', () => { this.port = srv.address().port; resolve(); });
      srv.listen({ port: this.o.port || 0, host: '::', ipv6Only: false });
      this.server = srv;
    });
  }
  _peerSeen(p) {
    if (this.stopped || this.pairing || this.pendingLinks.size) return;
    if (this.device.peer && this.device.peer.id !== p.id) return;       // already paired with a different machine
    if ((this.blockUntil[p.id] || 0) > Date.now()) return;
    const kind = U.ifaceKind(U.ifaceFor(p.host));
    if (kind === 'wifi' && !this.settings.wifi) return;
    if (this.link && !(this.link.kind === 'wifi' && kind === 'cable')) return;   // only swap to move from Wi-Fi up to the cable
    this.connect(p.host, p.port);
  }
  connect(host, port) {
    const key = host + ':' + port;
    if (this.dialing.has(key) || this.stopped) return;
    this.dialing.add(key);
    const sock = net.connect({ host, port });
    const t = setTimeout(() => sock.destroy(), 4000);
    const clear = () => { clearTimeout(t); this.dialing.delete(key); };
    sock.once('connect', () => { clear(); this._onSocket(sock, true); });
    sock.once('error', clear);
    sock.once('close', clear);
  }
  _onSocket(sock, initiator) {
    if (this.stopped) return sock.destroy();
    const link = new Link(sock, initiator);
    link.kind = U.ifaceKind(U.ifaceFor(sock.localAddress));
    if (link.kind === 'wifi' && !this.settings.wifi) return link.close();
    link.nonce = crypto.randomBytes(16);
    this.pendingLinks.add(link);
    link.on('close', () => this._linkClosed(link));
    link.on('plain', (o) => this._plain(link, o));
    link.on('json', (o) => this._json(link, o));
    link.on('data', (id, b) => this._data(link, id, b));
    link.sendPlain({ t: 'hello', v: 1, id: this.device.id, name: this.device.name, pub: this.device.pub, nonce: link.nonce.toString('base64'), peer: this.device.peer ? this.device.peer.id : null });
    setTimeout(() => { if (this.pendingLinks.has(link) && !(this.pairing && this.pairing.link === link)) link.close(); }, 8000);
  }
  _plain(link, o) {
    const me = this.device.id;
    if (o.t === 'bye') return link.close();
    if (o.t === 'pair-ok') {
      if (this.pairing && this.pairing.link === link) { this.pairing.remoteOk = true; this._pairCheck(); }
      return;
    }
    if (o.t !== 'hello' || link.hello || o.v !== 1 || typeof o.id !== 'string' || o.id === me) return link.close();
    link.hello = o;
    link.peerId = o.id;
    link.initiatorId = link.initiator ? me : o.id;
    const mine = this.device.peer;
    if (mine && mine.id !== o.id) { link.sendPlain({ t: 'bye' }); return link.close(); }
    if (mine && o.peer === me) return this._secure(link, Buffer.from(mine.key, 'base64'));
    if (o.peer && o.peer !== me) return link.close();                   // they are paired with a different machine
    if (mine && (this.link || Date.now() - this.pairedAt < 15000)) return link.close();   // a stale second connection
    // First meeting (or the other side was reinstalled): agree a key and ask the person once.
    let K, code;
    try {
      const shared = crypto.diffieHellman({
        privateKey: crypto.createPrivateKey({ key: Buffer.from(this.device.priv, 'base64'), format: 'der', type: 'pkcs8' }),
        publicKey: crypto.createPublicKey({ key: Buffer.from(o.pub, 'base64'), format: 'der', type: 'spki' }),
      });
      K = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.from([me, o.id].sort().join('|')), 'hardline pair v1', 32));
      code = String(Buffer.from(crypto.hkdfSync('sha256', K, Buffer.alloc(0), 'code', 4)).readUInt32BE(0) % 10000).padStart(4, '0');
    } catch (e) { return link.close(); }
    if (this.pairing) {
      if (this.pairing.id !== o.id || link.initiatorId >= this.pairing.link.initiatorId) return link.close();
      const old = this.pairing.link;
      this.pairing.link = link; this.pairing.remoteOk = false;
      old.close();
      if (this.pairing.localOk) link.sendPlain({ t: 'pair-ok' });
      return;
    }
    this.pairing = { link, id: o.id, name: o.name, K, code, localOk: false, remoteOk: false };
    this.emit('change');
    this.emit('pair-request', { name: o.name, code });
  }
  pairAccept() {
    const p = this.pairing;
    if (!p || p.localOk) return;
    p.localOk = true;
    p.link.sendPlain({ t: 'pair-ok' });
    this._pairCheck();
  }
  pairReject() {
    const p = this.pairing;
    if (!p) return;
    this.blockUntil[p.id] = Date.now() + 60000;
    this.pairing = null;
    p.link.sendPlain({ t: 'bye' });
    p.link.close();
    this.emit('change');
  }
  _pairCheck() {
    const p = this.pairing;
    if (!p || !p.localOk || !p.remoteOk) return;
    this.pairing = null;
    this.device.peer = { id: p.id, name: p.name, key: p.K.toString('base64') };
    this.pairedAt = Date.now();
    this._saveDevice();
    this._secure(p.link, p.K);
  }
  unpair() {
    this.device.peer = null;
    this._saveDevice();
    if (this.link) this.link.close();
    this.emit('change');
  }
  _secure(link, K) {
    const lo = this.device.id < link.peerId;
    const theirs = Buffer.from(link.hello.nonce, 'base64');
    const salt = lo ? Buffer.concat([link.nonce, theirs]) : Buffer.concat([theirs, link.nonce]);
    const okm = Buffer.from(crypto.hkdfSync('sha256', K, salt, 'hardline session v1', 64));
    const a = okm.subarray(0, 32), b = okm.subarray(32);
    link.setKeys(lo ? a : b, lo ? b : a);
    link.sendJson({ t: 'ready', name: this.device.name });
  }
  _adopt(link, o) {
    this.pendingLinks.delete(link);
    const cur = this.link;
    if (cur && !cur.closed) {
      const better = (cur.kind === 'wifi' && link.kind === 'cable') || (cur.kind === link.kind && link.initiatorId < cur.initiatorId);
      if (!better) return link.close();
      cur.quiet = true;
      cur.close();
    }
    this.link = link;
    if (this.device.peer && o.name && this.device.peer.name !== o.name) { this.device.peer.name = o.name; this._saveDevice(); }
    this._act('Connected to ' + this.peerName + (link.kind === 'wifi' ? ' over Wi-Fi' : ' by cable'));
    link.sendJson({ t: 'settings', s: this.settings, at: this.settingsAt });
    if (this.note.at) link.sendJson({ t: 'note', text: this.note.text, at: this.note.at });
    if (this.myStatus) link.sendJson({ t: 'status', s: this.myStatus });
    this.run(async () => {
      await this._scanOnce();
      if (this.link !== link) return;
      const entries = {};
      for (const [p, e] of this.index) entries[p] = pub(e);
      link.sendJson({ t: 'index', entries });
    });
    // One side measures the link shortly after connecting, if nothing is copying.
    setTimeout(() => { if (this.link === link && this.device.id < link.peerId) this.testSpeed(); }, 1500);
    this.emit('change');
  }

  // ---------- measuring the link ----------
  // Sends throwaway data for about a second and times how long the other machine takes to receive it all.
  async testSpeed() {
    const link = this.link;
    if (!link || this.probing || this.rx || this.tx || this.wants.size || this.txQ.length) return;
    this.probing = true;
    this.emit('change');
    const id = (0x80000000 | (this.nextId++ & 0x7fffffff)) >>> 0;
    const chunk = crypto.randomBytes(CHUNK);
    const t0 = Date.now();
    let sent = 0;
    link.sendJson({ t: 'probe', id });
    while (Date.now() - t0 < 1200 && sent < 96 * 1024 * 1024 && !link.closed && !this.rx && !this.tx) {
      await link.sendData(id, chunk);
      sent += chunk.length;
    }
    this.probeWait = { id, sent, t0 };
    link.sendJson({ t: 'probe-end', id });
    setTimeout(() => { if (this.probeWait && this.probeWait.id === id) { this.probeWait = null; this.probing = false; this.emit('change'); } }, 15000);
  }
  _setSpeed(bps, tell) {
    if (!(bps > 0) || !isFinite(bps)) return;
    this.linkSpeed = Math.round(bps);
    if (tell) this._send({ t: 'speed', bps: this.linkSpeed });
    this.emit('change');
  }
  _linkClosed(link) {
    this.pendingLinks.delete(link);
    if (this.pairing && this.pairing.link === link) { this.pairing = null; this.emit('pair-cancel'); }
    if (this.link === link) {
      this.link = null;
      if (this.rx && this.rx.ws) this.rx.ws.destroy();
      this.rx = null;
      this.wants.clear(); this.retry.clear(); this.txQ = [];
      this.probing = false; this.probeWait = null; this.probeRx = null; this.linkSpeed = 0; this.peerStatus = null;
      if (!link.quiet) this._act('Link lost. Changes will catch up when it is back.');
    }
    this.emit('change');
  }

  // ---------- messages from the other machine ----------
  _json(link, o) {
    if (!link.ready) {
      if (o.t === 'ready') { link.ready = true; this._adopt(link, o); }
      return;
    }
    if (link !== this.link) return;
    switch (o.t) {
      case 'settings':
        if (o.at > this.settingsAt) {
          this.settings = Object.assign({}, DEFAULTS, o.s);
          this.settingsAt = o.at;
          this._saveSettings();
          if (!this.settings.wifi && link.kind === 'wifi') link.close();
          this.emit('change');
        }
        break;
      case 'index':
        this.run(async () => {
          const remote = o.entries || {};
          for (const p of new Set([...Object.keys(remote), ...this.index.keys()])) {
            if (this.link !== link) return;
            await this._reconcile(p, remote[p]);
          }
          this.emit('change');
        });
        break;
      case 'upd':
        this.run(async () => { if (this.link === link) await this._reconcile(o.path, o.e); this.emit('change'); });
        break;
      case 'ack': {
        const L = this.index.get(o.path);
        if (L && L.rev === o.rev) { L.base = o.rev; this._dirty(); this.emit('change'); }
        break;
      }
      case 'get': this.txQ.push(o); this._pumpTx(); break;
      case 'end': if (this.rx && this.rx.id === o.id) this._rxEnd(); break;
      case 'nope':
        if (this.rx && this.rx.id === o.id) {
          const rx = this.rx;
          if (rx.ws) rx.ws.destroy();
          link.resume();
          if (this.wants.get(rx.path) === rx.R) this.wants.delete(rx.path);
          this.rx = null;
          this._pumpRx();
        }
        break;
      case 'clip': if (this.settings.clipboard) this.emit('clipboard', o); break;
      case 'note': this._noteIn(o); break;
      case 'note-ack': if (o.at === this.note.at && this.note.base !== this.note.at) { this.note.base = this.note.at; this._saveNote(); } break;
      case 'status': if (o.s && typeof o.s === 'object') { this.peerStatus = { battery: typeof o.s.battery === 'number' ? o.s.battery : null, charging: !!o.s.charging, onBattery: !!o.s.onBattery, idle: Number(o.s.idle) || 0, locked: !!o.s.locked, version: typeof o.s.version === 'string' ? o.s.version.slice(0, 20) : null, at: Date.now() }; this.emit('change'); } break;
      case 'open': if (this.settings.open && (o.kind === 'file' || o.kind === 'url')) this.emit('open-request', o); break;
      case 'probe': this.probeRx = o.id; break;
      case 'probe-end': if (this.probeRx === o.id) this.probeRx = null; link.sendJson({ t: 'probe-ack', id: o.id }); break;
      case 'probe-ack': {
        const w = this.probeWait;
        if (!w || w.id !== o.id) break;
        this.probeWait = null; this.probing = false;
        const secs = (Date.now() - w.t0) / 1000;
        if (w.sent > 0 && secs > 0) this._setSpeed(w.sent / secs, true); else this.emit('change');
        break;
      }
      case 'speed': if (o.bps > 0) this._setSpeed(o.bps, false); break;
    }
  }
  _saveSettings() { U.writeJson(path.join(this.dataDir, 'settings.json'), { s: this.settings, at: this.settingsAt }); }
  setSetting(k, v) {
    if (!(k in DEFAULTS)) return;
    this.settings[k] = !!v;
    this.settingsAt = Math.max(Date.now(), this.settingsAt + 1);   // two quick changes must never share a timestamp
    this._saveSettings();
    this._send({ t: 'settings', s: this.settings, at: this.settingsAt });
    if (k === 'wifi' && !v && this.link && this.link.kind === 'wifi') this.link.close();
    if (k === 'peerStatus' && v && this.myStatus) this._send({ t: 'status', s: this.myStatus });
    this.emit('change');
  }
  // ---------- shared notepad ----------
  // One page of text. "base" is the version both machines last agreed on, the same idea as for files.
  _saveNote() { U.writeJson(path.join(this.dataDir, 'note.json'), this.note); }
  setNote(text) {
    text = String(text).slice(0, 200000);
    if (text === this.note.text) return;
    this.note.text = text;
    this.note.at = Math.max(Date.now(), this.note.at + 1);
    this._saveNote();
    this._send({ t: 'note', text, at: this.note.at });
  }
  _noteIn(o) {
    const L = this.note;
    if (typeof o.text !== 'string' || !(o.at > 0) || !this.device.peer) return;
    const localChanged = L.at !== L.base;
    const remoteChanged = o.at !== L.base;
    if (!remoteChanged) return;                                   // the other machine has nothing newer, it takes ours
    if (o.at === L.at && o.text === L.text) { L.base = L.at; this._saveNote(); return; }
    if (!localChanged || o.text === L.text) {
      L.text = o.text; L.at = Math.max(L.at, o.at); L.base = L.at;
      if (L.at === o.at) this._send({ t: 'note-ack', at: o.at });
    } else {
      // Written on both while apart: keep both pieces, newest first. Both machines work this out identically.
      const mineNewer = L.at > o.at || (L.at === o.at && this.device.id > this.device.peer.id);
      const newer = mineNewer ? L.text : o.text, older = mineNewer ? o.text : L.text;
      const olderName = mineNewer ? this.peerName : this.device.name;
      L.text = (newer + '\n\n(Also written on ' + olderName + ')\n' + older).slice(0, 200000);
      L.at = Math.max(L.at, o.at) + 1; L.base = L.at;
    }
    this._saveNote();
    this.emit('note');
    this.emit('change');
  }

  // ---------- open on the other machine, and status ----------
  openOnPeer(o) {
    if (!this.link || !this.settings.open) return false;
    this._send(Object.assign({ t: 'open' }, o));
    this._act((o.kind === 'url' ? 'A link' : o.name) + ' sent to open on ' + this.peerName);
    return true;
  }
  // Resolves with the full path once a shared item has fully arrived here, or null if it does not in time.
  async whenHere(name, ms) {
    const t0 = Date.now();
    for (;;) {
      const f = this.list().find((x) => x.name === name);
      const abs = path.join(this.sharedDir, name);
      if (f && f.state === 'both' && await U.exists(abs)) return abs;
      if (Date.now() - t0 > ms) return null;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  sendStatus(s) { this.myStatus = s; if (this.settings.peerStatus) this._send({ t: 'status', s }); }

  // ---------- watched folders ----------
  // New files saved into a watched folder are copied into the shared space, in a folder of the same name.
  _saveWatches() { U.writeJson(path.join(this.dataDir, 'watches.json'), this.watches.map((w) => ({ dir: w.dir, name: w.name, since: w.since, seen: w.seen }))); }
  async addWatch(dir) {
    dir = path.resolve(dir);
    const inside = (a, b) => a === b || a.startsWith(b + path.sep);
    if (inside(dir, this.sharedDir) || inside(this.sharedDir, dir) || inside(dir, this.dataDir)) return 'That folder cannot be watched because it holds, or is inside, the Hardline folder.';
    if (this.watches.some((w) => w.dir === dir)) return null;
    let name = path.basename(dir) || 'Watched';
    const taken = new Set(this.watches.map((w) => w.name.toLowerCase()));
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = path.basename(dir) + ' (' + i + ')';
    this.watches.push({ dir, name, since: Date.now(), seen: {} });
    this._saveWatches();
    this.emit('change');
    return null;
  }
  removeWatch(dir) {
    this.watches = this.watches.filter((w) => w.dir !== dir);
    this._saveWatches();
    this.emit('change');
  }
  async _watchTick() {
    if (this.watchBusy || this.stopped || !this.settings.watch || !this.watches.length) return;
    this.watchBusy = true;
    let copied = 0, dirty = false;
    try {
      for (const w of this.watches) {
        let names;
        try { names = await fsp.readdir(w.dir, { withFileTypes: true }); } catch (e) { continue; }
        w.pend = w.pend || {};
        for (const d of names) {
          if (!d.isFile() || d.name.startsWith('.') || U.ignored(d.name)) continue;
          let st;
          try { st = await fsp.stat(path.join(w.dir, d.name)); } catch (e) { continue; }
          if (st.mtimeMs < w.since && st.birthtimeMs < w.since) continue;      // was already there before watching began
          const sig = st.size + ':' + st.mtimeMs;
          if (w.seen[d.name] === sig) continue;
          if (w.pend[d.name] !== sig) { w.pend[d.name] = sig; continue; }      // wait one more look, in case it is still being saved
          try {
            const destDir = path.join(this.sharedDir, w.name);
            await fsp.mkdir(destDir, { recursive: true });
            const tmp = path.join(destDir, '.hardline-in-' + crypto.randomBytes(4).toString('hex'));
            await fsp.copyFile(path.join(w.dir, d.name), tmp);
            await fsp.rename(tmp, path.join(destDir, d.name.normalize('NFC')));
            w.seen[d.name] = sig; delete w.pend[d.name];
            copied++; dirty = true;
          } catch (e) { this.log('watch copy', e.message); }
        }
        const keys = Object.keys(w.seen);
        if (keys.length > 3000) for (const k of keys.slice(0, 1000)) delete w.seen[k];
      }
    } finally { this.watchBusy = false; }
    if (dirty) this._saveWatches();
    if (copied) this.wantScan(0);
  }

  sendClipboard(o) { if (this.settings.clipboard) this._send(Object.assign({ t: 'clip' }, o)); }

  // ---------- deciding what to do with one file ----------
  async _diskDiffers(p, L) {
    let st = null;
    try { st = await fsp.stat(this.abs(p)); } catch (e) {}
    if (!L || L.del) return !!st && st.isFile();
    if (!st) return true;
    return st.size !== L.lsize || st.mtimeMs !== L.lmt;
  }
  async _reconcile(p, R) {
    if (!R || typeof R.rev !== 'string' || typeof p !== 'string' || p.includes('..') || path.isAbsolute(p) || p.startsWith('/')) return;
    this.clock = Math.max(this.clock, parseRev(R.rev)[0] || 0);
    const L = this.index.get(p);
    if (L && L.rev === R.rev) {
      if (L.base !== L.rev) { L.base = L.rev; this._dirty(); }
      return;
    }
    // A local change we have not noticed yet is picked up first, so nothing is overwritten blind.
    if (await this._diskDiffers(p, L)) { this.retry.set(p, R); this.wantScan(300); return; }
    const localChanged = !!L && L.rev !== L.base;
    const remoteChanged = !L || R.rev !== L.base;
    if (!localChanged) { if (remoteChanged) await this._applyRemote(p, R, L); return; }
    if (!remoteChanged) return;                                  // only we changed it, the other machine takes ours
    // Both machines changed it since they last matched.
    if ((L.del && R.del) || (!L.del && !R.del && L.h === R.h)) { L.rev = revMax(L.rev, R.rev); L.base = L.rev; this._dirty(); return; }
    if (L.del && !R.del) return this._applyRemote(p, R, L);      // a changed file beats a delete
    if (!L.del && R.del) return;                                 // ours survives, the other machine fetches it
    if (this.settings.keepBoth) {
      if (this.device.id < this.device.peer.id) return;          // our copy keeps the name
      const dir = path.dirname(this.abs(p));
      const ext = path.extname(p);
      const newName = await U.uniquePath(dir, path.basename(p, ext) + ' (from ' + this.device.name + ')' + ext);
      await fsp.rename(this.abs(p), path.join(dir, newName));
      const st = await fsp.stat(path.join(dir, newName));
      const slash = p.lastIndexOf('/');
      const newRel = (slash < 0 ? '' : p.slice(0, slash + 1)) + newName;
      const e = { size: L.size, mt: L.mt, h: L.h, rev: this.newRev(), base: null, del: false, lsize: st.size, lmt: st.mtimeMs };
      this.index.set(newRel, e);
      this.index.delete(p);
      this._dirty();
      this._act(baseName(p) + ' was changed on both machines. Kept both copies.');
      this._send({ t: 'upd', path: newRel, e: pub(e) });
      return this._applyRemote(p, R, undefined);
    }
    const remoteNewer = R.mt > L.mt || (R.mt === L.mt && this.device.peer.id < this.device.id);
    if (remoteNewer) {
      await this._binLocal(p, 'clash');
      this.index.delete(p);
      return this._applyRemote(p, R, undefined);
    }
  }
  async _applyRemote(p, R, L) {
    if (R.del) {
      if (L && !L.del) { await this._binLocal(p, 'peer'); this._act(baseName(p) + ' deleted on ' + this.peerName); }
      this.index.set(p, { size: 0, mt: R.mt, h: null, rev: R.rev, base: R.rev, del: true, dt: R.dt || Date.now() });
      this._dirty();
      this._send({ t: 'ack', path: p, rev: R.rev });
      return;
    }
    if (this.winRules && U.winBad(p)) {
      if (!this.skipped.has(p)) { this.skipped.add(p); this._act(baseName(p) + ' cannot be stored on Windows because of its name. Rename it on the Mac.'); }
      return;
    }
    this.wants.set(p, R);
    this._pumpRx();
  }

  // ---------- receiving a file ----------
  _pumpRx() {
    if (this.rx || !this.link) return;
    const next = this.wants.entries().next();
    if (next.done) return;
    const [p, R] = next.value;
    const rx = this.rx = { id: this.nextId++, path: p, R, got: 0, part: path.join(this.tmpDir, R.h + '.part'), t0: Date.now() };
    const link = this.link;
    (async () => {
      let offset = 0;
      try { const st = await fsp.stat(rx.part); if (this.settings.resume && st.size <= R.size) offset = st.size; } catch (e) {}
      if (this.rx !== rx) return;
      rx.got = rx.from = offset;
      if (offset) this.lastResume = { path: p, from: offset };
      if (R.size === 0) await fsp.writeFile(rx.part, '');
      if (offset === R.size) return this._rxEnd();               // the whole file was already here from an earlier try
      rx.ws = fs.createWriteStream(rx.part, { flags: offset ? 'a' : 'w' });
      rx.ws.on('error', () => { link.resume(); if (this.rx === rx) { this.rx = null; this.wants.delete(p); this.retry.set(p, R); this.wantScan(1500); } });
      link.sendJson({ t: 'get', id: rx.id, path: p, rev: R.rev, offset });
      this.emit('change');
    })().catch((e) => this.log('rx start', e.message));
  }
  _data(link, id, buf) {
    if (this.probeRx !== null && id === this.probeRx) return;      // speed test data, thrown away
    const rx = this.rx;
    if (link !== this.link || !rx || rx.id !== id || !rx.ws || rx.ending) return;
    rx.got += buf.length;
    if (!rx.ws.write(buf)) { link.pause(); rx.ws.once('drain', () => link.resume()); }
    this._progress();
  }
  _progress(force) {
    const now = Date.now();
    if (!force && now - this.lastProgress < 150) return;
    this.lastProgress = now;
    this.emit('progress');
  }
  _rxEnd() {
    const rx = this.rx;
    if (!rx || rx.ending) return;
    rx.ending = true;
    rx.tEnd = Date.now();
    if (this.link) this.link.resume();                           // reading may have been held back while the disk caught up
    const fin = () => this.run(() => this._finalize(rx));
    if (rx.ws) rx.ws.end(fin); else fin();
  }
  async _finalize(rx) {
    if (this.rx !== rx) return;
    const p = rx.path, R = rx.R;
    try {
      const h = await U.sha256File(rx.part);
      if (h !== R.h) {
        await fsp.rm(rx.part, { force: true });
        if (this.badOnce.has(R.h)) { this.wants.delete(p); this._act(baseName(p) + ' could not be copied. It will be tried again.'); this.badOnce.delete(R.h); } else this.badOnce.add(R.h);
      } else if (this.wants.get(p) !== R) {
        // changed again while it was copying, the newer version is already queued
      } else if (await this._diskDiffers(p, this.index.get(p))) {
        this.wants.delete(p); this.retry.set(p, R); this.wantScan(300);
      } else {
        const L = this.index.get(p);
        const dest = this.abs(p);
        await U.move(rx.part, dest);
        await fsp.utimes(dest, new Date(), new Date(R.mt));
        const st = await fsp.stat(dest);
        this.index.set(p, { size: R.size, mt: R.mt, h: R.h, rev: R.rev, base: R.rev, del: false, lsize: st.size, lmt: st.mtimeMs });
        this.pending.delete(p);
        this.wants.delete(p);
        this._dirty();
        this._send({ t: 'ack', path: p, rev: R.rev });
        this._act(baseName(p) + (L && !L.del ? ' changed on ' : ' added on ') + this.peerName);
        // A real copy is the best measure of the link, so a decent sized one updates the figure.
        const bytes = R.size - (rx.from || 0), secs = ((rx.tEnd || Date.now()) - rx.t0) / 1000;
        if (bytes >= 8 * 1024 * 1024 && secs > 0.2) this._setSpeed(bytes / secs, true);
      }
    } catch (e) {
      this.log('finalize', e.message);                            // usually the file is open in another program
      this.wants.delete(p); this.retry.set(p, R); this.wantScan(1500);
    }
    this.rx = null;
    this.emit('change');
    this._pumpRx();
  }

  // ---------- sending a file ----------
  async _pumpTx() {
    if (this.txBusy) return;
    this.txBusy = true;
    try { while (this.txQ.length && this.link) await this._serve(this.txQ.shift(), this.link); } finally { this.txBusy = false; }
  }
  async _serve(o, link) {
    const L = this.index.get(o.path);
    let st = null;
    const abs = L ? this.abs(o.path) : null;
    if (L) { try { st = await fsp.stat(abs); } catch (e) {} }
    if (!L || L.del || L.rev !== o.rev || !st || st.size !== L.lsize || st.mtimeMs !== L.lmt || !(o.offset >= 0) || o.offset > st.size) {
      link.sendJson({ t: 'nope', id: o.id });
      if (L && !L.del) this.wantScan(0);
      return;
    }
    this.tx = { path: o.path, size: st.size, sent: o.offset, from: o.offset, t0: Date.now() };
    try {
      if (o.offset < st.size) {
        for await (const chunk of fs.createReadStream(abs, { start: o.offset, highWaterMark: CHUNK })) {
          if (link.closed) return;
          await link.sendData(o.id, chunk);
          this.tx.sent += chunk.length;
          this._progress();
        }
      }
      link.sendJson({ t: 'end', id: o.id });
    } catch (e) {
      link.sendJson({ t: 'nope', id: o.id });
    } finally {
      this.tx = null;
      this._progress(true);
    }
  }

  // ---------- noticing local changes ----------
  wantScan(ms) {
    if (this.scanTimer || this.stopped) return;
    this.scanTimer = setTimeout(() => { this.scanTimer = null; this.run(() => this._scanOnce()); }, ms);
  }
  async _walk(dir, rel, out, state) {
    let names;
    try { names = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { state.failed = true; return; }
    for (const d of names) {
      if (U.ignored(d.name)) continue;
      const r = (rel ? rel + '/' : '') + d.name.normalize('NFC');
      const a = path.join(dir, d.name);
      if (d.isDirectory()) await this._walk(a, r, out, state);
      else if (d.isFile()) { try { out.push([r, a, await fsp.stat(a)]); } catch (e) { state.failed = true; } }
    }
  }
  async _scanOnce() {
    if (this.stopped) return;
    const found = [];
    const state = { failed: false };
    await this._walk(this.sharedDir, '', found, state);
    const seen = new Set();
    const changed = [];
    for (const [rel, abs, st] of found) {
      seen.add(rel);
      const L = this.index.get(rel);
      if (L && !L.del && L.lsize === st.size && L.lmt === st.mtimeMs) { this.pending.delete(rel); continue; }
      if (this.rx && this.rx.path === rel && this.rx.ending) continue;         // being put in place right now
      const pend = this.pending.get(rel);
      if (!pend || pend.size !== st.size || pend.mt !== st.mtimeMs) { this.pending.set(rel, { size: st.size, mt: st.mtimeMs, t: Date.now() }); continue; }
      if (Date.now() - pend.t < STABLE_MS) continue;                           // still being written
      let h, st2;
      try { h = await U.sha256File(abs); st2 = await fsp.stat(abs); } catch (e) { continue; }   // open elsewhere, try next pass
      if (st2.size !== st.size || st2.mtimeMs !== st.mtimeMs) { this.pending.delete(rel); continue; }
      this.pending.delete(rel);
      if (L && !L.del && L.h === h) { L.lsize = st.size; L.lmt = st.mtimeMs; this._dirty(); continue; }   // touched, same content
      const e = { size: st.size, mt: Math.round(st.mtimeMs), h, rev: this.newRev(), base: L ? L.base : null, del: false, lsize: st.size, lmt: st.mtimeMs };
      this.index.set(rel, e);
      changed.push([rel, e, L && !L.del ? 'changed' : 'added']);
    }
    // Only believe a file is gone if the whole folder was read cleanly and it really is not there.
    if (!state.failed) {
      for (const [rel, L] of this.index) {
        if (L.del || seen.has(rel)) continue;
        if (await U.exists(this.abs(rel))) continue;
        Object.assign(L, { del: true, dt: Date.now(), rev: this.newRev(), h: null, size: 0 });
        changed.push([rel, L, 'deleted']);
      }
    }
    for (const rel of [...this.pending.keys()]) if (!seen.has(rel)) this.pending.delete(rel);
    if (changed.length) {
      for (const [rel, e, what] of changed) {
        this._act(baseName(rel) + ' ' + what + ' on ' + this.device.name);
        this._send({ t: 'upd', path: rel, e: pub(e) });
      }
      this._dirty();
      this.emit('change');
    }
    if (this.retry.size) {
      const again = [...this.retry];
      this.retry.clear();
      for (const [p, R] of again) if (this.link) await this._reconcile(p, R);
    }
    if (this.pending.size) this.wantScan(300);
  }

  // ---------- the bin ----------
  async _binLocal(p, by) {
    const abs = this.abs(p);
    if (!(await U.exists(abs))) return;
    if (!this.settings.bin) await fsp.rm(abs, { force: true });
    else {
      const top = p.split('/')[0];
      let g = this.bin.find((x) => x.name === top && x.by === by && Date.now() - x.when < 10000);
      if (!g) { g = { id: Date.now().toString(36) + crypto.randomBytes(3).toString('hex'), name: top, when: Date.now(), by, size: 0, count: 0, dir: p.includes('/') }; this.bin.unshift(g); }
      const st = await fsp.stat(abs);
      await U.move(abs, path.join(this.binDir, g.id, ...p.split('/')));
      g.size += st.size; g.count++;
      this._dirty();
    }
    await U.removeEmptyDirs(this.sharedDir, path.dirname(abs));
  }
  // Delete from the window: the file goes to the bin here, and the other machine bins its copy too.
  remove(name) {
    return this.run(async () => {
      const abs = path.join(this.sharedDir, name);
      if (name.includes('/') || name.includes('\\') || !(await U.exists(abs))) return;
      if (this.settings.bin) {
        const st = await U.dirStats(abs);
        const g = { id: Date.now().toString(36) + crypto.randomBytes(3).toString('hex'), name, when: Date.now(), by: 'local', size: st.size, count: st.count, dir: st.isDir };
        await U.move(abs, path.join(this.binDir, g.id, name));
        this.bin.unshift(g);
      } else await fsp.rm(abs, { recursive: true, force: true });
      await this._scanOnce();
      this._dirty();
      this.emit('change');
    });
  }
  restore(id) {
    return this.run(async () => {
      const g = this.bin.find((x) => x.id === id);
      if (!g) return;
      const dir = path.join(this.binDir, id);
      for (const name of await fsp.readdir(dir).catch(() => [])) {
        await U.move(path.join(dir, name), path.join(this.sharedDir, await U.uniquePath(this.sharedDir, name)));
      }
      await fsp.rm(dir, { recursive: true, force: true });
      this.bin = this.bin.filter((x) => x.id !== id);
      this._dirty();
      this.wantScan(0);
      this.emit('change');
    });
  }
  binDelete(id) {
    return this.run(async () => {
      const ids = id ? [id] : this.bin.map((x) => x.id);
      for (const i of ids) await fsp.rm(path.join(this.binDir, i), { recursive: true, force: true });
      this.bin = this.bin.filter((x) => !ids.includes(x.id));
      this._dirty();
      this.emit('change');
    });
  }
  async _purge() {
    const cutoff = Date.now() - BIN_DAYS * 86400000;
    for (const g of this.bin.filter((x) => x.when < cutoff)) await fsp.rm(path.join(this.binDir, g.id), { recursive: true, force: true });
    this.bin = this.bin.filter((x) => x.when >= cutoff);
    const old = Date.now() - 14 * 86400000;
    for (const n of await fsp.readdir(this.tmpDir).catch(() => [])) {
      const f = path.join(this.tmpDir, n);
      try { if ((await fsp.stat(f)).mtimeMs < old) await fsp.rm(f, { force: true }); } catch (e) {}
    }
    this._dirty();
  }

  // ---------- things the window asks for ----------
  // Copy dropped files or folders into the shared space. They are picked up and sent by the scan.
  async addPaths(paths) {
    for (const src of paths) {
      try {
        const real = path.resolve(src);
        if (real === this.sharedDir || real.startsWith(this.sharedDir + path.sep)) continue;
        const name = await U.uniquePath(this.sharedDir, path.basename(real));
        await fsp.cp(real, path.join(this.sharedDir, name), { recursive: true, preserveTimestamps: true });
      } catch (e) { this._act(path.basename(src) + ' could not be added: ' + e.message); }
    }
    this.wantScan(0);
  }
  // Move a file out to an ordinary folder. It leaves the shared space on both machines.
  async moveOut(name, destDir) {
    const abs = path.join(this.sharedDir, name);
    if (name.includes('/') || name.includes('\\') || !(await U.exists(abs))) return null;
    const dest = path.join(destDir, await U.uniquePath(destDir, name));
    await U.move(abs, dest);
    this.wantScan(0);
    return dest;
  }
  list() {
    const tops = new Map();
    const get = (top, dir) => {
      let t = tops.get(top);
      if (!t) { t = { name: top, dir, size: 0, count: 0, mt: 0, state: 'both', by: 'me', pct: null }; tops.set(top, t); }
      t.dir = t.dir || dir;
      return t;
    };
    for (const [p, e] of this.index) {
      if (e.del) continue;
      const t = get(p.split('/')[0], p.includes('/'));
      t.size += e.size; t.count++; t.mt = Math.max(t.mt, e.mt);
      t.by = parseRev(e.rev)[1] === this.device.id ? 'me' : 'peer';
      if (e.base !== e.rev) t.state = 'waiting';
    }
    for (const [p, R] of this.wants) {
      const top = p.split('/')[0];
      const had = tops.has(top);
      const t = get(top, p.includes('/'));
      if (!had) { t.by = 'peer'; t.mt = R.mt; }
      if (!this.index.has(p) || this.index.get(p).del) { t.size += R.size; t.count++; }
      t.state = 'waiting';
    }
    for (const x of [this.rx && { p: this.rx.path, done: this.rx.got, size: this.rx.R.size }, this.tx && { p: this.tx.path, done: this.tx.sent, size: this.tx.size }]) {
      if (!x) continue;
      const t = tops.get(x.p.split('/')[0]);
      if (t) { t.state = 'copying'; t.pct = t.dir ? null : (x.size ? Math.floor((x.done / x.size) * 100) : 100); }
    }
    return [...tops.values()].sort((a, b) => b.mt - a.mt);
  }
  speed() {
    const x = this.rx && this.rx.ws ? { done: this.rx.got - (this.rx.from || 0), t0: this.rx.t0 } : this.tx ? { done: this.tx.sent - this.tx.from, t0: this.tx.t0 } : null;
    if (!x) return 0;
    const secs = (Date.now() - x.t0) / 1000;
    return secs > 0.2 ? x.done / secs : 0;
  }
  state() {
    const files = this.list();
    return {
      status: this.pairing ? 'pairing' : this.link ? 'connected' : 'searching',
      me: this.device.name,
      peer: this.device.peer ? this.device.peer.name : null,
      kind: this.link ? this.link.kind : null,
      pairing: this.pairing ? { name: this.pairing.name, code: this.pairing.code, accepted: this.pairing.localOk } : null,
      settings: this.settings,
      files,
      total: files.reduce((n, f) => n + f.size, 0),
      allSynced: files.every((f) => f.state === 'both'),
      speed: this.speed(),
      linkSpeed: this.linkSpeed,
      testing: this.probing,
      bin: this.bin.map((g) => ({ id: g.id, name: g.name, when: g.when, by: g.by, size: g.size, count: g.count, dir: g.dir, daysLeft: Math.max(0, BIN_DAYS - Math.floor((Date.now() - g.when) / 86400000)) })),
      activity: this.activity.slice(0, 80),
      sharedDir: this.sharedDir,
      noteAt: this.note.at,
      peerStatus: this.settings.peerStatus ? this.peerStatus : null,
      watches: this.watches.map((w) => ({ dir: w.dir, name: w.name })),
    };
  }
}

module.exports = { Engine, DEFAULTS };
