'use strict';

/**
 * Crash game prototype — points only.
 *
 * One shared round for everyone connected, provably fair crash points,
 * server-owned clock and multiplier, balances held in memory.
 *
 * Fairness model (see README.md):
 *   serverSeed  = 32 random bytes, hex
 *   published   = SHA-256(serverSeed)  -> sent to clients before betting closes
 *   u           = first 52 bits of HMAC-SHA256(serverSeed, roundId) / 2^52
 *   crash       = floor(0.99 / (1 - u) * 100) / 100
 *   => P(crash >= m) = 0.99 / m   (1% house edge), seed revealed after the crash.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');

const CFG = {
  bettingMs: 8000,             // betting window
  pauseMs: 5000,               // pause between crash and next round
  tickMs: 50,                  // multiplier broadcast interval
  growthPerSecond: 0.09,       // multiplier = e^(0.09 * seconds)
  startBalanceCents: 100000,   // 1000.00 points
  minBetCents: 1000,           // 10 points
  maxBetCents: 100000,         // 1000 points
  minAutoCashoutCents: 101,    // 1.01x
  maxAutoCashoutCents: 1000000,// 1000.00x
  maxMultiplierCents: 500000,  // 5000.00x cap on the crash point
  historyLength: 10,
};

// ------------------------------------------------------------------ crash maths

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Crash point in hundredths of a point ("cents"), i.e. 235 == 2.35x.
 * Integer arithmetic end to end so any other implementation can reproduce it
 * bit for bit. P(crash >= m) = 0.99 / m for every m that is a multiple of 0.01.
 */
function crashCentsForRound(serverSeed, roundId) {
  const hmacHex = crypto
    .createHmac('sha256', serverSeed)
    .update(String(roundId), 'utf8')
    .digest('hex');

  const int52 = BigInt('0x' + hmacHex.slice(0, 13)); // first 52 bits
  const denom = (1n << 52n) - int52;                 // 2^52 * (1 - u)
  let cents = (99n << 52n) / denom;                  // floor(0.99 * 100 / (1 - u))

  if (cents < 100n) cents = 100n;                    // never below 1.00x
  if (cents > BigInt(CFG.maxMultiplierCents)) cents = BigInt(CFG.maxMultiplierCents);
  return Number(cents);
}

function multiplierCentsAt(elapsedMs) {
  if (elapsedMs <= 0) return 100;
  return Math.floor(Math.exp((CFG.growthPerSecond * elapsedMs) / 1000) * 100);
}

// ------------------------------------------------------------------ game state

const state = {
  roundId: 0,
  phase: 'betting', // betting | running | crashed
  serverSeed: '',
  serverSeedHash: '',
  crashCents: null,
  bettingEndsAt: 0,
  startedAt: 0,
  bets: new Map(),   // playerId -> bet
  history: [],       // newest first, revealed rounds only
  tickTimer: null,
  nextTimer: null,
};

const players = new Map(); // playerId -> { id, balanceCents, sockets:Set }

function getOrCreatePlayer(id) {
  let p = players.get(id);
  if (!p) {
    p = { id, balanceCents: CFG.startBalanceCents, sockets: new Set() };
    players.set(id, p);
  }
  return p;
}

function betsSummary() {
  let totalCents = 0;
  let cashed = 0;
  for (const bet of state.bets.values()) {
    totalCents += bet.amountCents;
    if (bet.cashedAtCents != null) cashed += 1;
  }
  return { count: state.bets.size, totalCents, cashed };
}

function currentMultiplierCents() {
  if (state.phase === 'running') return multiplierCentsAt(Date.now() - state.startedAt);
  if (state.phase === 'crashed') return state.crashCents;
  return 100;
}

function roundView() {
  return {
    roundId: state.roundId,
    phase: state.phase,
    serverSeedHash: state.serverSeedHash,
    bettingEndsAt: state.bettingEndsAt,
    startedAt: state.startedAt,
    multiplierCents: currentMultiplierCents(),
    crashCents: state.phase === 'crashed' ? state.crashCents : null,
    serverSeed: state.phase === 'crashed' ? state.serverSeed : null,
  };
}

// ------------------------------------------------------------------ transport

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function broadcast(msg) {
  const payload = JSON.stringify(msg);
  for (const ws of wss.clients) {
    if (ws.readyState === 1) ws.send(payload);
  }
}

function sendToPlayer(playerId, msg) {
  const p = players.get(playerId);
  if (!p) return;
  for (const ws of p.sockets) send(ws, msg);
}

function snapshotFor(player, ws) {
  const bet = state.bets.get(player.id) || null;
  return {
    type: 'state',
    now: Date.now(),
    playerId: player.id,
    config: CFG,
    round: roundView(),
    history: state.history,
    balanceCents: player.balanceCents,
    myBet: bet
      ? {
          amountCents: bet.amountCents,
          autoCashoutCents: bet.autoCashoutCents,
          cashedAtCents: bet.cashedAtCents,
          payoutCents: bet.payoutCents,
        }
      : null,
    bets: betsSummary(),
  };
}

