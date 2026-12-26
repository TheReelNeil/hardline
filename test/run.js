'use strict';
// Runs two copies of the engine against two separate folders on this machine and
// proves they behave like two computers joined by a cable.
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Engine } = require('../src/engine/engine');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hardline-test-'));
const codes = {};
const verbose = process.argv.includes('-v');
let passed = 0;

async function mk(name, extra) {
  const root = path.join(base, name);
  const e = new Engine(Object.assign({ dataDir: path.join(root, 'data'), sharedDir: path.join(root, 'shared'), name, discovery: false, pollMs: 300, watchMs: 300, winRules: false, log: (...a) => verbose && console.log('  [' + name + ']', ...a) }, extra));
  e.on('pair-request', (r) => { codes[name] = r.code; e.pairAccept(); });
  await e.start();
  return e;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, label, ms = 10000) {
  const t0 = Date.now();
  for (;;) {
    let v = false;
    try { v = await fn(); } catch (e) {}
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out waiting for: ' + label);
    await sleep(40);
  }
}
const ok = (cond, label) => { if (!cond) throw new Error('FAILED: ' + label); passed++; console.log('  ok  ' + label); };
const read = (e, rel) => fs.readFileSync(path.join(e.sharedDir, rel), 'utf8');
const has = (e, rel) => fs.existsSync(path.join(e.sharedDir, rel));
const write = (e, rel, text) => { const f = path.join(e.sharedDir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const settled = (a, b) => waitFor(() => a.link && b.link && !a.wants.size && !b.wants.size && !a.rx && !b.rx && !a.pending.size && !b.pending.size && !a.retry.size && !b.retry.size && a.state().allSynced && b.state().allSynced, 'both machines settled', 15000);
const listing = (e) => { const out = []; const walk = (d, r) => { for (const n of fs.readdirSync(d)) { const a = path.join(d, n); if (fs.statSync(a).isDirectory()) walk(a, r + n + '/'); else out.push(r + n + '=' + crypto.createHash('md5').update(fs.readFileSync(a)).digest('hex')); } }; walk(e.sharedDir, ''); return out.sort().join('\n'); };
const same = (a, b) => listing(a) === listing(b);
async function cut(a, b) { a.link.close(); await waitFor(() => !a.link && !b.link, 'link cut'); }
async function join(a, b) { b.connect('127.0.0.1', a.port); await waitFor(() => a.link && b.link, 'link joined'); await sleep(150); await settled(a, b); }

(async () => {
  let A = await mk('PC');
  let B = await mk('Mac');

  console.log('Pairing and first link');
  B.connect('127.0.0.1', A.port);
  await waitFor(() => A.link && B.link, 'first connection');
  ok(codes.PC && codes.PC === codes.Mac, 'both machines showed the same pairing code (' + codes.PC + ')');
  ok(A.device.peer.id === B.device.id && B.device.peer.id === A.device.id, 'each machine remembers the other');

  await waitFor(() => A.linkSpeed > 0 && A.linkSpeed === B.linkSpeed, 'link speed measured');
  ok(true, 'the link speed is measured after connecting and both machines show the same figure (' + (A.linkSpeed / 1048576).toFixed(0) + ' MB a second here)');

  console.log('Live changes');
  write(A, 'quote.txt', 'version one');
  await waitFor(() => has(B, 'quote.txt') && read(B, 'quote.txt') === 'version one', 'new file reaches the Mac');
  ok(true, 'a file dropped on the PC appears on the Mac');
  await settled(A, B);
  ok(A.state().files[0].state === 'both' && B.state().files[0].state === 'both', 'both sides report it as on both');
  write(B, 'quote.txt', 'version two from the Mac');
  await waitFor(() => read(A, 'quote.txt') === 'version two from the Mac', 'edit reaches the PC');
  ok(true, 'an edit on the Mac reaches the PC');
  write(A, 'Handover pack/drawings/plan a.txt', 'plan a');
  write(A, 'Handover pack/notes.txt', 'notes');
  write(A, 'empty.txt', '');
  await waitFor(() => has(B, 'Handover pack/drawings/plan a.txt') && has(B, 'Handover pack/notes.txt') && has(B, 'empty.txt'), 'folder reaches the Mac');
  await settled(A, B);
  ok(same(A, B), 'a folder with subfolders and an empty file copy across intact');
  ok(B.state().files.find((f) => f.name === 'Handover pack').count === 2, 'the folder shows as one item holding 2 files');

  console.log('Deleting and the bin');
  fs.unlinkSync(path.join(A.sharedDir, 'empty.txt'));
  await waitFor(() => !has(B, 'empty.txt'), 'delete reaches the Mac');
  ok(B.state().bin.some((g) => g.name === 'empty.txt'), 'deleting on the PC removes it on the Mac and keeps a copy in the Mac bin');
  await B.remove('quote.txt');
  await waitFor(() => !has(A, 'quote.txt'), 'bin action reaches the PC');
  ok(A.state().bin.some((g) => g.name === 'quote.txt') && B.state().bin.some((g) => g.name === 'quote.txt'), 'binning in the window leaves a copy in the bin on both machines');
  await A.restore(A.state().bin.find((g) => g.name === 'quote.txt').id);
  await waitFor(() => has(B, 'quote.txt') && read(B, 'quote.txt') === 'version two from the Mac', 'restore reaches the Mac');
  ok(true, 'restoring from the bin puts the file back on both');
  await B.remove('Handover pack');
  await waitFor(() => !has(A, 'Handover pack/notes.txt') && !has(A, 'Handover pack'), 'folder delete reaches the PC');
  const g = A.state().bin.find((x) => x.name === 'Handover pack');
  ok(g && g.count === 2, 'binning a folder bins the whole folder on the other machine as one item');
  await A.restore(g.id);
  await waitFor(() => has(B, 'Handover pack/drawings/plan a.txt'), 'folder restore reaches the Mac');
  await settled(A, B);
  ok(same(A, B), 'restoring the folder brings it all back on both');

  console.log('Catching up after the cable was out');
  await cut(A, B);
  write(A, 'added while apart.txt', 'made on the PC with no cable');
  fs.unlinkSync(path.join(B.sharedDir, 'quote.txt'));
  write(B, 'Handover pack/notes.txt', 'notes edited on the Mac with no cable');
  await sleep(1200);
  await join(A, B);
  ok(has(B, 'added while apart.txt') && !has(A, 'quote.txt') && read(A, 'Handover pack/notes.txt') === 'notes edited on the Mac with no cable', 'an add, a delete and an edit made while unplugged all catch up');
  ok(same(A, B), 'both folders match after catching up');

  console.log('The same file changed on both while unplugged');
  write(A, 'clash.txt', 'original');
  await settled(A, B);
  await cut(A, B);
  write(A, 'clash.txt', 'changed on the PC');
  write(B, 'clash.txt', 'changed on the Mac, longer');
  await sleep(1200);
  await join(A, B);
  const names = fs.readdirSync(A.sharedDir).filter((n) => n.startsWith('clash'));
  const texts = names.map((n) => read(A, n)).sort();
  ok(names.length === 2 && texts[0] === 'changed on the Mac, longer' && texts[1] === 'changed on the PC', 'both versions are kept (' + names.join(' and ') + ')');
  ok(same(A, B), 'both machines hold the same two copies');

  console.log('Deleted on one, changed on the other');
  write(A, 'tug.txt', 'start');
  await settled(A, B);
  await cut(A, B);
  fs.unlinkSync(path.join(A.sharedDir, 'tug.txt'));
  write(B, 'tug.txt', 'worked on after it was deleted elsewhere');
  await sleep(1200);
  await join(A, B);
  ok(has(A, 'tug.txt') && read(A, 'tug.txt') === 'worked on after it was deleted elsewhere' && same(A, B), 'the changed file wins over the delete, nothing is lost');

  console.log('Same file added on both sides');
  await cut(A, B);
  write(A, 'twin.txt', 'identical');
  write(B, 'twin.txt', 'identical');
  await sleep(1200);
  await join(A, B);
  ok(fs.readdirSync(A.sharedDir).filter((n) => n.startsWith('twin')).length === 1 && same(A, B), 'identical files added on both do not create a duplicate');

  console.log('Big file and resuming');
  const big = crypto.randomBytes(48 * 1024 * 1024);
  fs.writeFileSync(path.join(A.sharedDir, 'site video.bin'), big);
  await waitFor(() => B.rx && B.rx.got > 6 * 1024 * 1024, 'big copy under way', 20000);
  const partFile = B.rx.part;
  await cut(A, B);
  const partSize = fs.statSync(partFile).size;
  ok(partSize > 0 && partSize < big.length, 'pulling the cable mid copy leaves ' + (partSize / 1048576).toFixed(0) + ' MB safely parked');
  B.lastResume = null;
  B.connect('127.0.0.1', A.port);
  await waitFor(() => has(B, 'site video.bin'), 'big copy finished', 30000);
  await settled(A, B);
  // A fast machine can have the rest of the file already parked by the time it reconnects, which also counts.
  const resumedFrom = B.lastResume ? B.lastResume.from : 0;
  ok(resumedFrom >= partSize, 'the copy picked up where it left off instead of starting again (from ' + (resumedFrom / 1048576).toFixed(0) + ' MB)');
  ok(crypto.createHash('sha256').update(fs.readFileSync(path.join(B.sharedDir, 'site video.bin'))).digest('hex') === crypto.createHash('sha256').update(big).digest('hex'), 'the big file arrived byte for byte identical');
  const t0 = Date.now();
  fs.writeFileSync(path.join(B.sharedDir, 'speed.bin'), crypto.randomBytes(64 * 1024 * 1024));
  await waitFor(() => has(A, 'speed.bin'), 'speed test', 30000);
  await settled(A, B);
  console.log('      (64 MB took ' + ((Date.now() - t0) / 1000).toFixed(1) + 's end to end here, including checking it)');

  console.log('Feature switches');
  A.setSetting('bin', false);
  await waitFor(() => B.settings.bin === false, 'switch reaches the Mac');
  ok(true, 'turning a switch off on one machine turns it off on the other');
  const binBefore = B.state().bin.length;
  fs.unlinkSync(path.join(A.sharedDir, 'speed.bin'));
  await waitFor(() => !has(B, 'speed.bin'), 'delete with bin off');
  ok(B.state().bin.length === binBefore, 'with the bin switched off a delete is not kept');
  A.setSetting('bin', true);
  A.setSetting('keepBoth', false);
  await waitFor(() => B.settings.keepBoth === false && B.settings.bin === true, 'switches reach the Mac');
  write(A, 'latest.txt', 'first');
  await settled(A, B);
  await cut(A, B);
  write(A, 'latest.txt', 'older edit on the PC');
  await sleep(1100);
  write(B, 'latest.txt', 'newer edit on the Mac');
  await sleep(1200);
  await join(A, B);
  ok(read(A, 'latest.txt') === 'newer edit on the Mac' && same(A, B) && A.state().bin.some((x) => x.name === 'latest.txt'), 'with keep both off the newest edit wins and the other goes to the bin');
  A.setSetting('keepBoth', true);
  await waitFor(() => B.settings.keepBoth === true, 'switch back');

  console.log('Moving a file out');
  const outDir = path.join(base, 'desktop');
  fs.mkdirSync(outDir);
  await A.moveOut('twin.txt', outDir);
  await waitFor(() => !has(B, 'twin.txt'), 'move out reaches the Mac');
  ok(fs.existsSync(path.join(outDir, 'twin.txt')) && !has(A, 'twin.txt') && B.state().bin.some((x) => x.name === 'twin.txt'), 'moving a file out removes it from both, keeps it where it was dropped, with a bin copy on the other machine');

  console.log('Adding from elsewhere on the computer');
  const src = path.join(base, 'elsewhere');
  fs.mkdirSync(path.join(src, 'job photos'), { recursive: true });
  fs.writeFileSync(path.join(src, 'job photos', 'one.jpg'), 'jpg one');
  fs.writeFileSync(path.join(src, 'letter.txt'), 'letter');
  await B.addPaths([path.join(src, 'job photos'), path.join(src, 'letter.txt')]);
  await waitFor(() => has(A, 'job photos/one.jpg') && has(A, 'letter.txt'), 'added items reach the PC');
  ok(fs.existsSync(path.join(src, 'letter.txt')), 'adding copies the file in and leaves the original where it was');

  console.log('Windows naming rules');
  if (process.platform !== 'win32') {
  A.winRules = true;
  write(B, 'what: now?.txt', 'mac only name');
  await waitFor(() => A.activity.some((x) => x.text.includes('cannot be stored on Windows')), 'windows name warning');
  ok(!has(A, 'what: now?.txt') && has(B, 'what: now?.txt'), 'a name Windows cannot store stays on the Mac and is flagged, nothing breaks');
  A.winRules = false;
  fs.unlinkSync(path.join(B.sharedDir, 'what: now?.txt'));
  await sleep(1500);
  await settled(A, B);
  } else console.log('      (skipped here, this machine is Windows and cannot create the test name)');

  console.log('Shared notepad');
  A.setNote('Ring the supplier about the gate');
  await waitFor(() => B.note.text === 'Ring the supplier about the gate' && A.note.base === A.note.at, 'note reaches the Mac');
  ok(true, 'a note typed on the PC appears on the Mac');
  B.setNote('Ring the supplier about the gate\nDone, delivery Friday');
  await waitFor(() => A.note.text.endsWith('delivery Friday'), 'note edit reaches the PC');
  ok(true, 'an edit on the Mac comes back to the PC');
  await cut(A, B);
  A.setNote(A.note.text + '\nPC line');
  await sleep(20);
  B.setNote(B.note.text + '\nMac line');
  await join(A, B);
  await waitFor(() => A.note.text === B.note.text && A.note.at === B.note.at, 'notes agree');
  ok(A.note.text.includes('PC line') && A.note.text.includes('Mac line'), 'notes written on both while unplugged are both kept and the two machines agree');

  console.log('Open on the other machine, and status');
  let opened = null;
  B.on('open-request', (o) => { opened = o; });
  ok(A.openOnPeer({ kind: 'file', name: 'latest.txt' }) === true, 'the PC can ask the Mac to open a file');
  await waitFor(() => opened && opened.name === 'latest.txt', 'open request arrives');
  ok((await B.whenHere('latest.txt', 3000)) === path.join(B.sharedDir, 'latest.txt'), 'the Mac finds that file ready to open');
  A.setSetting('open', false);
  await waitFor(() => B.settings.open === false, 'open switch reaches the Mac');
  opened = null;
  ok(A.openOnPeer({ kind: 'url', url: 'https://example.com' }) === false && !opened, 'with the switch off nothing is sent to open');
  A.setSetting('open', true);
  A.sendStatus({ battery: 82, charging: true, onBattery: false, idle: 5, locked: false });
  await waitFor(() => B.state().peerStatus && B.state().peerStatus.battery === 82, 'status reaches the Mac');
  ok(B.state().peerStatus.charging === true, 'the other machine sees the battery level and charging state');

  console.log('Watched folders');
  const shots = path.join(base, 'Screenshots');
  fs.mkdirSync(shots);
  fs.writeFileSync(path.join(shots, 'old shot.png'), 'was here before');
  await sleep(50);
  ok((await A.addWatch(shots)) === null && A.state().watches.length === 1, 'a folder can be set to be watched');
  ok(typeof (await A.addWatch(A.sharedDir)) === 'string', 'the Hardline folder itself is refused');
  await sleep(50);
  fs.writeFileSync(path.join(shots, 'new shot.png'), 'taken after watching began');
  await waitFor(() => has(B, 'Screenshots/new shot.png'), 'watched file reaches the Mac', 15000);
  ok(!has(A, 'Screenshots/old shot.png') && !has(B, 'Screenshots/old shot.png'), 'a new file in the watched folder appears on both machines, and files already there are left alone');
  fs.writeFileSync(path.join(shots, 'new shot.png'), 'saved again with changes');
  await waitFor(() => has(B, 'Screenshots/new shot.png') && read(B, 'Screenshots/new shot.png') === 'saved again with changes', 'watched update reaches the Mac', 15000);
  ok(fs.existsSync(path.join(shots, 'new shot.png')), 'saving it again sends the new version, and the original stays where it was');
  fs.unlinkSync(path.join(B.sharedDir, 'Screenshots', 'new shot.png'));
  await sleep(2500);
  await settled(A, B);
  ok(!has(A, 'Screenshots/new shot.png') && fs.existsSync(path.join(shots, 'new shot.png')), 'deleting it in Hardline does not bring it back or touch the watched folder');
  A.removeWatch(shots);

  console.log('Restarting both programs');
  const before = listing(A);
  await A.stop(); await B.stop();
  codes.PC = codes.Mac = null;
  A = await mk('PC'); B = await mk('Mac');
  const actA = A.activity.length, actB = B.activity.length;
  await join(A, B);
  await sleep(800);
  ok(!codes.PC && !codes.Mac, 'after a restart they reconnect without asking to pair again');
  ok(listing(A) === before && same(A, B), 'nothing changed or moved after the restart');
  ok(A.activity.length === actA + 1 && B.activity.length === actB + 1, 'no phantom changes were sent, only the reconnect was logged');

  console.log('A stranger on the network');
  const C = await mk('Stranger');
  C.connect('127.0.0.1', A.port);
  await sleep(1200);
  ok(!C.link && !C.device.peer && A.link && A.device.peer.id === B.device.id, 'a third machine cannot join the pair');
  await C.stop();

  await A.stop(); await B.stop();
  fs.rmSync(base, { recursive: true, force: true });
  console.log('\nAll ' + passed + ' checks passed.');
  process.exit(0);
})().catch((e) => { console.error('\n' + (e.stack || e)); process.exit(1); });
