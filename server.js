// SLAP NUMBER: server memegang semua kartu dan aturan. Tanpa dependency.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const rooms = new Map();
const AVATARS = ['🦊','🐼','🐯','🐸','🐵','🐙','🦁','🐨'];

const server = http.createServer((req, res) => {
  fs.readFile(path.join(__dirname, 'public', 'index.html'), (e, d) => {
    res.writeHead(e ? 500 : 200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(d);
  });
});

/* ---------- WebSocket minimal (RFC 6455) ---------- */
function frame(op, data) {
  const b = Buffer.from(data), n = b.length;
  const h = n < 126 ? Buffer.from([128 | op, n]) : Buffer.from([128 | op, 126, n >> 8, n & 255]);
  return Buffer.concat([h, b]);
}
server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) return sock.destroy();
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  sock.setNoDelay(true);
  const c = { sock, send: o => sock.writable && sock.write(frame(1, JSON.stringify(o))) };
  let buf = Buffer.alloc(0), seen = Date.now();
  const ping = setInterval(() => Date.now() - seen > 45000 ? sock.destroy() : sock.write(frame(9, '')), 15000);
  sock.on('data', d => {
    seen = Date.now();
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 2) {
      const op = buf[0] & 15; let len = buf[1] & 127, o = 2;
      if (len === 127 || !(buf[1] & 128)) return sock.destroy();
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); o = 4; }
      if (len > 2048) return sock.destroy();
      if (buf.length < o + 4 + len) return;
      const mask = buf.subarray(o, o + 4), data = Buffer.from(buf.subarray(o + 4, o + 4 + len));
      for (let i = 0; i < len; i++) data[i] ^= mask[i % 4];
      buf = buf.subarray(o + 4 + len);
      if (op === 8) return sock.end(frame(8, ''));
      if (op === 1) try { handle(c, JSON.parse(data)); } catch (e) { console.error(e.message); }
    }
  });
  sock.on('error', () => {});
  sock.on('close', () => { clearInterval(ping); drop(c); });
});

/* ---------- Aturan permainan ---------- */
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const called = n => (n + 1) % 10; // 1..9, 0, 1..

