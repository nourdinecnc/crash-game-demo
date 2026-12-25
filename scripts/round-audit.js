#!/usr/bin/env node
'use strict';

/**
 * Connects as a spectator and audits every finished round it sees:
 *   - SHA-256(revealed seed) must equal the hash published before betting
 *   - crash point recomputed from the seed must equal the one the round ended on
 *
 *   node scripts/round-audit.js [rounds=4]
 */

const crypto = require('crypto');
const WebSocket = require('ws');

const URL = process.env.URL || 'ws://127.0.0.1:3000';
const WANT = Number(process.argv[2] || 4);

function sha256Hex(t) {
  return crypto.createHash('sha256').update(t, 'utf8').digest('hex');
}

function crashCents(seed, roundId) {
  const h = crypto.createHmac('sha256', seed).update(String(roundId), 'utf8').digest('hex');
  const int52 = BigInt('0x' + h.slice(0, 13));
  const denom = (1n << 52n) - int52;
  let c = (99n << 52n) / denom;
  if (c < 100n) c = 100n;
  if (c > 500000n) c = 500000n;
  return Number(c);
}

const ws = new WebSocket(URL);
let seen = 0;
const published = new Map(); // roundId -> hash announced before betting closed
let failed = 0;

ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', playerId: 'audit' + Date.now().toString(36) })));

ws.on('message', (raw) => {
  const m = JSON.parse(raw.toString());

  if (m.type === 'state' && m.round && m.round.serverSeedHash) published.set(m.round.roundId, m.round.serverSeedHash);
  if (m.type === 'phase' && m.phase === 'betting') published.set(m.roundId, m.serverSeedHash);

  if (m.type === 'crashed') {
    seen += 1;
    const hashAtBetting = published.get(m.roundId);
    const hashOfSeed = sha256Hex(m.serverSeed);
    const recomputed = crashCents(m.serverSeed, m.roundId);
    const okHash = hashAtBetting === hashOfSeed && hashOfSeed === m.serverSeedHash;
    const okCrash = recomputed === m.crashCents;
    if (!okHash || !okCrash) failed += 1;

    console.log('round ' + m.roundId);
    console.log('  hash announced at betting  ' + hashAtBetting);
    console.log('  hash from revealed seed    ' + hashOfSeed + (okHash ? '   [match]' : '   [MISMATCH]'));
    console.log('  crash recomputed           ' + (recomputed / 100).toFixed(2) + 'x');
    console.log('  crash the round ended on   ' + (m.crashCents / 100).toFixed(2) + 'x' + (okCrash ? '   [match]' : '   [MISMATCH]'));
    console.log('  seed                       ' + m.serverSeed);
    console.log('');

    if (seen >= WANT) {
      console.log(failed === 0 ? 'all ' + seen + ' rounds audited clean' : failed + ' of ' + seen + ' rounds FAILED');
      ws.close();
      process.exit(failed === 0 ? 0 : 1);
    }
  }
});

setTimeout(() => {
  console.log('timed out after auditing ' + seen + ' rounds, ' + failed + ' failures');
  process.exit(2);
}, 180000);
