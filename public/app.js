/* Crash — client. The server owns the clock, the multiplier, the balance and
   the crash point. This file only draws what the server says and asks for
   actions. */
(function () {
  'use strict';

  const Fair = window.Fair;
  const $ = (id) => document.getElementById(id);

  const el = {
    stage: $('stage'),
    mult: $('mult'),
    phase: $('phaseText'),
    round: $('roundLabel'),
    bets: $('betsInfo'),
    hash: $('hash'),
    seed: $('seed'),
    seedRow: $('seedRow'),
    balance: $('balance'),
    countBar: $('countBar'),
    amount: $('amount'),
    auto: $('auto'),
    action: $('action'),
    hint: $('hint'),
    quick: $('quick'),
    history: $('history'),
    toast: $('toast'),
    vRound: $('vRound'),
    vSeed: $('vSeed'),
    vBtn: $('vBtn'),
    vOut: $('vOut'),
  };

  const S = {
    ws: null,
    connected: false,
    offset: 0,           // serverNow - localNow
    phase: 'betting',
    roundId: 0,
    hash: '',
    crashCents: null,
    seed: null,
    startedAt: 0,
    bettingEndsAt: 0,
    balanceCents: 0,
    myBet: null,
    multCents: 100,
    history: [],
    config: {
      bettingMs: 8000,
      minBetCents: 1000,
      maxBetCents: 100000,
      minAutoCashoutCents: 101,
      maxAutoCashoutCents: 1000000,
      maxMultiplierCents: 500000,
    },
  };

  let playerId = localStorage.getItem('crash.playerId');
  if (!playerId) {
    playerId =
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : 'p' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    localStorage.setItem('crash.playerId', playerId);
  }

  const serverNow = () => Date.now() + S.offset;
  const pts = (cents) => (cents / 100).toFixed(2);
  const mult = (cents) => (cents / 100).toFixed(2);

  // ------------------------------------------------------------ rendering

  let toastTimer = null;
  function toast(message, kind) {
    el.toast.textContent = message;
    el.toast.className = 'toast show ' + (kind || '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.toast.className = 'toast ' + (kind || '');
    }, 2600);
  }

  function setBalance(cents) {
    S.balanceCents = cents;
    el.balance.textContent = pts(cents);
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
      const left = Math.max(0, (S.bettingEndsAt - serverNow()) / 1000);
      el.phase.textContent = 'وقت الرهان — ' + left.toFixed(1) + ' ث';
      const total = S.config.bettingMs || 8000;
      el.countBar.style.width = Math.min(100, (left * 1000 / total) * 100) + '%';
    } else if (S.phase === 'running') {
      el.phase.textContent = S.myBet && S.myBet.cashedAtCents != null
        ? 'سحبت عند ' + mult(S.myBet.cashedAtCents) + 'x — تسنى الطيران'
        : 'الجولة جارية…';
    } else if (S.phase === 'crashed') {
      el.phase.textContent = 'طارت على ' + mult(S.crashCents || 100) + 'x';
    }
  }

  function renderAction() {
    const bet = S.myBet;

    if (S.phase === 'betting') {
      if (bet) {
        el.action.textContent = 'رهان مسجل: ' + pts(bet.amountCents) + ' نقطة';
        el.action.className = 'action waiting';
        el.action.disabled = true;
      } else {
        el.action.textContent = 'رهان';
        el.action.className = 'action bet';
        el.action.disabled = false;
      }
      el.hint.textContent = 'الرهان بين ' + pts(S.config.minBetCents) + ' و ' + pts(S.config.maxBetCents) + ' نقطة';
    } else if (S.phase === 'running') {
      if (bet && bet.cashedAtCents == null) {
        el.action.textContent = 'سحب عند ' + mult(S.multCents) + 'x';
        el.action.className = 'action cashout';
        el.action.disabled = false;
        el.hint.textContent = 'الزر كيتحدث مع السيرفر — ما كاينش تأخير محلي';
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

  function renderBets(b) {
    if (!b) { el.bets.textContent = ''; return; }
    el.bets.textContent = b.count ? b.count + ' رهان · ' + pts(b.totalCents) + ' نقطة' : '';
  }

  function renderHistory() {
    if (!S.history.length) {
      el.history.innerHTML = '<span class="muted">بعد أول جولة…</span>';
      return;
    }
    el.history.innerHTML = '';
    S.history.forEach((r) => {
      const v = r.crashCents / 100;
      const cls = v >= 3 ? 'high' : v >= 1.5 ? 'mid' : 'low';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip ' + cls;
      btn.textContent = v.toFixed(2) + 'x';
      btn.title = 'جولة #' + r.roundId;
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
    row.className = 'vrow' + (ok === true ? ' ok' : ok === false ? ' bad' : '');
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
      res = Fair.crashCentsFromSeed(seed, roundId, S.config.maxMultiplierCents);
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

  // ------------------------------------------------------------ websocket

  function send(obj) {
    if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(obj));
  }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(proto + '//' + location.host);
    S.ws = ws;

    ws.addEventListener('open', () => {
      S.connected = true;
      send({ type: 'hello', playerId });
    });

    ws.addEventListener('close', () => {
      S.connected = false;
      el.phase.textContent = 'انقطع الاتصال… كنعاود';
      setTimeout(connect, 1500);
    });

    ws.addEventListener('error', () => {});

    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (typeof msg.now === 'number') S.offset = msg.now - Date.now();

      switch (msg.type) {
        case 'state': {
          if (msg.config) Object.assign(S.config, msg.config);
          if (msg.playerId) {
            playerId = msg.playerId;
            localStorage.setItem('crash.playerId', playerId);
          }
          setBalance(msg.balanceCents);
          S.history = msg.history || [];
          S.myBet = msg.myBet;
          applyRound(msg.round);
          renderBets(msg.bets);
          renderHistory();
          renderStage();
          renderAction();
          break;
        }
        case 'phase': {
          if (msg.phase === 'betting') {
            S.roundId = msg.roundId;
            S.hash = msg.serverSeedHash;
            S.bettingEndsAt = msg.bettingEndsAt;
            S.crashCents = null;
            S.seed = null;
            S.startedAt = 0;
            S.multCents = 100;
            S.myBet = null;
            S.phase = 'betting';
            renderBets({ count: 0, totalCents: 0 });
          } else if (msg.phase === 'running') {
            S.phase = 'running';
            S.startedAt = msg.startedAt;
          }
          renderStage();
          renderAction();
          break;
        }
        case 'tick': {
          if (msg.roundId !== S.roundId) break;
          S.multCents = msg.multiplierCents;
          renderStage();
          renderAction();
          break;
        }
        case 'crashed': {
          S.phase = 'crashed';
          S.crashCents = msg.crashCents;
          S.seed = msg.serverSeed;
          S.multCents = msg.crashCents;
          S.history = msg.history || S.history;
          renderHistory();
          renderStage();
          renderAction();
          break;
        }
        case 'bets': {
          renderBets(msg);
          break;
        }
        case 'betAccepted': {
          S.myBet = {
            amountCents: msg.amountCents,
            autoCashoutCents: msg.autoCashoutCents,
            cashedAtCents: null,
            payoutCents: 0,
          };
          setBalance(msg.balanceCents);
          toast('تم الرهان: ' + pts(msg.amountCents) + ' نقطة' + (msg.autoCashoutCents ? ' · سحب تلقائي ' + mult(msg.autoCashoutCents) + 'x' : ''), 'good');
          renderAction();
          break;
        }
        case 'cashoutOk': {
          if (S.myBet) {
            S.myBet.cashedAtCents = msg.multiplierCents;
            S.myBet.payoutCents = msg.payoutCents;
          }
          setBalance(msg.balanceCents);
          toast(
            (msg.automatic ? 'سحب تلقائي' : 'سحبت') + ' عند ' + mult(msg.multiplierCents) + 'x — ربح +' + pts(msg.profitCents) + ' نقطة',
            'good'
          );
          renderAction();
          break;
        }
        case 'betLost': {
          toast('طارت الجولة — خسرت ' + pts(msg.amountCents) + ' نقطة', 'bad');
          break;
        }
        case 'rejected': {
          toast(msg.reason || 'ما قدرتش ندير العملية', 'bad');
          break;
        }
      }
    });
  }

  function applyRound(round) {
    if (!round) return;
    S.phase = round.phase;
    S.roundId = round.roundId;
    S.hash = round.serverSeedHash;
    S.bettingEndsAt = round.bettingEndsAt;
    S.startedAt = round.startedAt;
    S.multCents = round.multiplierCents || 100;
    S.crashCents = round.crashCents;
    S.seed = round.serverSeed;
  }

  // ------------------------------------------------------------ actions

  function placeBet() {
    const points = Number(el.amount.value);
    if (!Number.isFinite(points) || points <= 0) {
      toast('دخل مبلغ صحيح', 'bad');
      return;
    }
    let auto = null;
    const raw = el.auto.value.trim();
    if (raw) {
      const v = Number(raw);
      if (!Number.isFinite(v) || v < 1.01) {
        toast('السحب التلقائي لازم يكون 1.01x على الأقل', 'bad');
        return;
      }
      auto = v;
    }
    send({ type: 'bet', amountPoints: points, autoCashout: auto });
  }

  el.action.addEventListener('click', () => {
    if (S.phase === 'betting') placeBet();
    else if (S.phase === 'running') send({ type: 'cashout' });
  });

  el.quick.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-amt]');
    if (!b) return;
    el.amount.value = b.getAttribute('data-amt');
  });

  el.vBtn.addEventListener('click', runVerify);
  el.vSeed.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') runVerify(); });

  // clock: countdown during betting, nothing else (the server drives the multiplier)
  setInterval(() => {
    if (S.phase === 'betting') renderStage();
  }, 100);

  renderStage();
  renderAction();
  connect();
})();