function newRoom(max, mode, pub) {
  let code;
  do code = Array.from({ length: 5 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[crypto.randomInt(32)]).join('');
  while (rooms.has(code));
  const r = { code, max: max === 2 ? 2 : 6, mode: 'habis', pub, players: [], phase: 'lobby', pile: [], seq: 0, empty: 0 };
  rooms.set(code, r);
  return r;
}
function enter(c, r, m) {
  if (r.phase !== 'lobby') return c.send({ t: 'error', msg: 'Permainan di room ini sudah dimulai.' });
  if (r.players.length >= r.max) return c.send({ t: 'error', msg: 'Room sudah penuh.' });
  drop(c, true);
  const p = { id: crypto.randomUUID(), token: crypto.randomUUID(), c, hand: [],
    name: String(m.name || '').trim().slice(0, 14) || 'Pemain',
    avatar: AVATARS.includes(m.avatar) ? m.avatar : AVATARS[0] };
  r.players.push(p); r.host ||= p.id; c.room = r; c.p = p;
  c.send({ t: 'joined', code: r.code, token: p.token, id: p.id });
  sync(r);
}
function start(r) {
  const deck = shuffle([...Array(20)].map((_, i) => i % 10)), per = Math.floor(20 / r.players.length);
  for (const p of r.players) Object.assign(p, { hand: deck.splice(0, per), slaps: 0, wrong: 0, best: null, lock: 0 });
  Object.assign(r, { pile: deck, phase: 'play', turn: crypto.randomInt(r.players.length), count: 0, last: null, result: null, winner: null, plays: 0, began: Date.now(), readyAt: Date.now() + 1000 });
  sync(r);
}
function play(r) {
  const p = r.players[r.turn];
  if (r.phase !== 'play' || Date.now() < r.readyAt || !p.hand.length) return;
  const card = p.hand.shift(), call = called(r.count++);
  r.pile.push(card); r.seq++; r.plays++; r.result = null;
  r.last = { card, call, by: p.id, seq: r.seq };
  r.at = Date.now(); r.readyAt = r.at + 900;
  if (card === call) r.phase = 'slap';
  else if (r.mode === 'habis' && !p.hand.length) return finish(r, p);
  else advance(r);
  sync(r);
}
function advance(r) {
  if (r.players.every(p => !p.hand.length)) { // tidak ada yang punya kartu: bagi ulang tumpukan
    shuffle(r.pile).forEach((c, i) => r.players[i % r.players.length].hand.push(c)); r.pile = [];
  }
  do r.turn = (r.turn + 1) % r.players.length; while (!r.players[r.turn].hand.length);
}
function slap(r, p, seq) {
  const now = Date.now();
  if (!r.last || seq !== r.last.seq || now < p.lock) return;
  if (r.result) { // kalah cepat: hanya dicatat
    if (r.result.id !== p.id && !r.result.late.some(x => x.id === p.id)) { r.result.late.push({ id: p.id, ms: now - r.at }); sync(r); }
    return;
  }
  if (r.phase !== 'slap') { p.wrong++; p.lock = now + 1500; return p.c?.send({ t: 'wrong' }); }
  // Node memproses pesan satu per satu, jadi hanya SLAP pertama yang sampai ke sini
  const ms = now - r.at;
  r.phase = 'play'; p.slaps++; p.best = Math.min(p.best ?? ms, ms);
  r.result = { id: p.id, ms, seq, n: r.pile.length, late: [] };
  const pile = shuffle(r.pile.splice(0)), me = r.players.indexOf(p);
  if (r.mode === 'kumpul') p.hand.push(...pile);
  else { const others = r.players.filter(x => x !== p); pile.forEach((c, i) => others[i % others.length].hand.push(c)); }
  r.readyAt = now + 2200;
  const win = r.mode === 'kumpul' ? (p.hand.length === 20 && p) : r.players.find(x => !x.hand.length);
  if (win) return finish(r, win);
  if (r.mode === 'kumpul') r.turn = me; else advance(r);
  sync(r);
}
function finish(r, p) { r.phase = 'over'; r.winner = p.id; r.duration = Math.round((Date.now() - r.began) / 1000); sync(r); }

/* ---------- Sinkronisasi: isi kartu pemain tidak pernah dikirim ---------- */
function sync(r) {
  const state = { t: 'state', code: r.code, max: r.max, mode: r.mode, phase: r.phase, host: r.host,
    turn: r.players[r.turn]?.id, next: called(r.count || 0), pile: r.pile.length, last: r.last, result: r.result,
    winner: r.winner, plays: r.plays, duration: r.duration, wait: Math.max(0, (r.readyAt || 0) - Date.now()),
    players: r.players.map(p => ({ id: p.id, name: p.name, avatar: p.avatar, cards: p.hand.length, online: !!p.c, slaps: p.slaps, wrong: p.wrong, best: p.best })) };
  for (const p of r.players) p.c?.send(state);
}
function drop(c, silent) {
  const r = c.room, p = c.p;
  if (!r || p.c !== c) return;
  p.c = null; c.room = c.p = null;
  if (r.phase === 'lobby') r.players.splice(r.players.indexOf(p), 1);
  if (r.host === p.id) r.host = (r.players.find(x => x.c) || r.players[0])?.id;
  sync(r);
}
function handle(c, m) {
  if (m.t === 'create') return enter(c, newRoom(m.max, m.mode, false), m);
  if (m.t === 'quick') return enter(c, [...rooms.values()].find(r => r.pub && r.phase === 'lobby' && r.players.length && r.players.length < r.max) || newRoom(6, 'habis', true), m);
  if (m.t === 'join' || m.t === 'rejoin') {
    const r = rooms.get(String(m.code || '').toUpperCase());
    if (m.t === 'join') return r ? enter(c, r, m) : c.send({ t: 'error', msg: 'Kode room tidak ditemukan.' });
    const p = r?.players.find(x => x.token === m.token);
    if (!p) return c.send({ t: 'gone' });
    if (p.c) p.c.room = p.c.p = null;
    p.c = c; c.room = r; c.p = p;
    c.send({ t: 'joined', code: r.code, token: p.token, id: p.id });
    return sync(r);
  }
  const r = c.room, p = c.p;
  if (!r) return;
  if (m.t === 'leave') return drop(c);
  if (m.t === 'start' && p.id === r.host && r.phase === 'lobby' && r.players.length >= 2) start(r);
  if (m.t === 'play' && r.players[r.turn] === p) play(r);
  if (m.t === 'slap') slap(r, p, m.seq);
  if (m.t === 'again' && p.id === r.host && r.phase === 'over') {
    r.players = r.players.filter(x => x.c); r.phase = 'lobby'; r.last = r.result = null; r.pile = []; sync(r);
  }
}
setInterval(() => {
  for (const r of rooms.values()) {
    if (!r.players.some(p => p.c)) { r.empty ||= Date.now(); if (Date.now() - r.empty > 300000) rooms.delete(r.code); continue; }
    r.empty = 0;
    if (r.phase === 'play' && !r.players[r.turn].c && Date.now() > r.readyAt + 4000) play(r); // pemain terputus
  }
}, 1000);
server.listen(process.env.PORT || 3000, () => console.log('SLAP NUMBER: http://localhost:' + (process.env.PORT || 3000)));
