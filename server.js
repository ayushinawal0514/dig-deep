const express = require('express'), http = require('http'), QR = require('qrcode');
const PROMPTS = require('./prompts'), judge = require('./judge');
const app = express(), server = http.createServer(app), io = require('socket.io')(server);
app.set('trust proxy', 1);
app.use(express.static(__dirname + '/public'));
app.get('/qr/:code', async (req, res) => {
  const code = req.params.code.replace(/[^A-Z]/g, '').slice(0, 4);
  res.type('svg').send(await QR.toString(`${req.protocol}://${req.get('host')}/?room=${code}`, { type: 'svg', margin: 1 }));
});

const rooms = new Map();
const ROUNDS = 7, SECONDS = 25, REVEAL = 7;
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
function pick(seed) {
  let h = 0;
  const rand = seed ? () => { h = (h * 31 + seed.charCodeAt(h % seed.length) + 7) % 2147483647; return h / 2147483647; } : Math.random;
  const pool = [...PROMPTS];
  return Array.from({ length: ROUNDS }, () => pool.splice(rand() * pool.length | 0, 1)[0]);
}
const view = r => ({ code: r.code, mode: r.mode, day: r.day, isPublic: r.isPublic, phase: r.phase, round: r.round, total: ROUNDS,
  prompt: r.prompt, msLeft: Math.max(0, r.ends - Date.now()), host: r.host, results: r.results,
  players: [...r.players].map(([id, p]) => ({ id, name: p.name, score: p.score, done: r.answers.has(id) })) });
const send = r => io.to(r.code).emit('state', view(r));
const publicList = () => [...rooms.values()].filter(r => r.isPublic && r.phase === 'lobby')
  .map(r => ({ code: r.code, host: r.players.get(r.host)?.name, count: r.players.size }));
const lobbies = () => io.emit('rooms', publicList());

function start(r) {
  r.day = today();
  r.deck = pick(r.mode === 'daily' ? r.day : null);
  r.round = 0; r.players.forEach(p => p.score = 0);
  nextRound(r); lobbies();
}
function nextRound(r) {
  if (r.round >= ROUNDS) { r.phase = 'over'; return send(r); }
  Object.assign(r, { phase: 'play', prompt: r.deck[r.round++], answers: new Map(), pending: new Set(), tries: new Map(), closed: false, results: null, ends: Date.now() + SECONDS * 1000 });
  r.timer = setTimeout(() => { r.closed = true; settle(r); }, SECONDS * 1000);
  send(r);
}
// Reveal once no answer is still being checked, and time is up or everyone has answered
function settle(r) {
  if (r.phase !== 'play' || r.pending.size) return send(r);
  if (!r.closed && ![...r.players.keys()].every(id => r.answers.has(id))) return send(r);
  clearTimeout(r.timer);
  const counts = {};
  for (const a of r.answers.values()) counts[a.name.toLowerCase()] = (counts[a.name.toLowerCase()] || 0) + 1;
  r.results = [...r.players].map(([id, p]) => {
    const a = r.answers.get(id);
    const points = a ? Math.round(a.rarity / counts[a.name.toLowerCase()]) : 0;
    p.score += points;
    return { name: p.name, answer: a?.name, points };
  }).sort((x, y) => y.points - x.points);
  r.phase = 'reveal'; r.ends = Date.now() + REVEAL * 1000;
  r.timer = setTimeout(() => nextRound(r), REVEAL * 1000);
  send(r);
}

io.on('connection', socket => {
  let room = null;
  socket.emit('rooms', publicList());
  function leave() {
    const r = room; if (!r) return;
    room = null; socket.leave(r.code);
    r.players.delete(socket.id); r.answers.delete(socket.id); r.pending?.delete(socket.id);
    if (!r.players.size) { clearTimeout(r.timer); rooms.delete(r.code); }
    else { if (r.host === socket.id) r.host = r.players.keys().next().value; settle(r); }
    lobbies();
  }
  function enter(r, name) {
    leave(); room = r; socket.join(r.code);
    r.players.set(socket.id, { name: String(name || '').trim().slice(0, 16) || 'Digger', score: 0 });
    send(r); lobbies();
  }
  socket.on('create', (d, cb) => {
    if (rooms.size >= 500) return cb?.('The server is full. Try again soon.');
    let code;
    do code = Array.from({ length: 4 }, () => 'ABCDEFGHJKMNPQRSTUVWXYZ'[Math.random() * 23 | 0]).join('');
    while (rooms.has(code));
    const mode = ['solo', 'daily'].includes(d?.mode) ? d.mode : 'room';
    const r = { code, mode, isPublic: mode === 'room' && !!d?.isPublic, host: socket.id, players: new Map(), answers: new Map(), phase: 'lobby', round: 0, ends: 0 };
    rooms.set(code, r); enter(r, d?.name);
    if (mode !== 'room') start(r);
  });
  socket.on('join', (d, cb) => {
    const r = rooms.get(String(d?.code || '').toUpperCase());
    if (!r || r.mode !== 'room') return cb?.('No room has that code.');
    if (r.phase !== 'lobby') return cb?.('That game has already started.');
    if (r.players.size >= 30) return cb?.('That room is full.');
    enter(r, d.name);
  });
  socket.on('start', () => {
    const r = room;
    if (r && r.host === socket.id && r.mode !== 'daily' && ['lobby', 'over'].includes(r.phase)) start(r);
  });
  socket.on('answer', async (text, cb) => {
    const r = room, id = socket.id;
    if (!r || r.phase !== 'play' || r.closed || r.answers.has(id) || r.pending.has(id)) return;
    const a = String(text || '').trim().slice(0, 40), turn = r.answers, tries = r.tries.get(id) || 0;
    if (!a) return cb?.('Type an answer first.');
    if (tries >= 5) return cb?.('No tries left for this prompt.');
    r.tries.set(id, tries + 1); r.pending.add(id);
    let verdict, error;
    try { verdict = await judge(r.prompt, a); }
    catch (e) { console.error(e.message); error = 'Could not check that. Try again.'; }
    if (r.answers !== turn || room !== r) return;
    r.pending.delete(id);
    if (verdict?.valid) r.answers.set(id, verdict);
    cb?.(verdict?.valid ? null : error || 'Not a correct answer. Try another.');
    settle(r);
  });
  socket.on('leave', leave);
  socket.on('disconnect', leave);
});
if (!process.env.GEMINI_API_KEY) console.warn('GEMINI_API_KEY is not set: answers cannot be checked.');
server.listen(process.env.PORT || 3000, () => console.log('Deep Dig running'));