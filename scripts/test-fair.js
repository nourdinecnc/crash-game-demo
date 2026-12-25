#!/usr/bin/env node
'use strict';

/**
 * Checks public/fair.js (the browser verifier) against Node's crypto, so the
 * number a player sees in the page is produced by the same maths as the server.
 *
 *   node scripts/test-fair.js
 */

const crypto = require('crypto');
const Fair = require('../public/fair.js');

let failures = 0;
function check(name, got, want) {
  const ok = got === want;
  if (!ok) failures += 1;
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : '\n  got  ' + got + '\n  want ' + want));
}

// SHA-256 known vectors
check('sha256("")', Fair.sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
check('sha256("abc")', Fair.sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
check(
  'sha256(64 chars)',
  Fair.sha256Hex('a'.repeat(64)),
  crypto.createHash('sha256').update('a'.repeat(64)).digest('hex')
);

// HMAC against Node, random keys/messages of assorted lengths
let hmacOk = true;
for (let i = 0; i < 200; i++) {
  const keyLen = 1 + Math.floor(Math.random() * 80); // crosses the 64-byte block size
  const msgLen = Math.floor(Math.random() * 40);
  const key = crypto.randomBytes(keyLen).toString('hex').slice(0, keyLen);
  const msg = crypto.randomBytes(msgLen).toString('hex');
  const want = crypto.createHmac('sha256', key).update(msg, 'utf8').digest('hex');
  const got = Fair.toHex(Fair.hmacSha256(Fair.utf8(key), Fair.utf8(msg)));
  if (got !== want) { hmacOk = false; console.log('  hmac mismatch on key len ' + keyLen); break; }
}
check('hmac-sha256 matches node (200 random cases)', hmacOk, true);

// crash point: browser helper vs the server's integer formula
const server = require('../server.js');
let crashOk = true;
let sample = null;
for (let i = 0; i < 500; i++) {
  const seed = crypto.randomBytes(32).toString('hex');
  const roundId = 1 + Math.floor(Math.random() * 5000);
  const want = server.crashCentsForRound(seed, roundId);
  const got = Fair.crashCentsFromSeed(seed, roundId, server.CFG.maxMultiplierCents).cents;
  if (got !== want) {
    crashOk = false;
    console.log('  crash mismatch round ' + roundId + ': ' + got + ' vs ' + want);
    break;
  }
  if (i === 0) sample = { seed, roundId, cents: want };
}
check('crash point matches server (500 random rounds)', crashOk, true);
if (sample) {
  console.log('     sample: round ' + sample.roundId + ' seed ' + sample.seed.slice(0, 16) + '… -> ' + (sample.cents / 100).toFixed(2) + 'x');
}

console.log('');
console.log(failures === 0 ? 'all checks passed' : failures + ' check(s) failed');
process.exit(failures === 0 ? 0 : 1);
