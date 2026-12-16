/* Meridian City multiplayer server. Zero dependencies: plain Node.js (v18+).
   Server-authoritative for rooms, owner powers, kicks, start, seats, chat and rate limits.
   Run:  node server.js    (PORT env var, default 8080) */
'use strict';
const ShopSim = require('./shopsim.js');
const http = require('http');
const crypto = require('crypto');
const PORT = process.env.PORT || 8080;
const MAX_PLAYERS = 10, GRACE_MS = 45000;

/* ---------- minimal RFC 6455 WebSocket ---------- */
class Conn {
  constructor(socket, onMsg, onClose) {
    this.s = socket; this.buf = Buffer.alloc(0); this.frag = null; this.alive = true; this.onMsg = onMsg; this.onClose = onClose; this.closed = false;
    socket.on('data', d => this.data(d));
    socket.on('close', () => this.end()); socket.on('error', () => this.end());
    socket.setNoDelay(true);
  }
  data(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const b = this.buf; if (b.length < 2) return;
      const fin = !!(b[0] & 128), op = b[0] & 15, masked = !!(b[1] & 128); let len = b[1] & 127, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
      if (len > 65536) { this.close(); return; }
      if (!masked) { this.close(); return; }
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4), p = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < p.length; i++) p[i] ^= mask[i & 3];
      this.buf = b.subarray(off + 4 + len);
      if (op === 8) { this.close(); return; }
      if (op === 9) { this.frame(10, p); continue; }
      if (op === 10) { this.alive = true; continue; }
      if (op === 1 || op === 2) { this.frag = fin ? null : [p]; if (fin) this.onMsg(p.toString('utf8')); }
      else if (op === 0 && this.frag) { this.frag.push(p); if (fin) { const all = Buffer.concat(this.frag); this.frag = null; if (all.length <= 65536) this.onMsg(all.toString('utf8')); } }
    }
  }
  frame(op, payload) {
    if (this.closed) return;
    const n = payload.length; let h;
    if (n < 126) h = Buffer.from([128 | op, n]);
    else if (n < 65536) { h = Buffer.alloc(4); h[0] = 128 | op; h[1] = 126; h.writeUInt16BE(n, 2); }
    else { h = Buffer.alloc(10); h[0] = 128 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); }
    try { this.s.write(Buffer.concat([h, payload])); } catch (e) { this.end(); }
  }
  send(obj) { this.frame(1, Buffer.from(JSON.stringify(obj))); }
  ping() { this.frame(9, Buffer.alloc(0)); }
  close() { if (!this.closed) { try { this.frame(8, Buffer.alloc(0)); this.s.end(); } catch (e) {} } this.end(); }
  end() { if (this.closed) return; this.closed = true; try { this.s.destroy(); } catch (e) {} this.onClose(); }
}

