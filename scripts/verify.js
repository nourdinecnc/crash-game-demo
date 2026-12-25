#!/usr/bin/env node
'use strict';

/**
 * Independent crash-point verifier.
 *
 * Recomputes a finished round's crash point from the revealed server seed,
 * using a different implementation path than the server (floating point for
 * the mapping, BigInt for the exact floor) so a match is meaningful.
 *
 *   node scripts/verify.js --seed <64 hex> --round <n> [--expect-hash <hex>] [--expect-crash 2.35]
 *   node scripts/verify.js --url http://localhost:3000 --round <n>
 *   node scripts/verify.js --url http://localhost:3000 --all
 */

const crypto = require('crypto');

const MAX_MULTIPLIER_CENTS = 500000; // 5000.00x, same cap as the server

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return i === -1 ? fallback : process.argv[i + 1];
}
const has = (name) => process.argv.includes('--' + name);

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The published formula, done in floats. */
function viaFloat(serverSeed, roundId) {
  const hmacHex = crypto.createHmac('sha256', serverSeed).update(String(roundId), 'utf8').digest('hex');
  const int52 = parseInt(hmacHex.slice(0, 13), 16); // 52 bits: exact in a double
  const u = int52 / Math.pow(2, 52);
  const x = 0.99 / (1 - u);
  let cents = Math.floor(x * 100);
  if (!Number.isFinite(cents) || cents < 100) cents = 100;
  if (cents > MAX_MULTIPLIER_CENTS) cents = MAX_MULTIPLIER_CENTS;
  return { hmacHex, int52, u, x, cents };
}

/** The same formula in exact integer arithmetic. */
function viaInteger(serverSeed, roundId) {
  const hmacHex = crypto.createHmac('sha256', serverSeed).update(String(roundId), 'utf8').digest('hex');
  const int52 = BigInt('0x' + hmacHex.slice(0, 13));
  const denom = (1n << 52n) - int52; // 2^52 * (1 - u)
  let cents = (99n << 52n) / denom;  // floor(0.99 * 100 / (1 - u))
  if (cents < 100n) cents = 100n;
  if (cents > BigInt(MAX_MULTIPLIER_CENTS)) cents = BigInt(MAX_MULTIPLIER_CENTS);
  return Number(cents);
}

function verifyOne(serverSeed, roundId, expectHash, expectCrashCents) {
  const f = viaFloat(serverSeed, roundId);
  const iCents = viaInteger(serverSeed, roundId);
  const hash = sha256Hex(serverSeed);

  console.log('');
  console.log('round ' + roundId);
  console.log('  server seed            ' + serverSeed);
  console.log('  SHA-256(server seed)   ' + hash);
  if (expectHash) {
    console.log('  hash published earlier ' + expectHash + (hash === expectHash ? '   [match]' : '   [MISMATCH]'));
  }
  console.log('  HMAC-SHA256(seed, id)  ' + f.hmacHex);
  console.log('  first 52 bits          ' + f.hmacHex.slice(0, 13) + '  (' + f.int52 + ')');
  console.log('  u = int52 / 2^52       ' + f.u.toFixed(17));
  console.log('  0.99 / (1 - u)         ' + f.x.toFixed(6));
  console.log('  crash (float path)     ' + (f.cents / 100).toFixed(2) + 'x');
  console.log('  crash (integer path)   ' + (iCents / 100).toFixed(2) + 'x' + (f.cents === iCents ? '   [agree]' : '   [DISAGREE]'));
  if (expectCrashCents != null) {
    console.log('  crash recorded by game ' + (expectCrashCents / 100).toFixed(2) + 'x' +
      (iCents === expectCrashCents ? '   [match]' : '   [MISMATCH]'));
  }

  const ok = f.cents === iCents &&
    (expectHash == null || hash === expectHash) &&
    (expectCrashCents == null || iCents === expectCrashCents);
  console.log('  verdict                ' + (ok ? 'OK' : 'FAILED'));
  return ok;
}

async function fetchRounds(url) {
  const res = await fetch(url.replace(/\/$/, '') + '/api/rounds');
  if (!res.ok) throw new Error('HTTP ' + res.status + ' from ' + url);
  return res.json();
}

(async function main() {
  const url = arg('url', null);
  const seed = arg('seed', null);
  const roundArg = arg('round', null);
  const expectHash = arg('expect-hash', null);
  const expectCrash = arg('expect-crash', null);
  const expectCrashCents = expectCrash != null ? Math.round(Number(expectCrash) * 100) : null;

  if (url) {
    const data = await fetchRounds(url);
    const rounds = has('all') ? data.history : data.history.filter((r) => String(r.roundId) === String(roundArg));
    if (!rounds.length) {
      console.log('no finished round ' + (roundArg || '') + ' in the server history');
      process.exitCode = 1;
      return;
    }
    let allOk = true;
    for (const r of rounds) {
      allOk = verifyOne(r.serverSeed, r.roundId, r.serverSeedHash, r.crashCents) && allOk;
    }
    process.exitCode = allOk ? 0 : 1;
    return;
  }

  if (!seed || !roundArg) {
    console.log('usage: node scripts/verify.js --seed <hex> --round <n> [--expect-hash <hex>] [--expect-crash <x>]');
    console.log('       node scripts/verify.js --url http://localhost:3000 --round <n>');
    console.log('       node scripts/verify.js --url http://localhost:3000 --all');
    process.exitCode = 2;
    return;
  }

  const ok = verifyOne(seed, Number(roundArg), expectHash, expectCrashCents);
  process.exitCode = ok ? 0 : 1;
})().catch((err) => {
  console.error(err.message || err);
  process.exitCode = 1;
});
