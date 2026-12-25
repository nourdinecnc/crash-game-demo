/* Crash on Base Sepolia — wallet is the account, points only, testnet.
   No server. Everything the page shows is read from the contract. */
(function () {
  'use strict';

  const C = window.CRASH_CONFIG;
  const LS = 'crash.onchain.keystore.v1';
  const DEC = 18;

  const ABI = [
    'function round() view returns (uint64 id, uint8 phase, uint64 bettingEndsAt, uint64 startedAt, uint64 blockNumberUsed, uint256 crashBps, bytes32 blockHashUsed, uint256 totalBets, uint32 bettors)',
    'function balance(address) view returns (uint256)',
    'function lastClaim(address) view returns (uint256)',
    'function bets(uint256,address) view returns (uint256)',
    'function cashedOut(uint256,address) view returns (bool)',
    'function claim()',
    'function bet(uint256 amount)',
    'function lock()',
    'function cashOut()',
    'function settle()',
    'function openRound()',
    'function derive(uint256 roundId, bytes32 blockHash) pure returns (uint256)',
    'function currentMultiplierBps() view returns (uint256)',
    'function multiplierBps(uint256 elapsedMs) pure returns (uint256)',
    'function BETTING_WINDOW() view returns (uint256)',
    'function CLAIM_COOLDOWN() view returns (uint256)',
    'function MIN_BET() view returns (uint256)',
    'function MAX_BET() view returns (uint256)',
    'event RoundOpened(uint256 indexed roundId, uint256 bettingEndsAt)',
    'event RoundLocked(uint256 indexed roundId, uint256 blockNumberUsed, bytes32 blockHashUsed, uint256 crashBps, uint256 startedAt)',
    'event CashedOut(uint256 indexed roundId, address indexed player, uint256 stake, uint256 multiplierBps, uint256 payout)',
    'event RoundEnded(uint256 indexed roundId, uint256 crashBps)'
  ];

  const PHASE = { 0: 'idle', 1: 'betting', 2: 'flying', 3: 'ended' };

  const $ = (id) => document.getElementById(id);
  const el = {
    balance: $('balance'), stage: $('stage'), mult: $('mult'), phaseText: $('phaseText'),
    roundLabel: $('roundLabel'), betsInfo: $('betsInfo'), countBar: $('countBar'),
    blockNo: $('blockNo'), blockHash: $('blockHash'), txRow: $('txRow'), lockTx: $('lockTx'),
    amount: $('amount'), auto: $('auto'), action: $('action'), hint: $('hint'),
    history: $('history'), vRound: $('vRound'), vBtn: $('vBtn'), vOut: $('vOut'),
    contractAddr: $('contractAddr'), contractLink: $('contractLink'),
    wNone: $('wNone'), wHave: $('wHave'), addr: $('addr'), gas: $('gas'),
    walletHint: $('walletHint'), walletHint2: $('walletHint2'),
    modal: $('modal'), modalTitle: $('modalTitle'), modalDesc: $('modalDesc'),
    modalPass: $('modalPass'), modalOk: $('modalOk'), modalCancel: $('modalCancel'),
    modalErr: $('modalErr'), toast: $('toast')
  };

  const state = {
    provider: null, read: null, signer: null, write: null, account: null,
    round: null, myBet: 0n, cashed: false, lastLockTry: 0, lastCashTry: 0,
    busy: false, roundKey: '', autoFired: ''
  };

  // ------------------------------------------------------------------ utils

  function toast(msg, kind) {
    el.toast.textContent = msg;
    el.toast.className = 'toast show' + (kind ? ' ' + kind : '');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.toast.className = 'toast'; }, 4200);
  }

  function fmtPts(v) {
    const s = ethers.formatUnits(v, DEC);
    const n = Number(s);
    return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function fmtX(bps) { return (Number(bps) / 10000).toFixed(2); }

  function short(h, n) { return h ? h.slice(0, n || 10) + '…' : '—'; }

  function askPassword(title, desc) {
    return new Promise((resolve) => {
      el.modalTitle.textContent = title;
      el.modalDesc.textContent = desc || '';
      el.modalErr.textContent = '';
      el.modalPass.value = '';
      el.modal.hidden = false;
      setTimeout(() => el.modalPass.focus(), 50);
      const done = (val) => {
        el.modal.hidden = true;
        el.modalOk.onclick = null; el.modalCancel.onclick = null;
        el.modalPass.onkeydown = null;
        resolve(val);
      };
      el.modalOk.onclick = () => done(el.modalPass.value || null);
      el.modalCancel.onclick = () => done(null);
      el.modalPass.onkeydown = (e) => { if (e.key === 'Enter') done(el.modalPass.value || null); };
    });
  }

  // --------------------------------------------------------------- wallets

  function keystore() {
    try { return localStorage.getItem(LS); } catch (e) { return null; }
  }

  async function unlockKeystore() {
    const ks = keystore();
    if (!ks) return null;
    if (state.signer) return state.signer;
    const pass = await askPassword('فتح المحفظة', 'كلمة السر اللي حطيتي منين أنشأت المحفظة.');
    if (!pass) return null;
    try {
      const w = await ethers.Wallet.fromEncryptedJson(ks, pass);
      setSigner(w.connect(state.provider));
      return state.signer;
    } catch (e) {
      toast('كلمة السر ماشي صحيحة', 'bad');
      return null;
    }
  }

  function setSigner(s) {
    state.signer = s;
    state.write = new ethers.Contract(C.address, ABI, s);
    state.account = s.address;
    renderWallet();
    refreshBalance();
  }

  async function createWallet() {
    const pass = await askPassword('محفظة جديدة', 'اختار كلمة سر. بها كتقفل المفتاح فالتليفون. إلا نسيتيها ما تقدرش ترجع المحفظة.');
    if (!pass) return;
    if (pass.length < 6) { toast('كلمة السر قصيرة بزاف (6 حروف على الأقل)', 'bad'); return; }
    toast('كننشئ المحفظة…');
    const w = ethers.Wallet.createRandom();
    const json = await w.encrypt(pass);
    try { localStorage.setItem(LS, json); } catch (e) { toast('المتصفح ما خلاش يحفظ المحفظة', 'bad'); }
    setSigner(w.connect(state.provider));
    toast('ولات عندك محفظة. زيدها غاز من الفوسيت باش تلعب.', 'good');
  }

  async function connectInjected() {
    if (!window.ethereum) { toast('ما كاينش محفظة فالمتصفح. أنشئ واحدة هنا.', 'bad'); return; }
    try {
      const bp = new ethers.BrowserProvider(window.ethereum);
      await bp.send('eth_requestAccounts', []);
      try {
        await bp.send('wallet_switchEthereumChain', [{ chainId: C.chainIdHex }]);
      } catch (e) {
        await bp.send('wallet_addEthereumChain', [{
          chainId: C.chainIdHex, chainName: C.chainName,
          nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
          rpcUrls: [C.rpc], blockExplorerUrls: [C.explorer]
        }]);
      }
      const s = await bp.getSigner();
      setSigner(s);
      toast('المحفظة مربوطة', 'good');
    } catch (e) {
      toast('ما قدرتش نربط المحفظة', 'bad');
    }
  }

  function renderWallet() {
    const ks = keystore();
    const addr = state.account || (ks ? JSON.parse(ks).address : null);
    if (!addr) { el.wNone.hidden = false; el.wHave.hidden = true; return; }
    el.wNone.hidden = true; el.wHave.hidden = false;
    el.addr.textContent = addr;
    el.walletHint2.textContent = state.signer ? '' : 'المحفظة مقفولة — اضغط «1000 نقطة» ولا أي زر باش تفتحها.';
  }

  async function refreshGas() {
    if (!state.account) return;
    try {
      const b = await state.provider.getBalance(state.account);
      el.gas.textContent = Number(ethers.formatEther(b)).toFixed(5) + ' ETH';
      el.gas.style.color = b === 0n ? 'var(--red)' : '';
    } catch (e) { el.gas.textContent = '—'; }
  }

  async function refreshBalance() {
    if (!state.account || !state.read) { el.balance.textContent = '—'; return; }
    try {
      const b = await state.read.balance(state.account);
      el.balance.textContent = fmtPts(b);
    } catch (e) { el.balance.textContent = '—'; }
  }

  // ---------------------------------------------------------------- rounds

  async function readRound() {
    const r = await state.read.round();
    state.round = {
      id: Number(r[0]), phase: Number(r[1]), bettingEndsAt: Number(r[2]),
      startedAt: Number(r[3]), blockNumberUsed: Number(r[4]), crashBps: r[5],
      blockHashUsed: r[6], totalBets: r[7], bettors: Number(r[8])
    };
    return state.round;
  }

  function phaseName(p) { return PHASE[p] || 'idle'; }

  function render(r, mBps) {
    const phase = phaseName(r.phase);
    const now = Math.floor(Date.now() / 1000);
    const crashed = phase === 'flying' && mBps >= r.crashBps;

    el.roundLabel.textContent = r.id ? 'جولة #' + r.id : 'جولة —';
    el.betsInfo.textContent = r.bettors ? r.bettors + ' لاعب · ' + fmtPts(r.totalBets) + ' نقطة' : '';

    el.stage.className = 'stage ' + (crashed ? 'crashed' : phase === 'flying' ? 'running' : 'betting');

    if (phase === 'flying') {
      el.mult.innerHTML = fmtX(crashed ? r.crashBps : mBps) + '<span class="x">x</span>';
      el.phaseText.textContent = crashed ? 'طارت' : 'كتطير…';
    } else if (phase === 'betting') {
      el.mult.innerHTML = '1.00<span class="x">x</span>';
      el.phaseText.textContent = 'وقت الرهان — ' + Math.max(0, r.bettingEndsAt - now) + ' ثانية';
    } else {
      el.mult.innerHTML = '1.00<span class="x">x</span>';
      el.phaseText.textContent = r.id ? 'الجولة سالات — رهان جديد كيبان جولة جديدة' : 'مستنى أول رهان';
    }

    const total = r.bettingEndsAt ? Math.max(1, r.bettingEndsAt - (r.bettingEndsAt - 12)) : 12;
    const left = phase === 'betting' ? Math.max(0, r.bettingEndsAt - now) : 0;
    el.countBar.style.width = phase === 'betting' ? Math.round((left / total) * 100) + '%' : '0%';

    el.blockNo.textContent = r.blockNumberUsed ? String(r.blockNumberUsed) : '—';
    el.blockHash.textContent = r.blockHashUsed && r.blockHashUsed !== ethers.ZeroHash ? r.blockHashUsed : '—';
    if (r.blockHashUsed && r.blockHashUsed !== ethers.ZeroHash) {
      el.txRow.hidden = false;
      el.lockTx.href = C.explorer + '/block/' + r.blockNumberUsed;
      el.lockTx.textContent = 'بلوك ' + r.blockNumberUsed;
    } else { el.txRow.hidden = true; }

    renderAction(r, mBps, crashed, phase);
  }

  function renderAction(r, mBps, crashed, phase) {
    const a = el.action;
    a.className = 'action';
    a.disabled = false;

    if (!state.account) {
      a.textContent = 'ربط ولا إنشاء محفظة';
      a.classList.add('idle');
      return;
    }
    if (phase === 'betting') {
      if (state.myBet > 0n) { a.textContent = 'الرهان مسجل (' + fmtPts(state.myBet) + ')'; a.classList.add('waiting'); a.disabled = true; }
      else { a.textContent = 'رهان'; a.classList.add('bet'); }
      return;
    }
    if (phase === 'flying' && !crashed) {
      if (state.myBet > 0n && !state.cashed) {
        a.textContent = 'سحب على ' + fmtX(mBps) + 'x';
        a.classList.add('cashout');
      } else if (state.myBet > 0n) {
        a.textContent = 'سحبت على ' + fmtX(mBps) + 'x';
        a.classList.add('waiting'); a.disabled = true;
      } else {
        a.textContent = 'الجولة طايرة — مستني اللي جاية';
        a.classList.add('waiting'); a.disabled = true;
      }
      return;
    }
    if (crashed) {
      a.textContent = 'طارت على ' + fmtX(r.crashBps) + 'x — رهان جديد';
      a.classList.add('bet');
      return;
    }
    a.textContent = 'رهان (كيفتح جولة)';
    a.classList.add('bet');
  }

  async function onAction() {
    if (state.busy) return;
    if (!state.account) { connectInjected(); return; }
    if (!state.signer) { const s = await unlockKeystore(); if (!s) return; }
    const r = state.round;
    if (!r) return;

    const phase = phaseName(r.phase);
    const crashed = phase === 'flying' && (await state.read.currentMultiplierBps()) >= r.crashBps;

    if (phase === 'betting') { return doBet(); }
    if (phase === 'flying' && !crashed) { return doCashOut(); }
    return doBet();
  }

  async function doBet() {
    const amt = Number(el.amount.value);
    if (!(amt >= 10 && amt <= 1000)) { toast('الرهان بين 10 و 1000 نقطة', 'bad'); return; }
    state.busy = true;
    try {
      const tx = await state.write.bet(ethers.parseUnits(String(amt), DEC));
      toast('الرهان فالسلسلة… كنستنى التأكيد');
      await tx.wait();
      toast('الرهان تسجل', 'good');
      state.myBet = ethers.parseUnits(String(amt), DEC);
      await refreshBalance();
    } catch (e) {
      toast(errMsg(e), 'bad');
    }
    state.busy = false;
    await tick();
  }

  async function doCashOut() {
    state.busy = true;
    try {
      const tx = await state.write.cashOut();
      toast('السحب فالسلسلة…');
      await tx.wait();
      toast('تبعت للسحب', 'good');
      state.cashed = true;
      await refreshBalance();
    } catch (e) {
      toast(errMsg(e), 'bad');
    }
    state.busy = false;
    await tick();
  }

  function errMsg(e) {
    const s = (e && (e.shortMessage || e.message)) || 'خطأ';
    if (/crashed/i.test(s)) return 'طارت قبل ما توصل المعاملة';
    if (/cooldown/i.test(s)) return 'مازال ما فاتش الوقت ديال الفوسيت';
    if (/insufficient funds/i.test(s)) return 'ما عندكش غاز كافي فالمحفظة';
    if (/not enough points/i.test(s)) return 'ما عندكش نقاط كافيين';
    return s.slice(0, 120);
  }

  async function tick() {
    if (!state.read) return;
    try {
      const r = await readRound();
      const mBps = await state.read.currentMultiplierBps();

      if (state.account) {
        const [b, c] = await Promise.all([
          state.read.bets(r.id, state.account),
          state.read.cashedOut(r.id, state.account)
        ]);
        state.myBet = b;
        state.cashed = c;
      }

      render(r, mBps);

      // anyone may lock once the betting window is over
      const now = Math.floor(Date.now() / 1000);
      if (phaseName(r.phase) === 'betting' && now >= r.bettingEndsAt && state.signer && !state.busy
          && state.lastLockTry !== r.id && r.totalBets > 0n) {
        state.lastLockTry = r.id;
        state.write.lock().then((tx) => tx.wait()).then(() => tick()).catch(() => {});
      }

      // auto cash-out
      const target = Number(el.auto.value);
      if (target >= 1.01 && phaseName(r.phase) === 'flying' && state.myBet > 0n && !state.cashed
          && Number(mBps) / 10000 >= target && state.signer && !state.busy && state.autoFired !== String(r.id)) {
        state.autoFired = String(r.id);
        doCashOut();
      }

      const key = r.id + ':' + r.phase;
      if (key !== state.roundKey) { state.roundKey = key; loadHistory(); }
    } catch (e) {
      // quiet: RPC hiccups
    }
  }

  // --------------------------------------------------------------- history

  async function loadHistory() {
    if (!state.read || !C.deployBlock) return;
    try {
      const evs = await state.read.queryFilter(state.read.filters.RoundLocked(), C.deployBlock || 0, 'latest');
      const last = evs.slice(-10).reverse();
      if (!last.length) { el.history.innerHTML = '<span class="muted">بعد أول جولة…</span>'; return; }
      el.history.innerHTML = last.map((e) => {
        const bps = Number(e.args[3]);
        const cls = bps < 15000 ? 'low' : bps < 30000 ? 'mid' : 'high';
        return '<span class="chip ' + cls + '" title="جولة ' + e.args[0] + '">' + fmtX(bps) + 'x</span>';
      }).join('');
    } catch (e) { /* ignore */ }
  }

  // ------------------------------------------------------------- verify

  async function verify() {
    const id = Number(el.vRound.value);
    if (!id) { toast('دخل رقم الجولة', 'bad'); return; }
    el.vOut.innerHTML = '<div class="vrow"><span class="k">كنقلب على الجولة…</span></div>';
    try {
      const evs = await state.read.queryFilter(state.read.filters.RoundLocked(id), C.deployBlock || 0, 'latest');
      if (!evs.length) {
        el.vOut.innerHTML = '<div class="vrow bad"><span class="k">الجولة</span><span class="v">ما لقيتها فالأحداث</span></div>';
        return;
      }
      const e = evs[0];
      const blockNo = Number(e.args[1]);
      const hash = e.args[2];
      const recorded = Number(e.args[3]);
      const recomputed = Number(await state.read.derive(id, hash));
      const ok = recorded === recomputed;
      el.vOut.innerHTML = [
        row('هاش البلوك', hash),
        row('البلوك', String(blockNo)),
        row('نقطة الطيران المسجلة', fmtX(recorded) + 'x'),
        row('إعادة الحساب على العقد', fmtX(recomputed) + 'x'),
        row('الحكم', ok ? 'مطابق ✓' : 'ماشي مطابق ✗', ok ? 'ok' : 'bad')
      ].join('');
    } catch (e) {
      el.vOut.innerHTML = '<div class="vrow bad"><span class="k">خطأ</span><span class="v">' + (e.message || '').slice(0, 80) + '</span></div>';
    }
  }

  function row(k, v, cls) {
    return '<div class="vrow ' + (cls || '') + '"><span class="k">' + k + '</span><span class="v">' + v + '</span></div>';
  }

  // ------------------------------------------------------------------ boot

  function boot() {
    el.contractAddr.textContent = C.address || 'ما تنشراتش بعد';
    if (C.address) el.contractLink.href = C.explorer + '/address/' + C.address;

    state.provider = new ethers.JsonRpcProvider(C.rpc, C.chainId, { staticNetwork: true });
    if (C.address) state.read = new ethers.Contract(C.address, ABI, state.provider);

    renderWallet();
    if (!keystore() && !state.account) el.walletHint.textContent = 'بلا محفظة ما تقدرش تلعب.';

    $('btnConnect').onclick = connectInjected;
    $('btnCreate').onclick = createWallet;
    $('btnCopy').onclick = async () => {
      try { await navigator.clipboard.writeText(el.addr.textContent); toast('تنسخ', 'good'); }
      catch (e) { toast(el.addr.textContent); }
    };
    $('btnExport').onclick = async () => {
      const ks = keystore();
      if (!ks) { toast('ما كايناش محفظة محفوظة', 'bad'); return; }
      const blob = new Blob([ks], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'crash-wallet-' + (state.account || JSON.parse(ks).address).slice(0, 10) + '.json';
      a.click();
      toast('تصدرات. حلها فبلاصة آمنة.', 'good');
    };
    $('btnClaim').onclick = async () => {
      if (!state.account) { toast('ربط ولا أنشئ محفظة أولاً', 'bad'); return; }
      if (!state.signer) { const s = await unlockKeystore(); if (!s) return; }
      state.busy = true;
      try {
        const tx = await state.write.claim();
        toast('كنطلب النقاط…');
        await tx.wait();
        toast('+1000 نقطة', 'good');
        await refreshBalance();
      } catch (e) { toast(errMsg(e), 'bad'); }
      state.busy = false;
    };
    $('btnOut').onclick = () => {
      state.signer = null; state.write = null; state.account = null;
      renderWallet(); el.balance.textContent = '—'; el.gas.textContent = '—';
      toast('تقفلت المحفظة');
    };

    document.querySelectorAll('#quick button').forEach((b) => {
      b.onclick = () => { el.amount.value = b.dataset.amt; };
    });

    el.action.onclick = onAction;
    el.vBtn.onclick = verify;

    // if a keystore exists, show its address without unlocking
    renderWallet();
    refreshGas().catch(() => {});

    if (!C.address) {
      el.phaseText.textContent = 'العقد ما تنشراتش بعد';
      return;
    }
    tick();
    setInterval(tick, 2000);
    setInterval(() => { refreshGas().catch(() => {}); }, 15000);
  }

  document.addEventListener('DOMContentLoaded', boot);
})();