/* ---------- game state ---------- */
const players = new Map(); /* pid -> player */
const rooms = new Map();   /* code -> room */
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f<>&"'`]/g, '').trim().slice(0, n);
const num = (v, lo, hi, d) => (typeof v === 'number' && isFinite(v)) ? Math.max(lo, Math.min(hi, v)) : d;
const fidOf = pid => pid.slice(0, 6).toUpperCase();
function newCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) { let c = ''; for (let i = 0; i < 5; i++) c += A[crypto.randomInt(A.length)]; if (!rooms.has(c)) return c; }
}
function send(p, obj) { if (p && p.conn && !p.conn.closed) p.conn.send(obj); }
function roomState(r) {
  return { t: 'room', code: r.code, owner: r.owner, private: r.private, started: r.started, max: MAX_PLAYERS,
    members: r.members.map(id => { const p = players.get(id); return { id, fid: fidOf(id), name: p.name, slot: p.slot, online: p.online }; }) };
}
function bcast(r, obj, exceptId) { for (const id of r.members) if (id !== exceptId) send(players.get(id), obj); }
function pushRoom(r) { const st = roomState(r); for (const id of r.members) send(players.get(id), st); }
function shopSnap(r, only) { if (!r.shop) return; const o = { t: 'shop', shop: ShopSim.pub(r.shop, Date.now()) }; if (only) send(only, o); else for (const id of r.members) send(players.get(id), o); }
function freeSlot(r) { const used = new Set(r.members.map(id => players.get(id).slot)); for (let i = 0; i < MAX_PLAYERS; i++) if (!used.has(i)) return i; return -1; }
function clearSeats(r, pid) {
  for (const vid in r.vehs) {
    const v = r.vehs[vid]; let ch = false;
    for (let i = 0; i < v.seats.length; i++) if (v.seats[i] === pid) { v.seats[i] = null; ch = true; }
    if (v.owner === pid) { /* owner gone: eject everybody */
      if (v.seats.some(x => x)) { v.seats.fill(null); bcast(r, { t: 'eject', vid }); }
      delete r.vehs[vid]; continue;
    }
    if (ch) bcast(r, { t: 'seat', vid, seats: v.seats });
  }
}
function leaveRoom(p, why) {
  const r = p.room ? rooms.get(p.room) : null; p.room = null; clearTimeout(p.graceT);
  if (!r) return;
  clearSeats(r, p.pid);
  r.members = r.members.filter(id => id !== p.pid);
  send(p, { t: 'left', why: why || 'leave' });
  if (!r.members.length) { rooms.delete(r.code); return; }
  if (r.owner === p.pid) r.owner = r.members.find(id => players.get(id).online) || r.members[0];
  bcast(r, { t: 'gone', id: p.pid });
  pushRoom(r);
}
function joinRoom(p, r) {
  if (p.room === r.code) { send(p, roomState(r)); return true; }
  if (p.room) leaveRoom(p, 'switch');
  if (r.banned.has(p.pid)) { send(p, { t: 'err', m: 'banned' }); return false; }
  if (r.members.length >= MAX_PLAYERS) { send(p, { t: 'err', m: 'full' }); return false; }
  p.slot = freeSlot(r); p.room = r.code; r.members.push(p.pid); p.state = null;
  pushRoom(r);
  if (r.started) send(p, { t: 'start' });
  shopSnap(r, p);
  return true;
}
function rate(p, key, max, per) {
  const now = Date.now(), b = p.rl[key] || (p.rl[key] = { t: now, n: 0 });
  if (now - b.t > per) { b.t = now; b.n = 0; }
  return ++b.n <= max;
}

