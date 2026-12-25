/* Crash — client-only demo engine.
 *
 * The Node version runs one shared round on a server. This build has no server,
 * so the same round cycle runs here in the page: the round takes the next seed
 * from chain.json (committed in the repo), publishes SHA-256(seed) before
 * betting closes, reveals the seed at the crash, and the verification panel
 * recomputes the crash point from the revealed seed with fair.js.
 *
 * Points only. No money, no deposits, no withdrawals.
 */
(function () {
  'use strict';

  const CFG = {
    bettingMs: 8000,
    pauseMs: 5000,
    tickMs: 50,
    growthPerSecond: 0.09,
    startBalanceCents: 100000,
    minBetCents: 1000,
    maxBetCents: 100000,
    minAutoCashoutCents: 101,
    maxMultiplierCents: 500000,
    historyLength: 10,
  };

  const STORE = 'crash.static.v1';

  const el = {
    balance: document.getElementById('balance'),
    stage: document.getElementById('stage'),
    round: document.getElementById('roundLabel'),
    bets: document.getElementById('betsInfo'),
    mult: document.getElementById('mult'),
    phase: document.getElementById('phaseText'),
    countBar: document.getElementById('countBar'),
    hash: document.getElementById('hash'),
    seed: document.getElementById('seed'),
    seedRow: document.getElementById('seedRow'),
    anchor: document.getElementById('anchor'),
    amount: document.getElementById('amount'),
    auto: document.getElementById('auto'),
    quick: document.getElementById('quick'),
    action: document.getElementById('action'),
    hint: document.getElementById('hint'),
    history: document.getElementById('history'),
    vRound: document.getElementById('vRound'),
    vSeed: document.getElementById('vSeed'),
    vBtn: document.getElementById('vBtn'),
    vOut: document.getElementById('vOut'),
    toast: document.getElementById('toast'),
  };

  const S = {
    phase: 'betting',
    roundId: 0,
    seed: '',
    hash: '',
    crashCents: null,
    multCents: 100,
    bettingEndsAt: 0,
    startedAt: 0,
    myBet: null,
    balanceCents: CFG.startBalanceCents,
    history: [],
  };

  let CHAIN = null;
  let nextTimer = null;
  let tickTimer = null;
  let uiTimer = null;

  // ------------------------------------------------------------------ helpers

  const pts = (cents) => (cents / 100).toFixed(2);
  const mult = (cents) => (cents / 100).toFixed(2);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function toast(message, kind) {
    el.toast.textContent = message;
    el.toast.className = 'toast show ' + (kind || '');
    clearTimeout(toast.t);
    toast.t = setTimeout(() => { el.toast.className = 'toast ' + (kind || ''); }, 2600);
  }

  function multiplierCentsAt(elapsedMs) {
    if (elapsedMs <= 0) return 100;
    return Math.floor(Math.exp((CFG.growthPerSecond * elapsedMs) / 1000) * 100);
  }

  function save() {
    try {
      localStorage.setItem(STORE, JSON.stringify({
        balanceCents: S.balanceCents,
        roundId: S.roundId,
        history: S.history,
      }));
    } catch (e) { /* private mode: keep playing without persistence */ }
  }

  function load() {
    try {
      const raw = localStorage.getItem(STORE);
      if (!raw) return;
      const d = JSON.parse(raw);
      if (typeof d.balanceCents === 'number' && d.balanceCents >= 0) S.balanceCents = d.balanceCents;
      if (typeof d.roundId === 'number' && d.roundId >= 0) S.roundId = d.roundId;
      if (Array.isArray(d.history)) S.history = d.history.slice(0, CFG.historyLength);
    } catch (e) { /* ignore a corrupt store */ }
  }

  // ------------------------------------------------------------------ rendering

  function renderBalance() {
    el.balance.textContent = pts(S.balanceCents);
  }

  function renderStage() {
    el.stage.className = 'stage ' + S.phase;
    el.stage.dataset.round = String(S.roundId);
    el.mult.innerHTML = mult(S.multCents) + '<span class="x">x</span>';
    el.round.textContent = S.roundId ? 'جولة #' + S.roundId : 'جولة —';
    el.hash.textContent = S.hash || '—';
    const showSeed = S.phase === 'crashed' && !!S.seed;
    el.seedRow.hidden = !showSeed;
    if (showSeed) el.seed.textContent = S.seed;

    if (S.phase === 'betting') {
      const left = Math.max(0, (S.bettingEndsAt - Date.now()) / 1000);
      el.phase.textContent = S.myBet
        ? 'رهانك مسجل — الطيران بعد ' + left.toFixed(1) + ' ث'
        : 'وقت الرهان — ' + left.toFixed(1) + ' ث';
      el.countBar.style.width = Math.min(100, (left * 1000 / CFG.bettingMs) * 100) + '%';
    } else if (S.phase === 'running') {
      el.phase.textContent = S.myBet && S.myBet.cashedAtCents != null
        ? 'سحبت عند ' + mult(S.myBet.cashedAtCents) + 'x — الربح +' + pts(S.myBet.payoutCents - S.myBet.amountCents) + ' نقطة'
        : 'الطيران جاري…';
    } else {
      el.phase.textContent = 'طارت على ' + mult(S.crashCents || 100) + 'x';
    }
  }

  function renderAction() {
    if (S.phase === 'betting') {
      if (S.myBet) {
        el.action.textContent = 'رهان مسجل: ' + pts(S.myBet.amountCents) + ' نقطة';
        el.action.className = 'action waiting';
        el.action.disabled = true;
      } else {
        el.action.textContent = 'رهان';
        el.action.className = 'action bet';
        el.action.disabled = false;
      }
      el.hint.textContent = 'الرهان بين ' + pts(CFG.minBetCents) + ' و ' + pts(CFG.maxBetCents) + ' نقطة';
    } else if (S.phase === 'running') {
      const bet = S.myBet;
      if (bet && bet.cashedAtCents == null) {
        el.action.textContent = 'سحب عند ' + mult(S.multCents) + 'x';
        el.action.className = 'action cashout';
        el.action.disabled = false;
        el.hint.textContent = 'السحب كيتحسب فالحين من الساعة ديال البراوزر';
      } else if (bet) {
        el.action.textContent = 'سحبت عند ' + mult(bet.cashedAtCents) + 'x';
        el.action.className = 'action waiting';
        el.action.disabled = true;
        el.hint.textContent = 'الربح: +' + pts(bet.payoutCents - bet.amountCents) + ' نقطة';
      } else {
        el.action.textContent = 'الجولة جارية';
        el.action.className = 'action idle';
        el.action.disabled = true;
        el.hint.textContent = 'ما عندكش رهان فهاد الجولة';
      }
    } else {
      el.action.textContent = 'طارت — الجولة الجاية بعد شوية';
      el.action.className = 'action idle';
      el.action.disabled = true;
      el.hint.textContent = '';
    }
  }

  function renderBets() {
    el.bets.textContent = S.myBet ? 'رهانك: ' + pts(S.myBet.amountCents) + ' نقطة' : '';
  }

  function renderHistory() {
    if (!S.history.length) {
      el.history.innerHTML = '<span class="muted">بعد أول جولة…</span>';
      return;
    }
    el.history.innerHTML = '';
    S.history.forEach((r) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip ' + (r.crashCents >= 200 ? 'high' : r.crashCents <= 120 ? 'low' : '');
      btn.textContent = mult(r.crashCents) + 'x';
      btn.title = 'جولة #' + r.roundId + ' — اضغط باش تتحقق';
      btn.addEventListener('click', () => {
        el.vRound.value = r.roundId;
        el.vSeed.value = r.serverSeed;
        runVerify();
        el.vOut.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
      el.history.appendChild(btn);
    });
  }

  function addRow(label, value, ok) {
    const row = document.createElement('div');
    row.className = 'vrow' + (ok === true ? ' good' : ok === false ? ' bad' : '');
    const k = document.createElement('span');
    k.className = 'k';
    k.textContent = label;
    const v = document.createElement('span');
    v.className = 'v';
    v.textContent = value;
    row.appendChild(k);
    row.appendChild(v);
    el.vOut.appendChild(row);
    return row;
  }

  function runVerify() {
    const roundId = Number(el.vRound.value);
    const seed = el.vSeed.value.trim();
    el.vOut.innerHTML = '';

    if (!seed || !roundId) {
      addRow('تنبيه', 'حط رقم الجولة والسيد باش نحسب', false);
      return;
    }

    const rec = S.history.find((r) => r.roundId === roundId) || null;
    let res;
    let hash;
    try {
      hash = Fair.sha256Hex(seed);
      res = Fair.crashCentsFromSeed(seed, roundId, CFG.maxMultiplierCents);
    } catch (e) {
      addRow('خطأ', String(e && e.message ? e.message : e), false);
      return;
    }

    addRow('الهاش المحسوب', hash, rec ? hash === rec.serverSeedHash : null);
    if (rec) addRow('الهاش المنشور قبل الرهان', rec.serverSeedHash, hash === rec.serverSeedHash);
    addRow('HMAC (أول 13 حرف)', res.int52Hex, null);
    addRow('نقطة الطيران المحسوبة', mult(res.cents) + 'x', rec ? res.cents === rec.crashCents : null);
    if (rec) addRow('نقطة الطيران المسجلة', mult(rec.crashCents) + 'x', res.cents === rec.crashCents);

    if (rec) {
      const match = hash === rec.serverSeedHash && res.cents === rec.crashCents;
      addRow('النتيجة', match ? 'مطابق ✓' : 'ما تطابقش ✗', match);
    } else {
      addRow('النتيجة', 'محسوب — ما لقيتش الجولة فالسجل باش نقارن', null);
    }
  }

  // ------------------------------------------------------------------ round cycle

  function seedFor(roundId) {
    const i = (roundId - 1) % CHAIN.length;
    return CHAIN[i];
  }

  function beginBetting() {
    clearTimeout(nextTimer);
    clearInterval(tickTimer);

    S.roundId += 1;
    const entry = seedFor(S.roundId);
    S.phase = 'betting';
    S.seed = entry.seed;
    S.hash = entry.hash;
    S.crashCents = null;
    S.multCents = 100;
    S.myBet = null;
    S.bettingEndsAt = Date.now() + CFG.bettingMs;
    S.startedAt = 0;

    renderStage();
    renderAction();
    renderBets();
    save();

    nextTimer = setTimeout(beginRunning, CFG.bettingMs);
  }

  function beginRunning() {
    S.phase = 'running';
    S.startedAt = Date.now();
    S.crashCents = Fair.crashCentsFromSeed(S.seed, S.roundId, CFG.maxMultiplierCents).cents;
    renderStage();
    renderAction();

    tickTimer = setInterval(tick, CFG.tickMs);
  }

  function tick() {
    const elapsed = Date.now() - S.startedAt;
    S.multCents = multiplierCentsAt(elapsed);

    const bet = S.myBet;
    if (bet && bet.cashedAtCents == null && bet.autoCashoutCents && bet.autoCashoutCents <= S.multCents) {
      cashOut(true);
    }

    if (S.multCents >= S.crashCents) {
      S.multCents = S.crashCents;
      crash();
      return;
    }
    renderStage();
    renderAction();
  }

  function crash() {
    clearInterval(tickTimer);
    S.phase = 'crashed';
    renderStage();
    renderAction();
    if (S.myBet && S.myBet.cashedAtCents == null) {
      toast('طارت على ' + mult(S.crashCents) + 'x — ضاع الرهان', 'bad');
    }
    S.history.unshift({
      roundId: S.roundId,
      crashCents: S.crashCents,
      serverSeed: S.seed,
      serverSeedHash: S.hash,
    });
    S.history = S.history.slice(0, CFG.historyLength);
    renderHistory();
    save();
    nextTimer = setTimeout(beginBetting, CFG.pauseMs);
  }

  function readAmountCents() {
    const points = Number(el.amount.value);
    if (!Number.isFinite(points)) return null;
    return Math.round(points * 100);
  }

  function readAutoCashoutCents() {
    const raw = el.auto.value.trim();
    if (!raw) return 0;
    const v = Number(raw);
    if (!Number.isFinite(v) || v < 1.01) return 0;
    return clamp(Math.round(v * 100), CFG.minAutoCashoutCents, 1000000);
  }

  function placeBet() {
    if (S.phase !== 'betting') { toast('وقت الرهان سالا. تسنى الجولة الجاية.', 'bad'); return; }
    if (S.myBet) { toast('عندك رهان فهاد الجولة.', 'bad'); return; }
    const amountCents = readAmountCents();
    if (amountCents == null) { toast('دخل مبلغ صحيح.', 'bad'); return; }
    if (amountCents < CFG.minBetCents) { toast('أقل رهان ' + pts(CFG.minBetCents) + ' نقطة.', 'bad'); return; }
    if (amountCents > CFG.maxBetCents) { toast('أكثر رهان ' + pts(CFG.maxBetCents) + ' نقطة.', 'bad'); return; }
    if (amountCents > S.balanceCents) { toast('الرصيد ما كافيش.', 'bad'); return; }

    S.balanceCents -= amountCents;
    S.myBet = {
      amountCents,
      cashedAtCents: null,
      payoutCents: 0,
      autoCashoutCents: readAutoCashoutCents(),
    };
    renderBalance();
    renderStage();
    renderAction();
    renderBets();
    save();
    toast('رهان مسجل: ' + pts(amountCents) + ' نقطة', 'good');
  }

  function cashOut(auto) {
    const bet = S.myBet;
    if (!bet || bet.cashedAtCents != null) return;
    if (S.phase !== 'running') return;
    const mCents = S.multCents;
    bet.cashedAtCents = mCents;
    bet.payoutCents = Math.floor((bet.amountCents * mCents) / 100);
    S.balanceCents += bet.payoutCents;
    renderBalance();
    renderStage();
    renderAction();
    save();
    toast((auto ? 'سحب تلقائي عند ' : 'سحبت عند ') + mult(mCents) + 'x — ربح +' +
      pts(bet.payoutCents - bet.amountCents) + ' نقطة', 'good');
  }

  // ------------------------------------------------------------------ wiring

  el.action.addEventListener('click', () => {
    if (S.phase === 'betting') placeBet();
    else if (S.phase === 'running') cashOut(false);
  });

  el.quick.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-amt]');
    if (!b) return;
    el.amount.value = b.getAttribute('data-amt');
  });

  el.vBtn.addEventListener('click', runVerify);
  el.vSeed.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') runVerify(); });

  setInterval(() => {
    if (S.phase === 'betting') { renderStage(); renderAction(); }
  }, 100);

  // ------------------------------------------------------------------ boot

  load();
  renderBalance();
  renderHistory();

  fetch('chain.json', { cache: 'no-cache' })
    .then((r) => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .then((data) => {
      CHAIN = data.chain;
      el.anchor.textContent = data.anchor || '—';
      beginBetting();
    })
    .catch((err) => {
      el.phase.textContent = 'ما قدرناش نقراو chain.json';
      toast('خطأ فالسلسلة: ' + err.message, 'bad');
    });
})();
