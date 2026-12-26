'use strict';
const { EventEmitter } = require('events');
const crypto = require('crypto');

const MAX_FRAME = 80 * 1024 * 1024;
const T_JSON = 0, T_DATA = 1;

// One connection to the other machine. Frames are length prefixed. Once keys
// are set every frame is sealed with AES-256-GCM using a per direction counter.
class Link extends EventEmitter {
  constructor(sock, initiator) {
    super();
    this.sock = sock;
    this.initiator = initiator;
    this.buf = Buffer.alloc(0);
    this.txKey = null; this.rxKey = null;
    this.txCount = 0; this.rxCount = 0;
    this.closed = false;
    this.last = Date.now();
    sock.setNoDelay(true);
    sock.on('data', (d) => this._onData(d));
    sock.on('close', () => this._closed());
    sock.on('error', () => {});
    this.timer = setInterval(() => this._beat(), 2000);
  }
  _beat() {
    if (Date.now() - this.last > 9000) return this.close();
    if (this.txKey) this.sendJson({ t: 'ping' });
  }
  setKeys(tx, rx) { this.txKey = tx; this.rxKey = rx; }
  _nonce(n) { const b = Buffer.alloc(12); b.writeBigUInt64BE(BigInt(n), 4); return b; }
  _onData(d) {
    this.last = Date.now();
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (!this.closed) {
      if (this.buf.length < 4) break;
      const n = this.buf.readUInt32BE(0);
      if (n > MAX_FRAME || n < 1) return this.close();
      if (this.buf.length < 4 + n) break;
      const frame = this.buf.subarray(4, 4 + n);
      this.buf = this.buf.subarray(4 + n);
      try { this._frame(frame); } catch (e) { return this.close(); }
    }
  }
  _frame(frame) {
    let plain = frame;
    if (this.rxKey) {
      const d = crypto.createDecipheriv('aes-256-gcm', this.rxKey, this._nonce(this.rxCount++));
      d.setAuthTag(frame.subarray(frame.length - 16));
      plain = Buffer.concat([d.update(frame.subarray(0, frame.length - 16)), d.final()]);
    }
    const type = plain[0];
    const body = plain.subarray(1);
    if (type === T_JSON) {
      const o = JSON.parse(body.toString('utf8'));
      if (o.t === 'ping') return;
      this.emit(this.rxKey ? 'json' : 'plain', o);
    } else if (type === T_DATA && this.rxKey) {
      this.emit('data', body.readUInt32BE(0), body.subarray(4));
    } else throw new Error('bad frame');
  }
  _write(type, body, encrypt) {
    if (this.closed) return true;
    let payload = Buffer.concat([Buffer.from([type]), body]);
    if (encrypt) {
      const c = crypto.createCipheriv('aes-256-gcm', this.txKey, this._nonce(this.txCount++));
      payload = Buffer.concat([c.update(payload), c.final(), c.getAuthTag()]);
    }
    const head = Buffer.alloc(4);
    head.writeUInt32BE(payload.length, 0);
    this.sock.write(head);
    return this.sock.write(payload);
  }
  sendPlain(o) { this._write(T_JSON, Buffer.from(JSON.stringify(o)), false); }
  sendJson(o) { if (this.txKey) this._write(T_JSON, Buffer.from(JSON.stringify(o)), true); }
  // Resolves once the network has room for more, so big files never pile up in memory.
  sendData(id, chunk) {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(id, 0);
    if (this._write(T_DATA, Buffer.concat([head, chunk]), true)) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { this.sock.off('drain', done); this.off('close', done); resolve(); };
      this.sock.once('drain', done);
      this.once('close', done);
    });
  }
  pause() { this.sock.pause(); }
  resume() { this.sock.resume(); }
  close() {
    if (this.closed) return;
    this.sock.destroy();
    this._closed();
  }
  _closed() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.emit('close');
  }
}
module.exports = { Link };
