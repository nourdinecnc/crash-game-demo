#!/usr/bin/env node
'use strict';

/**
 * Drives a headless Chrome over the DevTools protocol at phone size, plays one
 * round (bet, cash out), saves screenshots, and then checks that what the page
 * shows matches the server's own record for that round.
 *
 * Requires: the game server running, and Chrome started with
 *   google-chrome --headless=new --remote-debugging-port=9222 --no-sandbox \
 *                 --user-data-dir=/tmp/chrome-crash about:blank
 *
 *   node scripts/screenshot.js [outDir]
 */

const fs = require('fs');
const path = require('path');

const CDP_PORT = Number(process.env.CDP_PORT || 9222);
const APP_URL = process.env.APP_URL || 'http://127.0.0.1:3000/';
const OUT_DIR = process.argv[2] || '/workspace/crash-game/screenshots';
const MAX_ROUNDS = 4;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let ws;
let nextId = 0;
const pending = new Map();

function cdp(method, params) {
  const id = ++nextId;
  ws.send(JSON.stringify({ id, method, params: params || {} }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

async function evalJs(expression) {
  const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    throw new Error('page eval failed: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description));
  }
  return r.result.value;
}

async function waitValue(expression, label, timeoutMs) {
  const limit = timeoutMs || 40000;
  const started = Date.now();
  while (Date.now() - started < limit) {
    const v = await evalJs(expression);
    if (v) return v;
    await sleep(120);
  }
  throw new Error('timeout waiting for: ' + label);
}

async function shot(name) {
  const r = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const file = path.join(OUT_DIR, name);
  fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  console.log('  saved ' + file);
  return file;
}

const state = () => `(() => {
  const g = (id) => document.getElementById(id);
  return {
    phase: (g('stage').className || '').replace('stage', '').trim(),
    round: g('stage').dataset.round,
    mult: g('mult').textContent.trim(),
    balance: g('balance').textContent.trim(),
    action: g('action').textContent.trim(),
    phaseText: g('phaseText').textContent.trim(),
    hash: g('hash').textContent.trim(),
    history: Array.from(document.querySelectorAll('#history .chip')).map(c => c.textContent),
    toast: g('toast').textContent.trim(),
  };
})()`;

// resolves to 'run' once the multiplier passed 1.25x, or 'crash' if the round ended first
const roundOutcome = () => `(() => {
  const st = document.getElementById('stage').className;
  if (st.includes('crashed')) return 'crash';
  const m = parseFloat(document.getElementById('mult').textContent);
  if (st.includes('running') && m >= 1.25) return 'run';
  return '';
})()`;

(async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const target = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: 'PUT' })).json();
  ws = new WebSocket(target.webSocketDebuggerUrl);

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      console.log('  PAGE ERROR: ' + JSON.stringify(msg.params.exceptionDetails.text));
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      console.log('  PAGE CONSOLE ERROR: ' + JSON.stringify(msg.params.args.map((a) => a.value)));
    }
  });

  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });

  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

  console.log('opening ' + APP_URL + ' at 390x844 (phone)');
  await cdp('Page.navigate', { url: APP_URL });
  await sleep(1600);
  await waitValue(`!document.getElementById('hash').textContent.includes('—')`, 'round hash published', 10000);
  console.log('  state: ' + JSON.stringify(await evalJs(state())));

  // ---- play one round: bet, wait past 1.25x, cash out. Retry if the round dies early.
  let played = null;
  for (let attempt = 0; attempt < MAX_ROUNDS && !played; attempt++) {
    await waitValue(`document.getElementById('stage').className.includes('betting')`, 'betting window', 20000);
    await evalJs(`document.getElementById('amount').value = '100'; document.getElementById('action').click(); 'ok'`);
    await waitValue(`document.getElementById('action').textContent.includes('رهان مسجل')`, 'bet accepted', 10000);
    const betState = await evalJs(state());
    console.log('  bet placed in round #' + betState.round + ': ' + JSON.stringify(betState));

    const outcome = await waitValue(roundOutcome(), '1.25x or crash', 90000);
    if (outcome === 'crash') {
      const dead = await evalJs(state());
      console.log('  round #' + dead.round + ' crashed at ' + dead.mult + ' before 1.25x — betting again next round');
      continue;
    }

    const mid = await evalJs(state());
    console.log('  mid round: ' + JSON.stringify(mid));
    await shot('01-running-phone.png');

    await evalJs(`document.getElementById('action').click(); 'ok'`);
    const ok = await waitValue(
      `(() => {
        const t = document.getElementById('toast');
        if (t.className.includes('show') && t.textContent.includes('سحبت')) return t.textContent;
        if (document.getElementById('stage').className.includes('crashed')) return 'late';
        return '';
      })()`,
      'cash-out',
      20000
    );
    if (ok === 'late') {
      console.log('  cash-out arrived after the crash — betting again next round');
      continue;
    }
    await sleep(250);
    const after = await evalJs(state());
    console.log('  after cash-out: ' + JSON.stringify(after));
    await shot('02-cashed-out-phone.png');
    played = after;
  }
  if (!played) throw new Error('could not complete a round in ' + MAX_ROUNDS + ' attempts');

  // ---- let the round crash, screenshot the reveal
  await waitValue(`document.getElementById('stage').className.includes('crashed')`, 'crash', 90000);
  // let the colour transition settle and the toast fade so the history row is visible
  await waitValue(`!document.getElementById('toast').className.includes('show')`, 'toast to fade', 4000).catch(() => {});
  await sleep(500);
  const crashed = await evalJs(state());
  console.log('  crashed: ' + JSON.stringify(crashed));
  await shot('03-crashed-phone.png');

  // ---- what the page shows must match the server's own record
  const api = await (await fetch(APP_URL.replace(/\/$/, '') + '/api/rounds')).json();
  const rec = (api.history || []).find((r) => String(r.roundId) === String(crashed.round));
  if (!rec) {
    console.log('  AUDIT: round ' + crashed.round + ' not found in /api/rounds');
    process.exitCode = 1;
  } else {
    const domSeed = await evalJs(`document.getElementById('seed').textContent.trim()`);
    const fair = require('../public/fair.js');
    const recomputed = fair.crashCentsFromSeed(rec.serverSeed, rec.roundId, api.config.maxMultiplierCents).cents;
    const checks = [
      ['page hash == server record', crashed.hash === rec.serverSeedHash, crashed.hash],
      ['page seed == server record', domSeed === rec.serverSeed, domSeed.slice(0, 16) + '…'],
      ['page crash == server record', Math.round(parseFloat(crashed.mult) * 100) === rec.crashCents, crashed.mult + ' vs ' + rec.crashCents / 100 + 'x'],
      ['SHA-256(seed) == published hash', fair.sha256Hex(rec.serverSeed) === rec.serverSeedHash, rec.serverSeedHash],
      ['recomputed crash == recorded crash', recomputed === rec.crashCents, recomputed / 100 + 'x'],
    ];
    for (const [label, pass, detail] of checks) {
      console.log('  ' + (pass ? 'ok   ' : 'FAIL ') + label + '  (' + detail + ')');
      if (!pass) process.exitCode = 1;
    }
  }

  // ---- verify that round inside the page
  await sleep(300);
  const chips = await evalJs(`document.querySelectorAll('#history .chip').length`);
  if (chips > 0) {
    await evalJs(`document.querySelector('#history .chip').click(); 'ok'`);
    await sleep(300);
    await evalJs(`document.getElementById('vOut').scrollIntoView({block: 'center'}); 'ok'`);
    await sleep(400);
    const verdict = await evalJs(`Array.from(document.querySelectorAll('#vOut .vrow')).map(r => r.textContent)`);
    console.log('  verification panel: ' + JSON.stringify(verdict));
    await shot('04-verification-phone.png');
  }

  ws.close();
  console.log('done');
  process.exit(process.exitCode || 0);
})().catch((err) => {
  console.error('SCREENSHOT SCRIPT FAILED: ' + (err.message || err));
  process.exit(1);
});
