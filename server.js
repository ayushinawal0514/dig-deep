const express = require('express'), http = require('http'), QR = require('qrcode');
const PROMPTS = require('./prompts');
const app = express(), server = http.createServer(app), io = require('socket.io')(server);
app.set('trust proxy', 1);
app.use(express.static(__dirname + '/public'));
app.get('/qr/:code', async (req, res) => {
  const code = req.params.code.replace(/[^A-Z]/g, '').slice(0, 4);
  res.type('svg').send(await QR.toString(`${req.protocol}://${req.get('host')}/?room=${code}`, { type: 'svg', margin: 1 }));
});

const rooms = new Map();
const ROUNDS = 7, SECONDS = 25, REVEAL = 7;
const norm = s => String(s).toLowerCase().replace(/[^a-z0-9+# ]/g, '').replace(/\s+/g, ' ').trim();

function view(r) {
  return { code: r.code, isPublic: r.isPublic, phase: r.phase, round: r.round, total: ROUNDS,
    prompt: r.prompt, msLeft: Math.max(0, r.ends - Date.now()), host: r.host, results: r.results,
    players: [...r.players].map(([id, p]) => ({ id, name: p.name, score: p.score, done: r.answers.has(id) })) };
}
const send = r => io.to(r.code).emit('state', view(r));
const publicList = () => [...rooms.values()].filter(r => r.isPublic && r.phase === 'lobby')
  .map(r => ({ code: r.code, host: r.players.get(r.host)?.name, count: r.players.size }));
const lobbies = () => io.emit('rooms', publicList());

function nextRound(r) {
  if (r.round >= ROUNDS) { r.phase = 'over'; return send(r); }
  const [prompt, list] = r.deck[r.round++];
  Object.assign(r, { phase: 'play', prompt, list: list.split(','), answers: new Map(), results: null, ends: Date.now() + SECONDS * 1000 });
  r.timer = setTimeout(() => reveal(r), SECONDS * 1000);
  send(r);
}
function reveal(r) {
  clearTimeout(r.timer);
  const counts = {};
  for (const a of r.answers.values()) counts[a] = (counts[a] || 0) + 1;
  r.results = [...r.players].map(([id, p]) => {
    const a = r.answers.get(id);
    if (!a) return { name: p.name, answer: null, points: 0 };
    // Rarity in the list (10 to 100), split if others in the room said it too
    const depth = 10 + Math.round(90 * r.list.indexOf(a) / (r.list.length - 1));
    const points = Math.round(depth / counts[a]);
    p.score += points;
    return { name: p.name, answer: a, points };
  }).sort((x, y) => y.points - x.points);
  r.phase = 'reveal'; r.ends = Date.now() + REVEAL * 1000;
  r.timer = setTimeout(() => nextRound(r), REVEAL * 1000);
  send(r);
}
const allIn = r => r.phase === 'play' && [...r.players.keys()].every(id => r.answers.has(id));

io.on('connection', socket => {
  let room = null;
  socket.emit('rooms', publicList());
  function leave() {
    const r = room; if (!r) return;
    room = null; socket.leave(r.code); r.players.delete(socket.id); r.answers.delete(socket.id);
    if (!r.players.size) { clearTimeout(r.timer); rooms.delete(r.code); }
    else {
      if (r.host === socket.id) r.host = r.players.keys().next().value;
      allIn(r) ? reveal(r) : send(r);
    }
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
    const r = { code, isPublic: !!d?.isPublic, host: socket.id, players: new Map(), answers: new Map(), phase: 'lobby', round: 0, ends: 0 };
    rooms.set(code, r); enter(r, d?.name);
  });
  socket.on('join', (d, cb) => {
    const r = rooms.get(String(d?.code || '').toUpperCase());
    if (!r) return cb?.('No room has that code.');
    if (r.phase !== 'lobby') return cb?.('That game has already started.');
    if (r.players.size >= 30) return cb?.('That room is full.');
    enter(r, d.name);
  });
  socket.on('start', () => {
    const r = room;
    if (!r || r.host !== socket.id || !['lobby', 'over'].includes(r.phase)) return;
    r.deck = [...PROMPTS].sort(() => Math.random() - .5).slice(0, ROUNDS);
    r.round = 0; r.players.forEach(p => p.score = 0);
    nextRound(r); lobbies();
  });
  socket.on('answer', (text, cb) => {
    const r = room;
    if (!r || r.phase !== 'play' || r.answers.has(socket.id)) return;
    const a = norm(text);
    if (!r.list.includes(a)) return cb?.('Not on our list. Try another.');
    r.answers.set(socket.id, a); cb?.(null);
    allIn(r) ? reveal(r) : send(r);
  });
  socket.on('leave', leave);
  socket.on('disconnect', leave);
});
server.listen(process.env.PORT || 3000, () => console.log('Deep Dig running'));