function onMessage(c, raw) {
  let m; try { m = JSON.parse(raw); } catch (e) { return; }
  if (!m || typeof m.t !== 'string') return;
  let p = c.p;
  if (m.t === 'hello') {
    const pid = clean(m.pid, 32), secret = clean(m.secret, 64);
    if (pid.length < 8 || secret.length < 8) { c.send({ t: 'err', m: 'bad_hello' }); return; }
    p = players.get(pid);
    if (p && p.secret !== secret) { c.send({ t: 'err', m: 'auth' }); return; }
    if (!p) { p = { pid, secret, name: 'Player', conn: null, online: false, room: null, slot: 0, state: null, rl: {} }; players.set(pid, p); }
    if (p.conn && p.conn !== c) { const o = p.conn; p.conn = null; o.p = null; o.close(); }
    p.conn = c; c.p = p; p.online = true; clearTimeout(p.graceT);
    p.name = clean(m.name, 16) || ('Player' + pid.slice(0, 3).toUpperCase());
    const r = p.room ? rooms.get(p.room) : null;
    if (p.room && !r) p.room = null;
    c.send({ t: 'welcome', pid, fid: fidOf(pid), resume: r ? r.code : null });
    if (r) { pushRoom(r); if (r.started) c.send({ t: 'start' }); for (const id of r.members) { const q = players.get(id); if (q !== p && q.state) c.send({ t: 's', id, p: q.state.p, v: q.state.v }); } for (const vid in r.vehs) c.send({ t: 'seat', vid, seats: r.vehs[vid].seats }); shopSnap(r, p); }
    return;
  }
  if (!p) return;
  const r = p.room ? rooms.get(p.room) : null;
  switch (m.t) {
    case 'name': p.name = clean(m.name, 16) || p.name; if (r) pushRoom(r); break;
    case 'create': {
      if (!rate(p, 'cr', 5, 60000)) { send(p, { t: 'err', m: 'rate' }); break; }
      if (p.room) leaveRoom(p, 'switch');
      const code = newCode(), room = { code, owner: p.pid, private: !!m.private, started: false, members: [], banned: new Set(), vehs: {} };
      rooms.set(code, room); joinRoom(p, room); break;
    }
    case 'join': {
      const room = rooms.get(clean(m.code, 8).toUpperCase());
      if (!room) { send(p, { t: 'err', m: 'noroom' }); break; }
      joinRoom(p, room); break;
    }
    case 'list': {
      const list = []; for (const x of rooms.values()) if (!x.private) list.push({ code: x.code, n: x.members.length, max: MAX_PLAYERS, owner: players.get(x.owner).name, started: x.started });
      send(p, { t: 'rooms', rooms: list.slice(0, 30) }); break;
    }
    case 'leave': leaveRoom(p, 'leave'); break;
    case 'kick': {
      if (!r || r.owner !== p.pid) break;
      const id = clean(m.id, 32), q = players.get(id); if (!q || id === p.pid || q.room !== r.code) break;
      r.banned.add(id); send(q, { t: 'kicked' }); leaveRoom(q, 'kicked'); break;
    }
    case 'start': if (r && r.owner === p.pid && !r.started) { r.started = true; bcast(r, { t: 'start' }); pushRoom(r); } break;
    case 'chat': {
      if (!r || !rate(p, 'chat', 5, 4000)) break;
      const text = clean(m.text, 200); if (!text) break;
      bcast(r, { t: 'chat', id: p.pid, name: p.name, text }); break;
    }
    case 'rel': {
      if (!r || !rate(p, 'rel', 30, 1000)) break;
      const d = m.d && typeof m.d === 'object' ? m.d : null; if (!d || JSON.stringify(d).length > 300) break;
      bcast(r, { t: 'rel', k: 'sp', id: p.pid, d }, p.pid); break;
    }
    case 'presence': {
      const out = {}; const f = Array.isArray(m.fids) ? m.fids.slice(0, 50) : [];
      for (const fid of f) { const q = [...players.values()].find(z => fidOf(z.pid) === String(fid).toUpperCase()); if (q) out[fid] = { name: q.name, online: q.online, inRoom: q.room && rooms.has(q.room) ? !rooms.get(q.room).private : false }; }
      send(p, { t: 'presence', f: out }); break;
    }
    case 'invite': {
      if (!r || !rate(p, 'inv', 6, 30000)) break;
      const q = [...players.values()].find(z => fidOf(z.pid) === String(m.fid).toUpperCase());
      if (q && q.online) { send(q, { t: 'invite', from: p.name, fid: fidOf(p.pid), code: r.code }); send(p, { t: 'info', m: 'invited' }); } else send(p, { t: 'err', m: 'offline' });
      break;
    }
    case 's': {
      if (!r || !rate(p, 's', 25, 1000)) break;
      const q = m.p || {};
      const st = { x: num(q.x, -4000, 4000, 0), y: num(q.y, -50, 500, 0), z: num(q.z, -4000, 4000, 0), yw: num(q.yw, -10, 10, 0), ch: num(q.ch | 0, 0, 11, 0), md: q.md === 'car' || q.md === 'pass' ? q.md : 'foot', an: num(q.an | 0, 0, 9, 0), sp: num(q.sp, 0, 120, 0), vid: typeof q.vid === 'string' ? clean(q.vid, 40) : null, sx: num(q.sx | 0, 0, 3, 0) };
      const vs = [];
      if (Array.isArray(m.v)) for (const v of m.v.slice(0, 12)) {
        const i = num(v.i | 0, 0, 40, 0), vid = p.pid + ':' + i, ty = ['sport', 'suv', 'pickup', 'sedan', 'hyper', 'moto'].includes(v.ty) ? v.ty : 'sedan';
        const seatsN = (ty === 'moto' || ty === 'sport' || ty === 'hyper') ? 2 : 4;
        let reg = r.vehs[vid]; if (!reg) reg = r.vehs[vid] = { owner: p.pid, type: ty, seats: new Array(seatsN).fill(null), drv: false };
        const d = !!v.d;
        reg.drv = d;
        vs.push({ i, ty, c: num(v.c | 0, 0, 0xffffff, 0), x: num(v.x, -4000, 4000, 0), y: num(v.y, -50, 500, 0), z: num(v.z, -4000, 4000, 0), yw: num(v.yw, -10, 10, 0), vf: num(v.vf, -120, 120, 0), st: num(v.st, -1, 1, 0), lt: v.lt ? 1 : 0, d: d ? 1 : 0, br: v.br ? 1 : 0, th: num(v.th, -1, 1, 0), ts: num(v.ts, 0, 1e13, 0), o: typeof v.o === 'string' ? clean(v.o, 40) : '' });
      }
      if (st.md === 'pass' && st.vid) { const reg = r.vehs[st.vid]; if (!reg || reg.seats[st.sx] !== p.pid) st.md = 'foot'; }
      p.state = { p: st, v: vs };
      bcast(r, { t: 's', id: p.pid, p: st, v: vs }, p.pid); break;
    }
    case 'board': {
      if (!r) break;
      const vid = clean(m.vid, 40), reg = r.vehs[vid], seat = m.seat | 0;
      const ow = reg ? players.get(reg.owner) : null;
      if (!reg || !ow || !ow.online || reg.owner === p.pid || seat < 1 || seat >= reg.seats.length || reg.seats[seat]) { send(p, { t: 'err', m: 'noseat' }); break; }
      clearSeats(r, p.pid); reg.seats[seat] = p.pid; bcast(r, { t: 'seat', vid, seats: reg.seats }); send(p, { t: 'boarded', vid, seat }); break;
    }
    case 'take': {
      if (!r) break;
      const vid = clean(m.vid, 40), reg = r.vehs[vid];
      const ow = reg ? players.get(reg.owner) : null;
      if (!reg || !ow || !ow.online || reg.owner === p.pid || reg.drv) { send(p, { t: 'err', m: 'noseat' }); break; }
      let out = false;
      for (let i = 0; i < reg.seats.length; i++) { const sp = reg.seats[i]; if (sp && sp !== p.pid) { reg.seats[i] = null; out = true; } }
      for (const k in r.vehs) { const q = r.vehs[k]; for (let i = 0; i < q.seats.length; i++) if (q.seats[i] === p.pid) { q.seats[i] = null; bcast(r, { t: 'seat', vid: k, seats: q.seats }); } }
      if (out) bcast(r, { t: 'eject', vid }, p.pid);
      delete r.vehs[vid];
      bcast(r, { t: 'vgone', vid }, p.pid);
      send(ow, { t: 'lend', vid }); send(p, { t: 'taken', vid }); break;
    }
    case 'xfer': {
      if (!r || !rate(p, 'xf', 6, 3000)) break;
      const to = players.get(String(m.to || '')), amt = Math.floor(+m.amt);
      if (!to || !to.online || to === p || !r.members.includes(to.pid) || !(amt >= 1 && amt <= 100000)) { send(p, { t: 'err', m: 'xfer' }); break; }
      send(to, { t: 'xfer', from: p.pid, name: p.name, amt });
      send(p, { t: 'xferok', to: to.pid, name: to.name, amt }); break;
    }
    case 'unboard': if (r) clearSeats(r, p.pid); break;
    case 'shop': {
      if (!r || !rate(p, 'sh', 20, 1000)) break;
      const op = String(m.op || '');
      if (op === 'load') { if (!r.shop) { const s = ShopSim.norm(m.shop); if (s.owned && s.owners.some(o => o.pid === p.pid)) { r.shop = s; shopSnap(r); } } break; }
      if (!r.shop) r.shop = ShopSim.newShop();
      if (op === 'propose') {
        if (r.shop.owned) { send(p, { t: 'shopres', op, ok: false, msg: 'দোকান আগেই কেনা হয়ে গেছে' }); break; }
        if (r.members.length < 2) { send(p, { t: 'shopres', op, ok: false, msg: 'ঘরে আর কেউ নেই' }); break; }
        r.prop = { from: p.pid, t: Date.now() }; bcast(r, { t: 'shopprop', from: p.pid, name: p.name }, p.pid);
        send(p, { t: 'shopres', op, ok: true, msg: 'বন্ধুকে প্রস্তাব পাঠানো হয়েছে' }); break;
      }
      if (op === 'accept') {
        const pr = r.prop, f = pr && players.get(pr.from);
        if (!pr || Date.now() - pr.t > 120000 || pr.from === p.pid || !f || r.shop.owned || !r.members.includes(pr.from)) { send(p, { t: 'shopres', op, ok: false, msg: 'প্রস্তাবের সময় শেষ' }); break; }
        r.prop = null; r.shop.owned = true; r.shop.owners = [{ pid: f.pid, name: f.name }, { pid: p.pid, name: p.name }];
        const res = { t: 'shopres', op: 'buy', ok: true, cost: ShopSim.PRICE / 2, msg: 'দুজনে মিলে দোকান কিনেছেন, প্রত্যেকের ভাগ ' + ShopSim.PRICE / 2 };
        send(f, res); send(p, res); shopSnap(r); break;
      }
      if (op === 'decline') { if (r.prop) { const f = players.get(r.prop.from); r.prop = null; send(f, { t: 'shopres', op, ok: false, msg: 'বন্ধু প্রস্তাবে রাজি হয়নি' }); } break; }
      const res = ShopSim.apply(r.shop, op, m, { pid: p.pid, name: p.name });
      send(p, Object.assign({ t: 'shopres', op }, res)); if (res.ok) shopSnap(r); break;
    }
  }
}