// ------------------------------------------------------------------ game loop

function clearTimers() {
  if (state.tickTimer) { clearInterval(state.tickTimer); state.tickTimer = null; }
  if (state.nextTimer) { clearTimeout(state.nextTimer); state.nextTimer = null; }
}

function beginBetting() {
  clearTimers();
  state.roundId += 1;
  state.phase = 'betting';
  state.serverSeed = crypto.randomBytes(32).toString('hex');
  state.serverSeedHash = sha256Hex(state.serverSeed);
  state.crashCents = null;
  state.startedAt = 0;
  state.bets.clear();
  state.bettingEndsAt = Date.now() + CFG.bettingMs;

  broadcast({
    type: 'phase',
    phase: 'betting',
    roundId: state.roundId,
    serverSeedHash: state.serverSeedHash,
    bettingEndsAt: state.bettingEndsAt,
    bettingMs: CFG.bettingMs,
    now: Date.now(),
  });
  broadcast({ type: 'bets', roundId: state.roundId, ...betsSummary() });

  state.nextTimer = setTimeout(beginRunning, CFG.bettingMs);
  console.log(`[round ${state.roundId}] betting open, hash ${state.serverSeedHash.slice(0, 16)}…`);
}

function beginRunning() {
  state.phase = 'running';
  // Crash point is fixed here, after betting has closed. Nobody can see it yet.
  state.crashCents = crashCentsForRound(state.serverSeed, state.roundId);
  state.startedAt = Date.now();

  broadcast({
    type: 'phase',
    phase: 'running',
    roundId: state.roundId,
    startedAt: state.startedAt,
    now: Date.now(),
  });

  state.tickTimer = setInterval(tick, CFG.tickMs);
}

function tick() {
  if (state.phase !== 'running') return;
  const elapsedMs = Date.now() - state.startedAt;
  const mCents = multiplierCentsAt(elapsedMs);

  if (mCents >= state.crashCents) {
    doCrash();
    return;
  }

  // Auto cash-outs fire at the player's chosen multiplier, and only while the
  // round is still alive (the crash check above already ran).
  for (const [playerId, bet] of state.bets) {
    if (bet.cashedAtCents == null && bet.autoCashoutCents && bet.autoCashoutCents <= mCents) {
      settleCashout(playerId, bet.autoCashoutCents, true);
    }
  }

  broadcast({
    type: 'tick',
    roundId: state.roundId,
    multiplierCents: mCents,
    elapsedMs,
  });
}

function doCrash() {
  clearTimers();
  state.phase = 'crashed';

  const record = {
    roundId: state.roundId,
    serverSeed: state.serverSeed,
    serverSeedHash: state.serverSeedHash,
    crashCents: state.crashCents,
    finishedAt: Date.now(),
    bets: state.bets.size,
  };
  state.history.unshift(record);
  if (state.history.length > CFG.historyLength) state.history.length = CFG.historyLength;

  broadcast({
    type: 'crashed',
    roundId: state.roundId,
    crashCents: state.crashCents,
    serverSeed: state.serverSeed,
    serverSeedHash: state.serverSeedHash,
    history: state.history,
    now: Date.now(),
  });

  for (const [playerId, bet] of state.bets) {
    if (bet.cashedAtCents == null) {
      sendToPlayer(playerId, { type: 'betLost', amountCents: bet.amountCents });
    }
  }

  console.log(`[round ${state.roundId}] crashed at ${(state.crashCents / 100).toFixed(2)}x — seed ${state.serverSeed}`);

  state.nextTimer = setTimeout(beginBetting, CFG.pauseMs);
}

// ------------------------------------------------------------------ betting

function settleCashout(playerId, mCents, automatic) {
  const bet = state.bets.get(playerId);
  if (!bet || bet.cashedAtCents != null) return;
  const player = players.get(playerId);
  if (!player) return;

  bet.cashedAtCents = mCents;
  bet.payoutCents = Math.floor((bet.amountCents * mCents) / 100);
  player.balanceCents += bet.payoutCents;

  sendToPlayer(playerId, {
    type: 'cashoutOk',
    roundId: state.roundId,
    multiplierCents: mCents,
    amountCents: bet.amountCents,
    payoutCents: bet.payoutCents,
    profitCents: bet.payoutCents - bet.amountCents,
    balanceCents: player.balanceCents,
    automatic: Boolean(automatic),
  });
  broadcast({ type: 'bets', roundId: state.roundId, ...betsSummary() });
}

