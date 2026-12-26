'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file, { highWaterMark: 1024 * 1024 });
    s.on('data', (d) => h.update(d));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}

// Write to a temp file then rename, so a crash never leaves a half written file.
function writeJson(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

const IGNORED = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', '.localized']);
function ignored(name) {
  const n = name.toLowerCase();
  return IGNORED.has(n) || n.startsWith('.hardline') || n.startsWith('~$') || n.startsWith('._') ||
    n.endsWith('.part') || n.endsWith('.crdownload') || n.endsWith('.download');
}

// Names Windows cannot store. Checked on every machine so both sides agree.
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
function winBad(rel) {
  return rel.split('/').some((p) => /[<>:"\\|?*\x00-\x1f]/.test(p) || /[. ]$/.test(p) || WIN_RESERVED.test(p));
}

async function exists(p) { try { await fsp.access(p); return true; } catch (e) { return false; } }

// Move that still works across drives.
async function move(from, to) {
  await fsp.mkdir(path.dirname(to), { recursive: true });
  try { await fsp.rename(from, to); } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    await fsp.cp(from, to, { recursive: true, force: true });
    await fsp.rm(from, { recursive: true, force: true });
  }
}

async function uniquePath(dir, name) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let candidate = name;
  for (let i = 2; await exists(path.join(dir, candidate)); i++) candidate = base + ' (' + i + ')' + ext;
  return candidate;
}

async function removeEmptyDirs(root, dir) {
  while (dir && dir !== root && dir.startsWith(root)) {
    try { await fsp.rmdir(dir); } catch (e) { return; }
    dir = path.dirname(dir);
  }
}

async function dirStats(p) {
  let size = 0, count = 0;
  const st = await fsp.stat(p);
  if (!st.isDirectory()) return { size: st.size, count: 1, isDir: false };
  const walk = async (d) => {
    for (const e of await fsp.readdir(d, { withFileTypes: true })) {
      const a = path.join(d, e.name);
      if (e.isDirectory()) await walk(a);
      else if (e.isFile()) { size += (await fsp.stat(a)).size; count++; }
    }
  };
  await walk(p);
  return { size, count, isDir: true };
}

// Which network ports are Wi-Fi and which are a cable.
let macPorts = null;
let macPortsAt = 0;
function refreshMacPorts() {
  if (process.platform !== 'darwin' || Date.now() - macPortsAt < 15000) return;
  macPortsAt = Date.now();
  execFile('/usr/sbin/networksetup', ['-listallhardwareports'], { timeout: 4000 }, (err, out) => {
    if (err || !out) return;
    const map = {};
    const re = /Hardware Port: (.+)\r?\nDevice: (\S+)/g;
    let m;
    while ((m = re.exec(out))) map[m[2]] = /wi-?fi|airport/i.test(m[1]) ? 'wifi' : 'cable';
    macPorts = map;
  });
}
function ifaceKind(name) {
  if (!name) return 'cable';
  if (process.platform === 'darwin') {
    refreshMacPorts();
    if (macPorts && macPorts[name]) return macPorts[name];
    return name === 'en0' ? 'wifi' : 'cable';
  }
  if (process.platform === 'win32') return /wi-?fi|wlan|wireless/i.test(name) ? 'wifi' : 'cable';
  return /^wl/.test(name) ? 'wifi' : 'cable';
}
function v4int(a) { return a.split('.').reduce((n, p) => ((n << 8) | (parseInt(p, 10) & 255)) >>> 0, 0); }
function cleanAddr(a) { return String(a || '').replace(/^::ffff:/, ''); }
// Name of the local network port that a remote or local address belongs to.
function ifaceFor(addr) {
  const a = cleanAddr(addr);
  const zone = a.includes('%') ? a.split('%')[1] : null;
  const bare = a.split('%')[0];
  const all = os.networkInterfaces();
  for (const [name, list] of Object.entries(all)) {
    for (const i of list || []) {
      if (i.address === bare) return name;
      if (zone && i.family === 'IPv6' && (name === zone || String(i.scopeid) === zone)) return name;
    }
  }
  if (bare.includes('.')) {
    for (const [name, list] of Object.entries(all)) {
      for (const i of list || []) {
        if (i.family !== 'IPv4' || i.internal) continue;
        const mask = v4int(i.netmask);
        if (((v4int(i.address) & mask) >>> 0) === ((v4int(bare) & mask) >>> 0)) return name;
      }
    }
  }
  return null;
}
function broadcastOf(address, netmask) {
  const a = v4int(address), m = v4int(netmask);
  const b = ((a & m) | (~m >>> 0)) >>> 0;
  return [b >>> 24, (b >>> 16) & 255, (b >>> 8) & 255, b & 255].join('.');
}

module.exports = { sha256File, readJson, writeJson, ignored, winBad, exists, move, uniquePath, removeEmptyDirs, dirStats, ifaceKind, ifaceFor, cleanAddr, broadcastOf, refreshMacPorts };
