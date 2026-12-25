#!/usr/bin/env node
'use strict';

/**
 * Proves that two different players see the same shared round: same round id,
 * same published hash, same ticks, same crash point and same revealed seed.
 *
 *   node scripts/multi-client-check.js
 */

const WebSocket = require('ws');

const URL = process.env.URL || 'ws://127.0.0.1:3000';

function connect(name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(URL);
    const log = { name, rounds: [], ticks: 0, state: null, hash: null };
    ws.on('open', () =>
      ws.send(JSON.stringify({ type: 'hello', playerId: 'mc' + name + Date.now().toString(36) + Math.floor(Math.random() * 1e4) }))
    );
    ws.on('error', reject);
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === 'state') {
        log.state = m;
        if (m.round.serverSeedHash) log.hash = m.round.serverSeedHash;
        resolve({ ws, log });
      }
      if (m.type === 'phase' && m.phase === 'betting') log.hash = m.serverSeedHash;
      if (m.type === 'tick') log.ticks += 1;
      if (m.type === 'crashed') log.rounds.push({ roundId: m.roundId, crashCents: m.crashCents, seed: m.serverSeed });
    });
  });
}

const waitBetting = (c) =>
  new Promise((res) => {
    const onMsg = (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === 'phase' && m.phase === 'betting') {
        c.ws.off('message', onMsg);
        res(m.roundId);
      }
    };
    c.ws.on('message', onMsg);
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function playRound(a, b) {
  await Promise.all([waitBetting(a), waitBetting(b)]);
  const before = [a.log.rounds.length, b.log.rounds.length];
  a.ws.send(JSON.stringify({ type: 'bet', amountPoints: 25 }));
  b.ws.send(JSON.stringify({ type: 'bet', amountPoints: 25 }));

  const started = Date.now();
  while (Date.now() - started < 90000) {
    if (a.log.rounds.length > before[0] && b.log.rounds.length > before[1]) {
      return {
        a: a.log.rounds[a.log.rounds.length - 1],
        b: b.log.rounds[b.log.rounds.length - 1],
        hashA: a.log.hash,
        hashB: b.log.hash,
      };
    }
    await sleep(150);
  }
  throw new Error('no crash seen in 90s');
}

(async function main() {
  const a = await connect('a');
  const b = await connect('b');
  console.log('two players connected: a and b');

  // an instant 1.00x round has no ticks to compare, so skip those
  let round = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await playRound(a, b);
    console.log('played round #' + r.a.roundId + ': crashed at ' + r.a.crashCents / 100 + 'x');
    if (r.a.crashCents !== 100) { round = r; break; }
    console.log('  instant 1.00x round (no ticks) — taking another round to compare');
  }
  if (!round) throw new Error('only instant rounds came up, rerun');

  const checks = [
    ['same round id', round.a.roundId === round.b.roundId, round.a.roundId + ' / ' + round.b.roundId],
    ['same published hash', round.hashA === round.hashB, round.hashA],
    ['same crash point', round.a.crashCents === round.b.crashCents, round.a.crashCents / 100 + 'x / ' + round.b.crashCents / 100 + 'x'],
    ['same revealed seed', round.a.seed === round.b.seed, round.a.seed.slice(0, 16) + '…'],
    ['both received ticks', a.log.ticks > 0 && b.log.ticks > 0, a.log.ticks + ' / ' + b.log.ticks + ' ticks'],
    ['tick counts within 2', Math.abs(a.log.ticks - b.log.ticks) <= 2, a.log.ticks + ' vs ' + b.log.ticks],
  ];

  let ok = true;
  for (const [label, pass, detail] of checks) {
    if (!pass) ok = false;
    console.log((pass ? 'ok   ' : 'FAIL ') + label + '  (' + detail + ')');
  }

  a.ws.close();
  b.ws.close();
  console.log('');
  console.log(ok ? 'both players saw the same round' : 'MISMATCH between players');
  process.exit(ok ? 0 : 1);
})().catch((err) => {
  console.error('failed: ' + (err.message || err));
  process.exit(1);
});