function handleBet(player, msg) {
  const reject = (reason) => sendToPlayer(player.id, { type: 'rejected', action: 'bet', reason });

  if (state.phase !== 'betting') return reject('وقت الرهان سالا. تسنى الجولة الجاية.');
  if (state.bets.has(player.id)) return reject('عندك رهان فهاد الجولة.');

  const points = Number(msg.amountPoints);
  if (!Number.isFinite(points) || points <= 0) return reject('مبلغ الرهان ماشي صحيح.');

  const amountCents = Math.round(points * 100);
  if (amountCents < CFG.minBetCents) return reject('أقل رهان هو 10 نقاط.');
  if (amountCents > CFG.maxBetCents) return reject('أقصى رهان هو 1000 نقطة.');
  if (player.balanceCents < amountCents) return reject('رصيدك ما كافيش.');

  let autoCashoutCents = null;
  if (msg.autoCashout != null && msg.autoCashout !== '') {
    const auto = Number(msg.autoCashout);
    if (!Number.isFinite(auto)) return reject('السحب التلقائي ماشي صحيح.');
    autoCashoutCents = Math.round(auto * 100);
    if (autoCashoutCents < CFG.minAutoCashoutCents) return reject('السحب التلقائي لازم يكون 1.01x على الأقل.');
    if (autoCashoutCents > CFG.maxAutoCashoutCents) return reject('السحب التلقائي كبير بزاف.');
  }

  player.balanceCents -= amountCents;
  const bet = {
    amountCents,
    autoCashoutCents,
    cashedAtCents: null,
    payoutCents: 0,
    placedAt: Date.now(),
  };
  state.bets.set(player.id, bet);

  sendToPlayer(player.id, {
    type: 'betAccepted',
    roundId: state.roundId,
    amountCents,
    autoCashoutCents,
    balanceCents: player.balanceCents,
  });
  broadcast({ type: 'bets', roundId: state.roundId, ...betsSummary() });
}

function handleCashout(player) {
  const reject = (reason) => sendToPlayer(player.id, { type: 'rejected', action: 'cashout', reason });

  if (state.phase !== 'running') return reject('ما كايناش جولة جارية.');
  const bet = state.bets.get(player.id);
  if (!bet) return reject('ما عندكش رهان فهاد الجولة.');
  if (bet.cashedAtCents != null) return reject('سحبت من قبل.');

  const mCents = multiplierCentsAt(Date.now() - state.startedAt);
  if (mCents >= state.crashCents) {
    // The round is already over: settle it, then tell this player they were late.
    doCrash();
    return reject('فات الوقت، طارت.');
  }
  settleCashout(player.id, mCents, false);
}

// ------------------------------------------------------------------ http

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

const server = http.createServer((req, res) => {
  let pathname = '/';
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch (e) {
    res.writeHead(400).end('bad request');
    return;
  }

  if (pathname === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }

  if (pathname === '/api/rounds') {
    const body = JSON.stringify({
      current: roundView(),
      history: state.history.map((r) => ({
        roundId: r.roundId,
        serverSeed: r.serverSeed,
        serverSeedHash: r.serverSeedHash,
        crashCents: r.crashCents,
        finishedAt: r.finishedAt,
      })),
      config: CFG,
    });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
    return;
  }

  const rel = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== path.join(PUBLIC_DIR, 'index.html')) {
    res.writeHead(403).end('forbidden');
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('404');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(data);
  });
});

// ------------------------------------------------------------------ websocket

const wss = new WebSocketServer({ server, maxPayload: 8 * 1024 });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.playerId = null;
  ws.msgCount = 0;
  ws.msgWindowStart = Date.now();

  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    // Cheap flood guard: 60 messages per second per socket is plenty.
    const t = Date.now();
    if (t - ws.msgWindowStart > 1000) { ws.msgWindowStart = t; ws.msgCount = 0; }
    ws.msgCount += 1;
    if (ws.msgCount > 60) { ws.close(1008, 'too many messages'); return; }

    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (e) {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'hello') {
      const id = typeof msg.playerId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(msg.playerId)
        ? msg.playerId
        : crypto.randomBytes(9).toString('base64url');

      if (ws.playerId && ws.playerId !== id) {
        const old = players.get(ws.playerId);
        if (old) old.sockets.delete(ws);
      }
      ws.playerId = id;
      const player = getOrCreatePlayer(id);
      player.sockets.add(ws);
      send(ws, snapshotFor(player, ws));
      return;
    }

    if (!ws.playerId) return;
    const player = players.get(ws.playerId);
    if (!player) return;

    if (msg.type === 'bet') handleBet(player, msg);
    else if (msg.type === 'cashout') handleCashout(player);
  });

  ws.on('close', () => {
    if (ws.playerId) {
      const p = players.get(ws.playerId);
      if (p) p.sockets.delete(ws);
    }
  });

  ws.on('error', () => {});
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) { /* ignore */ }
  }
}, 30000);

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`Crash (points only) listening on http://${HOST}:${PORT}`);
    beginBetting();
  });

  process.on('SIGINT', () => {
    clearTimers();
    clearInterval(heartbeat);
    wss.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500);
  });
}

module.exports = { crashCentsForRound, multiplierCentsAt, CFG };
