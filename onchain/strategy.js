/* Strategy Lab: runs entirely in the browser. No wallet, no chain, no network.
   The crash distribution is the deployed contract's own formula:
     u  = a uniform draw in [0,1)            (in the contract: keccak(blockHash, roundId) / 1e18)
     c  = floor(0.97 / (1 - u))              (basis points, the 3% house edge)
     c  = max(c, 10000) and min(c, 1_000_000) (1.00x floor, 100x cap)
   A bet wins only when the cash-out target is strictly below c. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var FLOOR = 10000, CAP = 1000000, EDGE = 0.03, MIN_ROUNDS = 20000;

  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function crashBps(rng) {
    var u = rng();
    if (u >= 1) u = 0.9999999999;
    var c = Math.floor(9700 / (1 - u));
    if (c < FLOOR) c = FLOOR;
    if (c > CAP) c = CAP;
    return c;
  }

  function num(v, d) { var n = Number(v); return isFinite(n) ? n : d; }
  function fmt(n, d) {
    var r = Math.round(n * Math.pow(10, d || 0)) / Math.pow(10, d || 0);
    return r.toLocaleString('en-US', { maximumFractionDigits: d || 0 });
  }
  function pct(x) { return (x * 100).toFixed(x > 0 && x < 0.01 ? 2 : 0) + '%'; }
  function pct1(x) { return (x * 100).toFixed(1) + '%'; }
  function median(a) { var s = a.slice().sort(function (x, y) { return x - y; }); var m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }
  function mean(a) { var t = 0; for (var i = 0; i < a.length; i++) t += a[i]; return t / a.length; }

  function readCfg() {
    var mode = $('tmode').value;
    var onloss = $('onloss').value;
    var cfg = {
      start: Math.max(1, num($('sb').value, 1000)),
      base: Math.max(1, num($('bb').value, 10)),
      mode: mode,
      t: Math.min(100, Math.max(1.01, num($('t1').value, 2))),
      tMin: Math.min(100, Math.max(1.01, num($('t2a').value, 1.5))),
      tMax: Math.min(100, Math.max(1.01, num($('t2b').value, 3))),
      onloss: onloss,
      lmult: Math.max(1, num($('lmult').value, 2)),
      pct: Math.max(0.1, num($('lmult').value, 10)),
      onwin: $('onwin').value,
      wmult: Math.max(1, num($('wmult').value, 1.5)),
      sl: Math.max(0, num($('sl').value, 30)),
      sw: Math.max(0, num($('sw').value, 20)),
      rounds: Math.max(5, Math.min(2000, Math.round(num($('rounds').value, 100)))),
      seed: 0x9E3779B9
    };
    if (cfg.tMax < cfg.tMin) { var t = cfg.tMax; cfg.tMax = cfg.tMin; cfg.tMin = t; }
    return cfg;
  }

  function runSession(cfg, rng, start) {
    var bal = start, bet = Math.min(cfg.base, bal), peak = start, dd = 0, streak = 0, longest = 0;
    var rounds = 0, staked = 0, wins = 0, ruin = false, reason = 'rounds finished';
    var lo = cfg.sl > 0 ? start * (1 - cfg.sl / 100) : -Infinity;
    var hi = cfg.sw > 0 ? start * (1 + cfg.sw / 100) : Infinity;
    while (rounds < cfg.rounds) {
      if (bal < 1) { ruin = true; reason = 'balance gone'; break; }
      if (bet > bal) bet = bal;
      if (bet < 0.000001) { ruin = true; reason = 'balance gone'; break; }
      var targetBps = cfg.mode === 'range'
        ? Math.round((cfg.tMin + rng() * (cfg.tMax - cfg.tMin)) * 10000)
        : Math.round(cfg.t * 10000);
      var c = crashBps(rng);
      var win = targetBps < c;
      staked += bet;
      if (win) {
        bal += bet * (targetBps / 10000 - 1);
        wins++; streak = 0;
        bet = cfg.onwin === 'stepup' ? bet * cfg.wmult : cfg.base;
      } else {
        bal -= bet;
        streak++; if (streak > longest) longest = streak;
        bet = cfg.onloss === 'martingale' ? bet * cfg.lmult
          : cfg.onloss === 'pct' ? bal * cfg.pct / 100
            : cfg.base;
      }
      rounds++;
      if (bal > peak) peak = bal;
      if (peak - bal > dd) dd = peak - bal;
      if (bal <= lo) { reason = 'stop-loss hit'; break; }
      if (bal >= hi) { reason = 'stop-win hit'; break; }
    }
    return { final: bal, staked: staked, rounds: rounds, longest: longest, dd: dd, ruin: ruin, reason: reason, wins: wins };
  }

  function simulate(cfg) {
    var target = Math.max(200, Math.ceil(MIN_ROUNDS / cfg.rounds));
    var rng = mulberry32(cfg.seed);
    var finals = [], stakedArr = [], dds = [];
    var longest = 0, ruinCount = 0, upCount = 0, roundsTotal = 0, i, s;
    // sessions that stop early (stop-win, stop-loss) play fewer rounds, so keep
    // adding sessions until the run really covers 20,000 rounds
    for (i = 0; i < target || roundsTotal < MIN_ROUNDS; i++) {
      if (i > 20000) break;
      s = runSession(cfg, rng, cfg.start);
      finals.push(s.final); stakedArr.push(s.staked); dds.push(s.dd);
      if (s.ruin) ruinCount++;
      if (s.final > cfg.start) upCount++;
      if (s.longest > longest) longest = s.longest;
      roundsTotal += s.rounds;
    }
    var sessions = finals.length;
    return {
      sessions: sessions, roundsTotal: roundsTotal,
      medianFinal: median(finals), meanFinal: mean(finals),
      pUp: upCount / sessions, pRuin: ruinCount / sessions,
      longestStreak: longest, worstDD: Math.max.apply(null, dds), medianDD: median(dds),
      avgStaked: mean(stakedArr)
    };
  }

  function simulateMonth(cfg) {
    var perPath = 30 * cfg.rounds;
    var paths = Math.max(200, Math.min(2000, Math.floor(30000000 / Math.max(1, perPath))));
    var rng = mulberry32(cfg.seed ^ 0x5bf03635);
    var ends = [], up = 0, ruin = 0, i, d, bal, hitRuin;
    for (i = 0; i < paths; i++) {
      bal = cfg.start; hitRuin = false;
      for (d = 0; d < 30; d++) {
        if (bal < 1) { hitRuin = true; break; }
        var s = runSession(cfg, rng, bal);
        bal = s.final;
        if (s.ruin) { hitRuin = true; break; }
      }
      ends.push(bal);
      if (bal > cfg.start) up++;
      if (hitRuin) ruin++;
    }
    ends.sort(function (x, y) { return x - y; });
    return {
      paths: paths, medianEnd: median(ends), meanEnd: mean(ends),
      pUp: up / paths, pRuin: ruin / paths,
      worst: ends[0], best: ends[ends.length - 1],
      p10: ends[Math.floor(paths * 0.1)], p90: ends[Math.floor(paths * 0.9)]
    };
  }

  function targetText(cfg) {
    return cfg.mode === 'range' ? 'cash-out ' + cfg.tMin.toFixed(2) + 'x–' + cfg.tMax.toFixed(2) + 'x' : 'cash-out ' + cfg.t.toFixed(2) + 'x';
  }
  function lossText(cfg) {
    return cfg.onloss === 'martingale' ? 'martingale ×' + cfg.lmult
      : cfg.onloss === 'pct' ? cfg.pct + '% of balance after a loss'
        : 'flat bet';
  }

  function statCell(label, value, cls) {
    return '<div class="stat"><span>' + label + '</span><b class="' + (cls || '') + '">' + value + '</b></div>';
  }

  function render(cfg, r, m) {
    var start = cfg.start;
    var dMed = r.medianFinal - start, dMean = r.meanFinal - start;
    var clsMed = dMed >= 0 ? 'up' : 'down', clsMean = dMean >= 0 ? 'up' : 'down';
    var edgePts = EDGE * 100;   // points lost per 100 points staked
    var expLossSession = EDGE * r.avgStaked;
    var expLossMonth = EDGE * r.avgStaked * 30;

    var head = '<span class="big">' + lossText(cfg) + ', ' + targetText(cfg) + ', ' + cfg.rounds + ' rounds a session:<br>' +
      'median session ' + fmt(r.medianFinal) + ' pts, mean ' + fmt(r.meanFinal) + ' pts, against a ' + fmt(start) + ' pts start.</span>';

    var verdict;
    if (r.meanFinal >= start && r.medianFinal >= start) {
      verdict = 'Both the median and the mean come out above the start, which should not happen with this many rounds. Treat the run as suspect and check the inputs.';
    } else if (r.medianFinal >= start && r.meanFinal < start) {
      verdict = 'This is the trap to name out loud: <b>the median session ends up</b> (' + fmt(r.medianFinal) + ' pts) while <b>the average ends down</b> (' + fmt(r.meanFinal) + ' pts). ' +
        'A strategy that looks profitable in the median but is negative in expectation is not an edge. The good sessions are small and frequent, the bad ones are rare and large.';
    } else {
      verdict = 'Both the median (' + fmt(r.medianFinal) + ' pts) and the mean (' + fmt(r.meanFinal) + ' pts) finish below the ' + fmt(start) + ' pts start. ' +
        'The strategy changes the shape of the variance, not the expectation.';
    }
    verdict += '<br><br><b>House edge: ' + fmt(edgePts, 1) + ' DH per 100 DH staked</b> (assuming 1 point = 1 DH, and points are points). ' +
      'Every 100 points staked come back as 97 on average, whatever the bet pattern. This session stakes ' + fmt(r.avgStaked) + ' pts on average, ' +
      'so its expectation is <b>−' + fmt(expLossSession, 1) + ' pts</b> per session and <b>−' + fmt(expLossMonth, 1) + ' pts</b> over 30 sessions. ' +
      'No staking plan moves that number; it only moves how spread out the outcomes are.';

    $('verdict').innerHTML = head + verdict;

    $('runline').textContent = r.sessions + ' sessions · ' + fmt(r.roundsTotal) + ' rounds simulated (seed ' + cfg.seed + ')';
    $('stats').innerHTML =
      statCell('Median final', fmt(r.medianFinal) + ' pts', clsMed) +
      statCell('Mean final', fmt(r.meanFinal) + ' pts', clsMean) +
      statCell('Ended up', pct(r.pUp)) +
      statCell('Ruin (balance gone)', pct(r.pRuin)) +
      statCell('Longest losing streak', r.longestStreak + ' rounds') +
      statCell('Worst drawdown', fmt(r.worstDD) + ' pts') +
      statCell('Staked per session', fmt(r.avgStaked) + ' pts') +
      statCell('Expected loss / session', '−' + fmt(expLossSession, 1) + ' pts', 'down');

    $('monthline').textContent = m.paths + ' paths of 30 sessions, balance carried overnight';
    $('mstats').innerHTML =
      statCell('Median after 30 days', fmt(m.medianEnd) + ' pts', m.medianEnd >= start ? 'up' : 'down') +
      statCell('Mean after 30 days', fmt(m.meanEnd) + ' pts', m.meanEnd >= start ? 'up' : 'down') +
      statCell('Up after a month', pct(m.pUp)) +
      statCell('Ruin within a month', pct(m.pRuin)) +
      statCell('Bad month (10th pct)', fmt(m.p10) + ' pts') +
      statCell('Good month (90th pct)', fmt(m.p90) + ' pts') +
      statCell('Worst path', fmt(m.worst) + ' pts', 'down') +
      statCell('Best path', fmt(m.best) + ' pts', 'up');

    $('out').classList.remove('hidden');
    window.__lab = { cfg: cfg, session: r, month: m };
  }

  function run() {
    var btn = $('run');
    btn.disabled = true;
    btn.textContent = 'RUNNING…';
    setTimeout(function () {
      try {
        var cfg = readCfg();
        var r = simulate(cfg);
        var m = simulateMonth(cfg);
        render(cfg, r, m);
      } catch (e) {
        $('verdict').innerHTML = '<span class="big">Simulation error: ' + (e && e.message ? e.message : e) + '</span>';
        $('out').classList.remove('hidden');
      }
      btn.disabled = false;
      btn.textContent = 'RUN 20,000 ROUNDS';
    }, 30);
  }

  var PRESETS = {
    flat2: { sb: 1000, bb: 10, tmode: 'fixed', t1: 2, onloss: 'flat', onwin: 'reset', sl: 30, sw: 20, rounds: 100 },
    flat15: { sb: 1000, bb: 10, tmode: 'fixed', t1: 1.5, onloss: 'flat', onwin: 'reset', sl: 30, sw: 20, rounds: 100 },
    mart2: { sb: 1000, bb: 10, tmode: 'fixed', t1: 2, onloss: 'martingale', lmult: 2, onwin: 'reset', sl: 100, sw: 0, rounds: 100 },
    mart12: { sb: 1000, bb: 10, tmode: 'fixed', t1: 1.2, onloss: 'martingale', lmult: 2, onwin: 'reset', sl: 100, sw: 0, rounds: 100 },
    up20: { sb: 1000, bb: 10, tmode: 'fixed', t1: 2, onloss: 'flat', onwin: 'reset', sl: 30, sw: 20, rounds: 300 }
  };

  function applyPreset(key) {
    var p = PRESETS[key]; if (!p) return;
    Object.keys(p).forEach(function (k) { var el = $(k); if (el) el.value = p[k]; });
    syncMode();
    run();
  }

  function syncMode() {
    var range = $('tmode').value === 'range';
    $('fT1').classList.toggle('hidden', range);
    $('fT2a').classList.toggle('hidden', !range);
    $('fT2b').classList.toggle('hidden', !range);
    var ol = $('onloss').value;
    $('lmultLab').textContent = ol === 'pct' ? 'Percent of balance' : ol === 'martingale' ? 'Martingale ×' : 'Unused (flat)';
    $('lmult').disabled = ol === 'flat';
    $('wmult').disabled = $('onwin').value !== 'stepup';
    $('wmultLab').textContent = $('onwin').value === 'stepup' ? 'Step up ×' : 'Unused (reset)';
  }


  /* ---------------------------------------------------------- daily sessions */

  var DKEY = 'crash.lab.daily.v1';

  function pad2(n) { return ('0' + n).slice(-2); }
  function dayKey(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
  function todayKey() { return dayKey(new Date()); }

  function loadLog() {
    try {
      var raw = localStorage.getItem(DKEY);
      var a = raw ? JSON.parse(raw) : [];
      return Object.prototype.toString.call(a) === '[object Array]' ? a : [];
    } catch (e) { return []; }
  }
  function saveLog(a) { try { localStorage.setItem(DKEY, JSON.stringify(a)); return true; } catch (e) { return false; } }

  function dailyCfg() {
    var start = Math.max(10, num($('dStart').value, 1000));
    var target = Math.min(100, Math.max(1.01, num($('dTarget').value, 1.2)));
    return {
      start: start, base: Math.max(1, Math.min(start, num($('dStake').value, 10))),
      mode: 'fixed', t: target, tMin: 1.5, tMax: 3,
      onloss: 'flat', lmult: 2, pct: 10, onwin: 'reset', wmult: 1.5,
      sl: 0, sw: 0,
      rounds: Math.max(5, Math.min(2000, Math.round(num($('dRounds').value, 100)))),
      seed: 0
    };
  }

  function runDaily() {
    var cfg = dailyCfg();
    var today = todayKey();
    var log = loadLog();
    var repeat = log.some(function (r) { return r.date === today; });
    var seed = ((Date.now() ^ Math.floor(Math.random() * 4294967296)) >>> 0) || 1;
    var s = runSession(cfg, mulberry32(seed), cfg.start);
    var row = {
      date: today, ts: Date.now(), rounds: s.rounds, wins: s.wins, losses: s.rounds - s.wins,
      final: Math.round(s.final * 100) / 100, pl: Math.round((s.final - cfg.start) * 100) / 100,
      streak: s.longest, target: cfg.t, stake: cfg.base, start: cfg.start,
      repeat: repeat, seed: seed
    };
    log.push(row);
    saveLog(log);
    renderDaily();
    showRow(row);
  }

  function showRow(r) {
    var pl = r.pl;
    $('dResult').classList.remove('hidden');
    $('dStats').innerHTML =
      statCell('Date', r.date + (r.repeat ? ' · repeat' : '')) +
      statCell('Final balance', fmt(r.final, 2) + ' DH', pl >= 0 ? 'up' : 'down') +
      statCell('Profit / loss', (pl >= 0 ? '+' : '') + fmt(pl, 2) + ' DH', pl >= 0 ? 'up' : 'down') +
      statCell('Rounds played', r.rounds + ' of ' + r.rounds) +
      statCell('Wins', r.wins + ' (' + pct(r.rounds ? r.wins / r.rounds : 0) + ')') +
      statCell('Losses', r.losses + ' (' + pct(r.rounds ? r.losses / r.rounds : 0) + ')') +
      statCell('Longest losing streak', r.streak + ' rounds') +
      statCell('Target', Number(r.target).toFixed(2) + 'x at ' + fmt(r.stake) + ' DH a round');
  }

  function renderDaily() {
    var log = loadLog(), today = todayKey();
    var todays = log.filter(function (r) { return r.date === today; });
    var played = todays.length > 0;
    $('dStatus').innerHTML = played
      ? 'TODAY\'S SESSION (' + today + '): <span class="ok">already played</span> · ' + todays.length + (todays.length > 1 ? ' entries, the last one is a repeat' : ' entry')
      : 'TODAY\'S SESSION (' + today + '): <span class="no">not played</span>';
    $('dRun').textContent = played ? 'RUN AGAIN TODAY (SAVED AS A REPEAT)' : 'RUN TODAY\'S SESSION';
    $('dHint').textContent = played
      ? 'Today already has a row. Running again adds a second row marked REPEAT; nothing is overwritten and both stay in the log.'
      : '';
    if (played) showRow(todays[todays.length - 1]);

    // table, newest first
    var rows = log.slice().sort(function (a, b) { return b.ts - a.ts; });
    var body = '';
    rows.forEach(function (r) {
      body += '<tr class="' + (r.repeat ? 'rep' : '') + '"><td>' + r.date + (r.repeat ? '<span class="badge">REPEAT</span>' : '') + '</td>' +
        '<td>' + r.rounds + '</td><td>' + r.wins + '</td><td>' + r.losses + '</td>' +
        '<td>' + fmt(r.final, 0) + '</td><td class="' + (r.pl >= 0 ? 'up' : 'down') + '">' + (r.pl >= 0 ? '+' : '') + fmt(r.pl, 0) + '</td>' +
        '<td>' + r.streak + '</td></tr>';
    });
    $('dRows').innerHTML = body;
    $('dTableWrap').style.display = rows.length ? 'block' : 'none';
    $('dEmpty').style.display = rows.length ? 'none' : 'block';
    $('dCsv').style.display = rows.length ? 'block' : 'none';

    var totalPl = 0, best = null, worst = null;
    log.forEach(function (r) {
      totalPl += r.pl;
      if (!best || r.pl > best.pl) best = r;
      if (!worst || r.pl < worst.pl) worst = r;
    });
    $('dSum').textContent = log.length
      ? log.length + ' sessions · total P/L ' + (totalPl >= 0 ? '+' : '') + fmt(totalPl, 0) + ' DH · best ' + (best.pl >= 0 ? '+' : '') + fmt(best.pl, 0) + ' DH (' + best.date + ') · worst ' + (worst.pl >= 0 ? '+' : '') + fmt(worst.pl, 0) + ' DH (' + worst.date + ')'
      : 'No sessions recorded yet.';

    renderMonth(log);
    renderDailyMath();
  }

  function renderMonth(log) {
    var now = new Date();
    var y = now.getFullYear(), m = now.getMonth();
    var days = new Date(y, m + 1, 0).getDate();
    var first = new Date(y, m, 1).getDay();      // 0 = Sunday
    var offset = (first + 6) % 7;                // start the strip on Monday
    var byDay = {};
    log.forEach(function (r) {
      var d = new Date(r.date + 'T12:00:00');
      if (d.getFullYear() === y && d.getMonth() === m) {
        var k = d.getDate();
        byDay[k] = byDay[k] || { pl: 0, rows: [] };
        byDay[k].pl += r.pl; byDay[k].rows.push(r);
      }
    });
    var html = '<div class="calhead">' + now.toLocaleString('en-US', { month: 'long' }) + ' ' + y + ' · green up, red down, grey not played</div><div class="cal">';
    var i;
    for (i = 0; i < offset; i++) html += '<div></div>';
    for (i = 1; i <= days; i++) {
      var rec = byDay[i];
      var cls = 'd' + (rec ? (rec.pl >= 0 ? ' up' : ' down') : '') + (i === now.getDate() ? ' today' : '');
      html += '<div class="' + cls + '">' + i + '</div>';
    }
    html += '</div>';
    $('dCal').innerHTML = html;

    var played = Object.keys(byDay).length;
    var up = 0, down = 0, total = 0, best = null, worst = null;
    Object.keys(byDay).forEach(function (k) {
      var v = byDay[k];
      total += v.pl;
      if (v.pl >= 0) up++; else down++;
      if (best === null || v.pl > best.pl) best = { day: k, pl: v.pl };
      if (worst === null || v.pl < worst.pl) worst = { day: k, pl: v.pl };
    });
    var startBal = log.length ? Number(log[log.length - 1].start) || 1000 : 1000;
    $('dMonthSum').innerHTML = played
      ? '<b>' + now.toLocaleString('en-US', { month: 'long' }) + '</b>: ' + played + ' day' + (played > 1 ? 's' : '') + ' played · ' + up + ' up, ' + down + ' down · ' +
        'month P/L ' + (total >= 0 ? '+' : '') + fmt(total, 0) + ' DH · best day ' + (best.pl >= 0 ? '+' : '') + fmt(best.pl, 0) + ' DH (day ' + best.day + ') · ' +
        'worst day ' + (worst.pl >= 0 ? '+' : '') + fmt(worst.pl, 0) + ' DH (day ' + worst.day + ') · ' +
        'running balance ' + fmt(startBal + total, 0) + ' DH from a ' + fmt(startBal, 0) + ' DH start'
      : '<b>' + now.toLocaleString('en-US', { month: 'long' }) + '</b>: nothing played yet this month.';
  }

  function renderDailyMath() {
    var cfg = dailyCfg();
    var win = 0.97 / cfg.t;
    var loss = 1 - win;
    var stakeSession = cfg.rounds * cfg.base;
    var evSession = EDGE * stakeSession;
    var winPay = cfg.base * (cfg.t - 1);
    var winsN = Math.round(cfg.rounds * win);
    var lossN = cfg.rounds - winsN;
    $('dMath').innerHTML = 'The maths at <b>' + cfg.t.toFixed(2) + 'x</b>: the crash lands above your target about <b>' + pct1(win) + '</b> of the time and below it about <b>' + pct1(loss) + '</b>. ' +
      'A win pays <b>' + fmt(winPay, 2) + ' DH</b>, a loss costs <b>' + fmt(cfg.base, 2) + ' DH</b>, and every round returns 97% of the stake on average. ' +
      'In a ' + cfg.rounds + '-round session that is about ' + winsN + ' wins of ' + fmt(winPay, 2) + ' DH against ' + lossN + ' losses of ' + fmt(cfg.base, 2) + ' DH: ' +
      '+' + fmt(winsN * winPay, 0) + ' DH against -' + fmt(lossN * cfg.base, 0) + ' DH, a net <b>-' + fmt(evSession, 0) + ' DH</b>. ' +
      'The session stakes ' + fmt(stakeSession) + ' DH in total, so its expectation is <b>-' + fmt(evSession, 1) + ' DH</b> (about -' + fmt(evSession * 30, 0) + ' DH over 30 sessions), whatever the shape of the session.';
  }

  function exportCsv() {
    var log = loadLog();
    if (!log.length) return;
    var head = 'date,repeat,rounds,wins,losses,final_balance,profit_loss,longest_losing_streak,target,stake,seed\n';
    var body = log.map(function (r) {
      return [r.date, r.repeat ? 'yes' : 'no', r.rounds, r.wins, r.losses, r.final, r.pl, r.streak, r.target, r.stake, r.seed].join(',');
    }).join('\n');
    var blob = new Blob([head + body], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'crash-daily-log.csv';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); if (a.parentNode) a.parentNode.removeChild(a); }, 1500);
  }

  function projectMonth() {
    var cfg = dailyCfg();
    cfg.sl = 0; cfg.sw = 0;
    var btn = $('pRun');
    btn.disabled = true; btn.textContent = 'SIMULATING…';
    setTimeout(function () {
      var m = simulateMonth(cfg);
      $('pStats').innerHTML =
        statCell('Median end balance', fmt(m.medianEnd, 0) + ' DH', m.medianEnd >= cfg.start ? 'up' : 'down') +
        statCell('Mean end balance', fmt(m.meanEnd, 0) + ' DH', m.meanEnd >= cfg.start ? 'up' : 'down') +
        statCell('Months ending up', pct(m.pUp)) +
        statCell('Months ending in ruin', pct(m.pRuin)) +
        statCell('Worst month', fmt(m.worst, 0) + ' DH', 'down') +
        statCell('Best month', fmt(m.best, 0) + ' DH', 'up') +
        statCell('Bad month (10th pct)', fmt(m.p10, 0) + ' DH') +
        statCell('Good month (90th pct)', fmt(m.p90, 0) + ' DH');
      var upTxt = m.pUp === 0 ? '<b>none of the ' + m.paths.toLocaleString('en-US') + ' simulated months ended up</b>' : '<b>' + pct1(m.pUp) + ' of 30-day months end up</b>';
      $('pVerdict').innerHTML = 'At <b>' + cfg.t.toFixed(2) + 'x</b> the frequent small wins are exactly what makes this feel safe: ' + upTxt + ' ' +
        'and <b>' + pct1(m.pRuin) + ' end in ruin</b> (balance too small to place the next ' + fmt(cfg.base) + ' DH bet). ' +
        'The median month lands at ' + fmt(m.medianEnd, 0) + ' DH from a ' + fmt(cfg.start, 0) + ' DH start, because 30 sessions of ' +
        '-' + fmt(EDGE * cfg.rounds * cfg.base, 0) + ' DH expected each add up to about -' + fmt(EDGE * cfg.rounds * cfg.base * 30, 0) + ' DH.';
      $('pOut').classList.remove('hidden');
      $('pOut').setAttribute('data-paths', m.paths);
      window.__labMonth = m;
      btn.disabled = false; btn.textContent = 'SIMULATE 30 DAYS, 2,000 TIMES';
    }, 30);
  }

  document.addEventListener('DOMContentLoaded', function () {
    $('run').onclick = run;
    $('tmode').onchange = syncMode;
    $('onloss').onchange = syncMode;
    $('onwin').onchange = syncMode;
    Array.prototype.forEach.call(document.querySelectorAll('[data-preset]'), function (b) {
      b.onclick = function () { applyPreset(b.getAttribute('data-preset')); };
    });
    syncMode();
    $('dRun').onclick = runDaily;
    $('dCsv').onclick = exportCsv;
    $('pRun').onclick = projectMonth;
    ['dStart', 'dTarget', 'dStake', 'dRounds'].forEach(function (id) {
      $(id).addEventListener('input', renderDailyMath);
    });
    renderDaily();
    run();   // show a real result immediately: flat 2x on the defaults
  });
})();
