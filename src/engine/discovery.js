'use strict';
const { EventEmitter } = require('events');
const dgram = require('dgram');
const os = require('os');
const U = require('./util');

const noop = () => {};

// Finds the other machine without anyone typing an address. Shouts on every
// network port, on both the old style (IPv4) and new style (IPv6) addressing.
// IPv6 is ready about a second after a cable goes in, IPv4 can take up to a minute.
class Discovery extends EventEmitter {
  constructor({ port, info, interval }) {
    super();
    this.port = port; this.info = info; this.interval = interval || (() => 2000);
  }
  start() {
    this.s4 = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.s4.on('error', noop);
    this.s4.on('message', (m, r) => this._msg(m, r, this.s4));
    this.s4.bind(this.port, () => { try { this.s4.setBroadcast(true); } catch (e) {} });
    try {
      this.s6 = dgram.createSocket({ type: 'udp6', reuseAddr: true, ipv6Only: true });
      this.s6.on('error', noop);
      this.s6.on('message', (m, r) => this._msg(m, r, this.s6));
      this.s6.bind(this.port, '::');
    } catch (e) { this.s6 = null; }
    const tick = () => { this.announce(); this.timer = setTimeout(tick, this.interval()); };
    this.timer = setTimeout(tick, 200);
  }
  stop() {
    clearTimeout(this.timer);
    for (const s of [this.s4, this.s6]) { try { s && s.close(); } catch (e) {} }
  }
  _packet(reply) { return Buffer.from(JSON.stringify(Object.assign({ app: 'hardline', v: 1, r: reply ? 1 : 0 }, this.info()))); }
  announce() {
    const msg = this._packet(false);
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
      for (const a of list || []) {
        if (a.internal) continue;
        try {
          if (a.family === 'IPv4') this.s4.send(msg, this.port, U.broadcastOf(a.address, a.netmask), noop);
          else if (a.family === 'IPv6' && a.address.toLowerCase().startsWith('fe80') && this.s6) {
            const zone = process.platform === 'win32' ? a.scopeid : name;
            this.s6.send(msg, this.port, 'ff02::1%' + zone, noop);
          }
        } catch (e) {}
      }
    }
  }
  _msg(m, r, sock) {
    let o;
    try { o = JSON.parse(m.toString('utf8')); } catch (e) { return; }
    if (!o || o.app !== 'hardline' || !o.id || o.id === this.info().id) return;
    let host = r.address;
    if (r.family === 'IPv6' && host.toLowerCase().startsWith('fe80') && !host.includes('%')) return; // no way back without the port name
    // Answer directly. Firewalls let a direct answer through even when they block shouts.
    if (!o.r) { try { sock.send(this._packet(true), r.port, r.address, noop); } catch (e) {} }
    this.emit('peer', { id: o.id, name: o.name, host, port: o.port });
  }
}
module.exports = { Discovery };
