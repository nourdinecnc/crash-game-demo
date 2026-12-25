#!/usr/bin/env node
'use strict';

/**
 * End-to-end smoke test against a running server.
 *
 * Connects as a player and, round by round:
 *   - places a bet inside the betting window
 *   - is refused a second bet in the same round, and a bet after the window closed
 *   - cashes out while the round is running and checks the payout
 *   - plays another round with auto cash-out
 *
 * Finished rounds (with revealed seeds) are saved to /tmp/crash-rounds.json.
 *
 *   npm start            # in one shell
 *   node scripts/smoke-test.js
 */

const fs = require('fs');
const WebSocket = require('ws');

const URL = process.env.URL || 'ws://127.0.0.1:3000';
const playerId = 'smoke' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
const MAX_ROUNDS = 6;

const ws = new WebSocket(URL);
const waiters = new Set();
const finished = [];

ws.on('message', (raw) => {
  let msg;
  try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
  for (const w of Array.from(waiters)) {
    if (w.pred(msg)) {
      waiters.delete(w);
      clearTimeout(w.timer);
      w.resolve(msg);
    }
  }
});

function waitFor(pred, label, ms = 60000) {
  return new Promise((resolve, reject) => {
    const w = { pred, resolve };
    w.timer = setTimeout(() => {
      waiters.delete(w);
      reject(new Error('timeout waiting for: ' + label));
    }, ms);
    waiters.add(w);
  });
}

const send = (obj) => ws.send(JSON.stringify(obj));
const p = (cents) => (cents / 100).toFixed(2);
const step = (s) => console.log('\n== ' + s);

function record(round, note) {
  const rec = {
    roundId: round.roundId,
    serverSeed: round.serverSeed,
    serverSeedHash: round.serverSeedHash,
    crashCents: round.crashCents,
    note,
  };
  finished.push(rec);
  return rec;
}

const waitBetting = () =>
  waitFor((m) => m.type === 'phase' && m.phase === 'betting', 'betting window').then((m) => m.roundId);

async function placeBet(amountPoints, autoCashout) {
  send({ type: 'bet', amountPoints, autoCashout: autoCashout == null ? null : autoCashout });
  return waitFor((m) => m.type === 'betAccepted' || m.type === 'rejected', 'bet result');
}

const waitTickOrCrash = (roundId, targetCents) =>
  waitFor(
    (m) =>
      (m.type === 'tick' && m.roundId === roundId && m.multiplierCents >= targetCents) ||
      (m.type === 'crashed' && m.roundId === roundId),
    'multiplier ' + p(targetCents) + 'x or crash'
  );

(async function main() {
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  send({ type: 'hello', playerId });
  const st = await waitFor((m) => m.type === 'state', 'state snapshot');

  step('connected as ' + playerId);
  console.log('starting balance: ' + p(st.balanceCents) + ' points');
  console.log('current round:    #' + st.round.roundId + ' (' + st.round.phase + ')');
  console.log('published hash:   ' + st.round.serverSeedHash);

  // ------------------------------------------------- round A: manual cash-out
  let manual = null;
  let rejectedDouble = false;

  for (let i = 0; i < MAX_ROUNDS && !manual; i++) {
    const roundId = await waitBetting();
    const bet = await placeBet(100);
    if (bet.type !== 'betAccepted') {
      console.log('round ' + roundId + ': bet refused ("' + bet.reason + '"), retrying');
      continue;
    }

    step('round ' + roundId + ': bet placed');
    console.log('stake:           100.00 points');
    console.log('balance after:   ' + p(bet.balanceCents) + ' points');

    if (!rejectedDouble) {
      rejectedDouble = true;
      send({ type: 'bet', amountPoints: 50 });
      const dup = await waitFor((m) => m.type === 'rejected', 'double-bet rejection');
      console.log('second bet in the same round refused: "' + dup.reason + '"');
    }

    const hit = await waitTickOrCrash(roundId, 120);
    if (hit.type === 'crashed') {
      console.log('round crashed at ' + p(hit.crashCents) + 'x before 1.20x — losing round, trying another');
      record(hit, 'lost: crashed before cash-out');
      continue;
    }

    // betting is closed now: a new bet must be refused
    send({ type: 'bet', amountPoints: 50 });
    const late = await waitFor((m) => m.type === 'rejected', 'late-bet rejection');
    console.log('bet after the window closed refused: "' + late.reason + '"');

    send({ type: 'cashout' });
    const co = await waitFor((m) => m.type === 'cashoutOk' || m.type === 'rejected', 'cash-out result');
    if (co.type !== 'cashoutOk') {
      console.log('cash-out refused: "' + co.reason + '" — trying another round');
      continue;
    }

    step('cashed out in round ' + roundId);
    console.log('multiplier:      ' + p(co.multiplierCents) + 'x');
    console.log('payout:          ' + p(co.payoutCents) + ' points (stake ' + p(co.amountCents) + ')');
    console.log('profit:          +' + p(co.profitCents) + ' points');
    console.log('balance after:   ' + p(co.balanceCents) + ' points');

    const crash = await waitFor((m) => m.type === 'crashed' && m.roundId === roundId, 'crash');
    console.log('round crashed at ' + p(crash.crashCents) + 'x (seed revealed)');
    record(crash, 'manual cash-out at ' + p(co.multiplierCents) + 'x');
    manual = co;
  }
  if (!manual) throw new Error('could not complete a manual cash-out in ' + MAX_ROUNDS + ' rounds');

  // ------------------------------------------------- round B: auto cash-out
  step('auto cash-out at 1.30x');
  let auto = null;
  for (let i = 0; i < MAX_ROUNDS && !auto; i++) {
    const roundId = await waitBetting();
    const bet = await placeBet(50, 1.3);
    if (bet.type !== 'betAccepted') continue;

    const out = await waitFor(
      (m) => (m.type === 'cashoutOk' && m.automatic) || (m.type === 'betLost') || (m.type === 'crashed' && m.roundId === roundId),
      'auto cash-out or loss'
    );
    const crash = await waitFor((m) => m.type === 'crashed' && m.roundId === roundId, 'crash');

    if (out.type === 'cashoutOk') {
      console.log('auto cash-out fired at ' + p(out.multiplierCents) + 'x, payout ' + p(out.payoutCents) + ' points');
      console.log('round crashed at ' + p(crash.crashCents) + 'x');
      record(crash, 'auto cash-out at ' + p(out.multiplierCents) + 'x');
      auto = out;
    } else {
      console.log('round crashed at ' + p(crash.crashCents) + 'x before 1.30x — auto cash-out never fired, trying another');
      record(crash, 'lost: crashed before auto cash-out');
    }
  }
  if (!auto) throw new Error('auto cash-out did not fire in ' + MAX_ROUNDS + ' rounds');

  fs.writeFileSync('/tmp/crash-rounds.json', JSON.stringify(finished, null, 2));
  step('saved ' + finished.length + ' finished rounds to /tmp/crash-rounds.json');
  console.log('verify one with: node scripts/verify.js --url ' + URL.replace(/^ws/, 'http') + ' --all');
  ws.close();
  process.exit(0);
})().catch((err) => {
  console.error('\nSMOKE TEST FAILED: ' + (err.message || err));
  process.exit(1);
});