/* ---------- http + websocket plumbing ---------- */
/* ---------- PS-1 link: the PS-1 app and the game are two separate apps on one phone, so they meet here, keyed by the phone's public IP ---------- */
const ps1 = new Map(); // ip -> { until (0 = this session only), plan, t }
const PS1_TTL = 6 * 3600 * 1000;
function clientIp(req) {
  const f = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return (f || (req.socket && req.socket.remoteAddress) || '?').replace(/^::ffff:/, '');
}
function ps1Live(e, now) { return !!e && (e.until ? now < e.until : now - e.t < PS1_TTL); }
function ps1Handle(req, res, url) {
  const now = Date.now(), ip = clientIp(req), q = url.searchParams, e = ps1.get(ip);
  const send = o => { res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
  if (url.pathname === '/ps1/connect') {
    const until = Math.max(0, Math.min(4102444800000, +q.get('until') || 0));
    ps1.set(ip, { until: until > now ? until : 0, plan: String(q.get('plan') || '').slice(0, 12), t: now });
    return send({ ok: true, connected: true });
  }
  if (url.pathname === '/ps1/status') {
    if (e && ps1Live(e, now)) { e.t = now; return send({ ok: true, connected: true, plan: e.plan, until: e.until }); }
    if (e) ps1.delete(ip);
    return send({ ok: true, connected: false });
  }
  if (url.pathname === '/ps1/leave') { if (e && !e.until) ps1.delete(ip); return send({ ok: true }); }
  if (url.pathname === '/ps1/off') { ps1.delete(ip); return send({ ok: true }); }
  return send({ ok: true, ping: true });
}
setInterval(() => { const n = Date.now(); for (const [k, e] of ps1) if (!ps1Live(e, n)) ps1.delete(k); }, 600000);
const server = http.createServer((req, res) => {
  if (req.url.indexOf('/ps1/') === 0) { try { return ps1Handle(req, res, new URL(req.url, 'http://x')); } catch (_) { res.writeHead(400); return res.end(); } }
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*' });
  res.end('Meridian City multiplayer server OK. rooms=' + rooms.size + ' players=' + [...players.values()].filter(p => p.online).length + '\n');
});
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') { socket.destroy(); return; }
  const acc = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acc + '\r\n\r\n');
  const c = new Conn(socket, raw => { try { onMessage(c, raw); } catch (e) { console.error('msg error', e); } }, () => {
    const p = c.p; if (!p || p.conn !== c) return;
    p.conn = null; p.online = false; p.lastSeen = Date.now();
    const r = p.room ? rooms.get(p.room) : null;
    if (r) {
      pushRoom(r);
      p.graceT = setTimeout(() => { if (!p.online) leaveRoom(p, 'timeout'); }, GRACE_MS);
    }
  });
  c.p = null;
});
setInterval(() => {
  for (const p of players.values()) if (p.conn) { if (!p.conn.alive) { p.conn.close(); continue; } p.conn.alive = false; p.conn.ping(); }
  for (const [id, p] of players) if (!p.online && !p.room && Date.now() - (p.lastSeen || 0) > 600000) players.delete(id);
}, 20000);
setInterval(() => { for (const r of rooms.values()) if (r.shop && r.shop.owned && ShopSim.tick(r.shop, Date.now(), Math.random)) shopSnap(r); }, 1000);
setInterval(() => { for (const r of rooms.values()) if (r.shop && r.shop.owned) shopSnap(r); }, 10000);
if (require.main === module) server.listen(PORT, () => console.log('Meridian City multiplayer server on port ' + PORT));
module.exports = { server, rooms, players };
