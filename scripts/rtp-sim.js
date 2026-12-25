#!/usr/bin/env node
'use strict';

/**
 * Monte-Carlo check of the crash distribution.
 *
 * The formula claims P(crash >= m) = 0.99 / m, so a player who always cashes
 * out at m keeps 99% of what they stake, whatever m is. This simulates many
 * rounds with real random seeds and prints what actually came out.
 *
 *   node scripts/rtp-sim.js [rounds]
 */

const crypto = require('crypto');

const ROUNDS = Number(process.argv[2] || 200000);
const MAX_MULTIPLIER_CENTS = 500000;

function crashCentsForRound(serverSeed, roundId) {
  const hmacHex = crypto.createHmac('sha256', serverSeed).update(String(roundId), 'utf8').digest('hex');
  const int52 = BigInt('0x' + hmacHex.slice(0, 13));
  const denom = (1n << 52n) - int52;
  let cents = (99n << 52n) / denom;
  if (cents < 100n) cents = 100n;
  if (cents > BigInt(MAX_MULTIPLIER_CENTS)) cents = BigInt(MAX_MULTIPLIER_CENTS);
  return Number(cents);
}

const targets = [110, 120, 150, 200, 300, 500, 1000, 10000]; // in cents (1.10x ... 100.00x)
const hits = new Map(targets.map((t) => [t, 0]));
const counts = new Map();
let instant = 0;
let min = Infinity;
let max = 0;

const started = Date.now();
for (let i = 1; i <= ROUNDS; i++) {
  const seed = crypto.randomBytes(32).toString('hex');
  const cents = crashCentsForRound(seed, i);
  if (cents === 100) instant += 1;
  if (cents < min) min = cents;
  if (cents > max) max = cents;
  const bucket = Math.min(cents, 100000);
  counts.set(bucket, (counts.get(bucket) || 0) + 1);
  for (const t of targets) if (cents >= t) hits.set(t, hits.get(t) + 1);
}
const ms = Date.now() - started;

const pad = (s, n) => String(s).padStart(n, ' ');
const pct = (x) => (x * 100).toFixed(3) + '%';

console.log('');
console.log('rounds simulated: ' + ROUNDS + '  (' + ms + ' ms)');
console.log('crash range: ' + (min / 100).toFixed(2) + 'x .. ' + (max / 100).toFixed(2) + 'x');
console.log('instant crashes at 1.00x: ' + instant + '  (' + pct(instant / ROUNDS) + ', theory 1.980% = 1 - 0.99/1.01)');
console.log('');
console.log(pad('cash out at', 12) + pad('hit rate', 12) + pad('theory 0.99/m', 15) + pad('RTP', 11) + pad('theory RTP', 12));
console.log('-'.repeat(62));

let worst = 0;
for (const t of targets) {
  const m = t / 100;
  const share = hits.get(t) / ROUNDS;
  const theory = 0.99 / m;
  const rtp = m * share;
  worst = Math.max(worst, Math.abs(rtp - 0.99));
  console.log(
    pad(m.toFixed(2) + 'x', 12) +
    pad(pct(share), 12) +
    pad(pct(theory), 15) +
    pad(pct(rtp), 11) +
    pad('99.000%', 12)
  );
}

console.log('-'.repeat(62));
console.log('largest RTP deviation from 99.000%: ' + (worst * 100).toFixed(3) + ' points');
console.log('house edge: ' + (100 - 99).toFixed(2) + '% (by design, before the 5000x cap)');
