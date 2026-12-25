/* Crash — on-chain testnet build.
   Wallet is the account, points only, no server. The chart, tables and verify
   panel all read from the contract (or from the local stub with ?stub=1). */
(function () {
  'use strict';

  const C = window.CRASH_CONFIG || {};
  const LS = 'crash.onchain.keystore.v1';
  const LS_STUB = 'crash.stub.state.v1';
  const STUB = /(\?|&)stub=1/.test(location.search);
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
    'event RoundOpened(uint256 indexed roundId, uint256 bettingEndsAt)',
    'event RoundLocked(uint256 indexed roundId, uint256 blockNumberUsed, bytes32 blockHashUsed, uint256 crashBps, uint256 startedAt)',
    'event BetPlaced(uint256 indexed roundId, address indexed player, uint256 amount)',
    'event CashedOut(uint256 indexed roundId, address indexed player, uint256 stake, uint256 multiplierBps, uint256 payout)',
    'event RoundEnded(uint256 indexed roundId, uint256 crashBps)'
  ];

  const $ = (id) => document.getElementById(id);
  const el = {
    balance: $('balance'), walletBtn: $('walletBtn'), mult: $('mult'), note: $('chartnote'),
    canvas: $('chart'), stBets: $('stBets'), stTotal: $('stTotal'), stWin: $('stWin'),
    liveRows: $('liveRows'), histRows: $('histRows'), histRows2: $('histRows2'),
    histEmpty: $('histEmpty'), histEmpty2: $('histEmpty2'),
    histHead: $('histHead'), hsheet: $('hsheet'), hsheetClose: $('hsheetClose'),
    vRoundNo: $('vRoundNo'), vHash: $('vHash'), vCrash: $('vCrash'), vRecomputed: $('vRecomputed'),
    vRound: $('vRound'), vBtn: $('vBtn'), vOut: $('vOut'), vScan: $('vScan'), contractLine: $('contractLine'),
    modal: $('modal'), modalTitle: $('modalTitle'), modalDesc: $('modalDesc'), modalPass: $('modalPass'),
    modalOk: $('modalOk'), modalCancel: $('modalCancel'), modalErr: $('modalErr'),
    wsheet: $('wsheet'), wsheetClose: $('wsheetClose'), wNone: $('wNone'), wHave: $('wHave'),
    addr: $('addr'), gas: $('gas'), walletHint: $('walletHint'), walletHint2: $('walletHint2'),
    toast: $('toast'), addBet: $('addBet'), tnc: $('tncBtn')
  };

  const RPCS = [C.rpc || 'https://sepolia.base.org',
    'https://base-sepolia-rpc.publicnode.com',
    'https://base-sepolia.gateway.tenderly.co',
    'https://84532.rpc.thirdweb.com'].filter(Boolean);
  let rpcIdx = 0;

  const S = {
    errors: 0,
    provider: null, read: null, signer: null, write: null, account: null,
    round: null, myBet: 0n, cashed: false, balance: 0n,
    lockTried: 0, busy: false, autoFired: '', lastRoundKey: '',
    keeperBusy: false, keeperAt: {}, keeperErr: null, lastOk: 0, backoffUntil: 0, staleNote: false,
    crashSeen: { round: -1, at: 0 }, openingRound: -1, nextRoundIn: 0,
    slots: { 1: { amount: 3, placed: 0n }, 2: { amount: 3, placed: 0n } },
    autoplay: { 1: 0, 2: 0 },
    liveCache: { id: -1, key: '', rows: [] }, histCache: { at: 0, rows: [] }
  };

  /* ------------------------------------------------------------------ utils */

  let statusTimer = null;
  function status(msg, kind, sticky) {
    const el2 = document.getElementById('status');
    if (!el2) return;
    if (!msg) { el2.hidden = true; return; }
    el2.textContent = msg;
    el2.className = 'status' + (kind ? ' ' + kind : '');
    el2.hidden = false;
    clearTimeout(statusTimer);
    if (!sticky) statusTimer = setTimeout(() => { el2.hidden = true; }, 6000);
  }

  function toast(msg, kind) {
    el.toast.textContent = msg;
    el.toast.className = 'toast show' + (kind ? ' ' + kind : '');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.toast.className = 'toast'; }, 4000);
  }
  const fmtPts = (v) => Number(v) / 1e18;
  const fmt2 = (n) => (Math.round(n * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmt0 = (n) => (Math.round(n * 100) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 });
  const fmtX = (bps) => (Number(bps) / 10000).toFixed(2);
  const short = (h) => (h ? h.slice(0, 10) + '…' + h.slice(-6) : '—');
  const mask = (a) => '*******' + (a || '').slice(-2).toLowerCase();

  function askPassword(title, desc) {
    return new Promise((resolve) => {
      el.modalTitle.textContent = title;
      el.modalDesc.textContent = desc || '';
      el.modalErr.textContent = '';
      el.modalPass.value = '';
      el.modal.hidden = false;
      setTimeout(() => el.modalPass.focus(), 40);
      const done = (v) => {
        el.modal.hidden = true;
        el.modalOk.onclick = null; el.modalCancel.onclick = null; el.modalPass.onkeydown = null;
        resolve(v);
      };
      el.modalOk.onclick = () => done(el.modalPass.value || null);
      el.modalCancel.onclick = () => done(null);
      el.modalPass.onkeydown = (e) => { if (e.key === 'Enter') done(el.modalPass.value || null); };
    });
  }

  /* ------------------------------------------------------------------ chart */

  const cv = el.canvas;
  const ctx = cv.getContext('2d');
  let W = 0, H = 0;

  function sizeChart() {
    const r = cv.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    W = Math.max(120, r.width); H = Math.max(80, r.height);
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  const MOUNTAIN_A = [0.34, 0.46, 0.40, 0.58, 0.50, 0.66, 0.54, 0.44, 0.62, 0.48, 0.70, 0.56, 0.42, 0.52, 0.38];
  const MOUNTAIN_B = [0.20, 0.30, 0.24, 0.38, 0.30, 0.44, 0.34, 0.26, 0.40, 0.28, 0.46, 0.32, 0.22, 0.30, 0.18];

  function mountains(points, baseY, color, scale) {
    ctx.beginPath();
    ctx.moveTo(0, H);
    ctx.lineTo(0, baseY);
    const step = W / (points.length - 1);
    points.forEach((p, i) => {
      const y = baseY - p * H * scale;
      ctx.lineTo(i * step, y);
      if (i < points.length - 1) ctx.lineTo(i * step + step / 2, y - p * H * scale * 0.35);
    });
    ctx.lineTo(W, baseY);
    ctx.lineTo(W, H);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
  }

  function grid() {
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,.055)';
    ctx.setLineDash([4, 6]);
    ctx.lineWidth = 1;
    for (let i = 1; i <= 4; i++) {
      const y = (H / 5) * i;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.fillStyle = 'rgba(255,255,255,.10)';
    for (let i = 1; i <= 4; i++) {
      for (let x = 10; x < W; x += 46) {
        ctx.beginPath(); ctx.arc(x, (H / 5) * i, 1.1, 0, 7); ctx.fill();
      }
    }
    ctx.restore();
  }

  function drawPlane(x, y, ang, sc) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(ang);
    ctx.scale(sc, sc);

    const glow = ctx.createRadialGradient(0, 0, 2, 0, 0, 30);
    glow.addColorStop(0, 'rgba(255,196,92,.45)');
    glow.addColorStop(1, 'rgba(255,196,92,0)');
    ctx.fillStyle = glow;
    ctx.beginPath(); ctx.arc(0, 0, 30, 0, 7); ctx.fill();

    ctx.fillStyle = '#E8942F';
    ctx.beginPath();
    ctx.moveTo(-13, 7); ctx.lineTo(9, 7); ctx.lineTo(11, 10.5); ctx.lineTo(-11, 10.5); ctx.closePath(); ctx.fill();

    ctx.fillStyle = '#F2A93C';
    ctx.beginPath();
    ctx.moveTo(-17, 0);
    ctx.quadraticCurveTo(-10, -4.6, 10, -4.6);
    ctx.quadraticCurveTo(15, -4.6, 15, 0);
    ctx.quadraticCurveTo(15, 4.6, 10, 4.6);
    ctx.quadraticCurveTo(-10, 4.6, -17, 0);
    ctx.closePath(); ctx.fill();

    ctx.fillStyle = '#FFC65C';
    ctx.beginPath();
    ctx.moveTo(-14, -10.5); ctx.lineTo(10, -10.5); ctx.lineTo(8, -7); ctx.lineTo(-12, -7); ctx.closePath(); ctx.fill();

    ctx.strokeStyle = '#C97A1E'; ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.moveTo(-8, -7); ctx.lineTo(-8, 7);
    ctx.moveTo(4, -7); ctx.lineTo(4, 7);
    ctx.stroke();

    ctx.fillStyle = '#E8942F';
    ctx.beginPath();
    ctx.moveTo(-15, 0); ctx.lineTo(-22, -8); ctx.lineTo(-13, -2.2); ctx.closePath(); ctx.fill();

    ctx.fillStyle = '#2A1B08';
    ctx.beginPath(); ctx.ellipse(-1, -4.2, 3.4, 1.9, 0, 0, 7); ctx.fill();

    ctx.strokeStyle = '#FFE7B8'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(15.5, -7.5); ctx.lineTo(15.5, 7.5); ctx.stroke();

    ctx.fillStyle = '#3A2A16';
    ctx.beginPath(); ctx.arc(-4, 11.6, 2.1, 0, 7); ctx.arc(5, 11.6, 2.1, 0, 7); ctx.fill();

    ctx.restore();
  }

  function drawDebris(x, y) {
    ctx.save();
    ctx.strokeStyle = 'rgba(240,101,20,.9)';
    ctx.lineWidth = 2.5;
    ctx.beginPath(); ctx.moveTo(x - 60, y + 14); ctx.lineTo(x - 6, y + 1); ctx.stroke();
    const bits = [[6, -12], [18, 6], [-12, -18], [26, -6], [2, 16], [-20, 8], [34, 14], [-4, -26], [14, 22], [40, -2]];
    ctx.fillStyle = '#ffffff';
    bits.forEach(([dx, dy], i) => {
      const w = i % 3 === 0 ? 5 : 3;
      ctx.save();
      ctx.translate(x + dx, y + dy);
      ctx.rotate((i * 37 * Math.PI) / 180);
      ctx.fillRect(0, 0, w, w * 0.62);
      ctx.restore();
    });
    ctx.restore();
  }

  const xOf = (u) => 26 + (W - 26 - (W > 600 ? 235 : 92)) * (1 - Math.exp(-2.2 * u)) / (1 - Math.exp(-2.2));
  const yOf = (u) => (H - 30) - (H - 58) * u;

  function drawChart(r, mBps, nowMs) {
    if (!W) sizeChart();
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#141B3F';
    ctx.fillRect(0, 0, W, H);
    mountains(MOUNTAIN_B, H - 6, '#1B2450', 0.55);
    mountains(MOUNTAIN_A, H - 2, '#232C5E', 0.42);
    grid();

    const phase = r ? r.phase : 0;
    const flying = phase === 2;
    const crashBps = r ? Number(r.crashBps) : 0;
    const crashed = flying && Number(mBps) >= crashBps;
    const m = flying ? Math.max(1, Number(mBps) / 10000) : 1;
    const u = Math.min(0.985, (m - 1) / m);

    // curve
    const N = 46;
    const pts = [];
    for (let i = 0; i <= N; i++) {
      const s = (u * i) / N;
      pts.push([xOf(s), yOf(s)]);
    }
    if (u > 0.002) {
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      pts.forEach((p) => ctx.lineTo(p[0], p[1]));
      ctx.lineTo(pts[pts.length - 1][0], H - 4);
      ctx.lineTo(pts[0][0], H - 4);
      ctx.closePath();
      const g = ctx.createLinearGradient(0, yOf(u), 0, H);
      g.addColorStop(0, 'rgba(240,101,20,.55)');
      g.addColorStop(1, 'rgba(240,101,20,0)');
      ctx.fillStyle = g;
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      pts.forEach((p) => ctx.lineTo(p[0], p[1]));
      ctx.strokeStyle = '#F5C518';
      ctx.lineWidth = 3;
      ctx.lineJoin = 'round';
      ctx.stroke();

      // dashed trail
      ctx.save();
      ctx.setLineDash([5, 7]);
      ctx.strokeStyle = 'rgba(255,214,120,.55)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1] + 7) : ctx.moveTo(p[0], p[1] + 7)));
      ctx.stroke();
      ctx.restore();
    }

    const px = xOf(u), py = yOf(u);
    if (crashed) {
      drawDebris(px, py);
    } else {
      const u0 = Math.max(0, u - 0.02);
      const ang = Math.atan2(py - yOf(u0), Math.max(1, px - xOf(u0))) * 0.8;
      drawPlane(px, py, ang, W > 600 ? 1.8 : 1.3);
    }

    // multiplier text
    if (phase === 0 || phase === 3) {
      el.mult.textContent = '1.00x';
    } else if (crashed) {
      el.mult.textContent = String(Math.floor(crashBps / 10000));
    } else {
      el.mult.textContent = fmtX(mBps) + 'x';
    }
  }

  /* ----------------------------------------------------------------- wallet */

  const keystore = () => { try { return localStorage.getItem(LS); } catch (e) { return null; } };

  function setSigner(s) {
    S.signer = s;
    S.account = s.address;
    S.write = S.read ? new ethers.Contract(C.address, ABI, s) : null;
    renderWallet();
    refresh();
  }

  async function unlock() {
    const ks = keystore();
    if (!ks) return null;
    if (S.signer) return S.signer;
    const pass = await askPassword('Unlock wallet', 'The password you set when the wallet was created.');
    if (!pass) return null;
    status('Unlocking the wallet on this device…', '', true);
    try {
      const w = await ethers.Wallet.fromEncryptedJson(ks, pass);
      setSigner(w.connect(S.provider));
      status('Wallet unlocked', 'good');
      return S.signer;
    } catch (e) { status('That password did not open the wallet. Try again.', 'bad', true); return null; }
  }

  async function createWallet() {
    const pass = await askPassword('New wallet', 'Choose a password. It encrypts the key on this device; without it the wallet cannot be recovered.');
    if (!pass) return;
    if (pass.length < 6) { toast('Use at least 6 characters', 'bad'); return; }
    status('Creating and encrypting the wallet…', '', true);
    const w = ethers.Wallet.createRandom();
    try { localStorage.setItem(LS, await w.encrypt(pass)); } catch (e) { toast('Browser refused to store the wallet', 'bad'); }
    setSigner(w.connect(S.provider));
    status('Wallet created. Next: get testnet gas, then press +1000 PTS.', 'good', true);
  }

  async function connectInjected() {
    if (!window.ethereum) { toast('No browser wallet found. Generate one here.', 'bad'); return; }
    try {
      const bp = new ethers.BrowserProvider(window.ethereum);
      await bp.send('eth_requestAccounts', []);
      try { await bp.send('wallet_switchEthereumChain', [{ chainId: C.chainIdHex }]); }
      catch (e) {
        await bp.send('wallet_addEthereumChain', [{
          chainId: C.chainIdHex, chainName: C.chainName,
          nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
          rpcUrls: [C.rpc], blockExplorerUrls: [C.explorer]
        }]);
      }
      setSigner(await bp.getSigner());
      toast('Wallet connected', 'good');
    } catch (e) { toast('Could not connect the wallet', 'bad'); }
  }

  async function refreshGas() {
    if (!S.account) { el.gas.textContent = '—'; return; }
    try {
      const b = await S.provider.getBalance(S.account);
      const eth = Number(ethers.formatEther(b));
      el.gas.textContent = eth.toFixed(5) + ' ETH';
      el.gas.style.color = b === 0n ? '#ff8080' : '';
      const box = document.getElementById('gasbox');
      if (box) box.hidden = b !== 0n;
      S.noGas = b === 0n;
    } catch (e) { el.gas.textContent = '—'; }
  }

  function renderWallet() {
    const ks = keystore();
    const addr = S.account || (ks ? JSON.parse(ks).address : null);
    el.walletBtn.textContent = addr ? addr.slice(0, 6) + '…' + addr.slice(-4) : 'CONNECT WALLET';
    if (!addr) { el.wNone.hidden = false; el.wHave.hidden = true; return; }
    el.wNone.hidden = true; el.wHave.hidden = false;
    el.addr.textContent = addr;
    el.walletHint2.textContent = S.signer ? '' : 'Wallet locked — press +1000 PTS to unlock it.';
    refreshGas();
  }

  /* ------------------------------------------------------------------ data */

  // The public Base Sepolia RPC caps eth_getLogs at a 200-block range.
  async function logs(filter, fromBlock, maxChunks) {
    const latest = await S.provider.getBlockNumber();
    const floor = Math.max(Number(fromBlock || C.deployBlock || 0), latest - 200 * (maxChunks || 12));
    const out = [];
    for (let start = floor; start <= latest; start += 200) {
      const end = Math.min(start + 199, latest);
      try { out.push(...await S.read.queryFilter(filter, start, end)); } catch (e) { /* skip a bad window */ }
    }
    return out;
  }

  const isChain = !STUB && !!C.address;

  const chain = {
    async refresh() {
      const r = await S.read.round();
      const mBps = await S.read.currentMultiplierBps();
      const out = {
        id: Number(r[0]), phase: Number(r[1]), bettingEndsAt: Number(r[2]), startedAt: Number(r[3]),
        blockNumberUsed: Number(r[4]), crashBps: r[5], blockHashUsed: r[6],
        totalBets: r[7], bettors: Number(r[8]), multBps: mBps
      };
      if (S.account) {
        out.myBet = await S.read.bets(out.id, S.account);
        out.cashed = await S.read.cashedOut(out.id, S.account);
        out.balance = await S.read.balance(S.account);
      }
      return out;
    },
    async liveRows(id) {
      const [bets, outs] = await Promise.all([
        logs(S.read.filters.BetPlaced(id), C.deployBlock, 3),
        logs(S.read.filters.CashedOut(id), C.deployBlock, 3)
      ]);
      const by = {};
      bets.forEach((e) => {
        const a = e.args[1];
        by[a] = by[a] || { addr: a, stake: 0, odds: 0, win: 0 };
        by[a].stake += Number(e.args[2]) / 1e18;
      });
      outs.forEach((e) => {
        const a = e.args[1];
        by[a] = by[a] || { addr: a, stake: Number(e.args[2]) / 1e18, odds: 0, win: 0 };
        by[a].odds = Number(e.args[3]) / 10000;
        by[a].win = Number(e.args[4]) / 1e18;
      });
      return Object.values(by).sort((x, y) => y.stake - x.stake);
    },
    async history() {
      if (!S.account) return [];
      const [mine, locks, outs] = await Promise.all([
        logs(S.read.filters.BetPlaced(null, S.account), C.deployBlock, 6),
        logs(S.read.filters.RoundLocked(), C.deployBlock, 6),
        logs(S.read.filters.CashedOut(null, S.account), C.deployBlock, 6)
      ]);
      const crash = {}; locks.forEach((e) => { crash[Number(e.args[0])] = Number(e.args[3]); });
      const odds = {}; outs.forEach((e) => { odds[Number(e.args[0])] = { o: Number(e.args[3]) / 10000, w: Number(e.args[4]) / 1e18 }; });
      const rows = {};
      for (const e of mine) {
        const id = Number(e.args[0]);
        rows[id] = rows[id] || { id, ts: 0, bet: 0, odds: 0, win: 0, crash: crash[id] || 0 };
        rows[id].bet += Number(e.args[2]) / 1e18;
        if (odds[id]) { rows[id].odds = odds[id].o; rows[id].win = odds[id].w; }
      }
      return Object.values(rows).sort((a, b) => b.id - a.id).slice(0, 30);
    },
    async claim() { const tx = await S.write.claim(); await tx.wait(); },
    async openRound() { const tx = await S.write.openRound(); await tx.wait(); },
    async bet(amt) { const tx = await S.write.bet(ethers.parseUnits(String(amt), DEC)); await tx.wait(); },
    async cashOut() { const tx = await S.write.cashOut(); await tx.wait(); },
    async lock() { const tx = await S.write.lock(); await tx.wait(); },
    async settle() { const tx = await S.write.settle(); await tx.wait(); },
    async derive(id, hash) { return Number(await S.read.derive(id, hash)); },
    async roundEvent(id) {
      const evs = await logs(S.read.filters.RoundLocked(id), C.deployBlock, 30);
      return evs.length ? evs[0] : null;
    }
  };

  /* stub: same shapes, local simulation, only with ?stub=1 */
  const stub = (function () {
    let st = null;
    const load = () => {
      try { st = JSON.parse(localStorage.getItem(LS_STUB)); } catch (e) { st = null; }
      if (!st) st = { id: 137, phase: 1, t0: Date.now(), bets: 0, total: 0, crash: 0, myBet: 0, cashed: false, bal: 1000, hist: seed() };
      return st;
    };
    function seed() {
      const out = [];
      let t = Date.now() - 3600e3;
      for (let i = 0; i < 8; i++) {
        const crash = [12400, 27100, 10500, 51200, 18800, 124000, 14200, 33500][i];
        out.push({ id: 129 + i, ts: t, bet: [50, 100, 20, 200, 40, 10, 80, 100][i], odds: [1.18, 2.4, 0, 4.2, 0, 9.8, 0, 2.1][i], win: 0, crash });
        t += 420e3;
      }
      return out;
    }
    const save = () => { try { localStorage.setItem(LS_STUB, JSON.stringify(st)); } catch (e) {} };
    const mult = () => {
      const s = load();
      if (s.phase !== 2) return 10000;
      const el2 = (Date.now() - s.t0) / 1000;
      return Math.round(10000 * Math.exp(0.05 * el2));
    };
    return {
      async refresh() {
        const s = load();
        const now = Date.now();
        if (s.phase === 1 && now - s.t0 > 12000) {
          s.phase = 2; s.t0 = now;
          s.crash = Math.round((0.97 / (1 - Math.random() * 0.98)) * 10000);
          if (s.crash < 10000) s.crash = 10000;
          if (s.crash > 1000000) s.crash = 1000000;
          save();
        }
        if (s.phase === 2 && mult() >= s.crash) {
          if (!s.crashAt) {
            s.crashAt = now;
            s.hist.unshift({ id: s.id, ts: now, bet: s.myBet, odds: s.cashed ? 1 : 0, win: 0, crash: s.crash });
            s.hist = s.hist.slice(0, 30);
            save();
          } else if (now - s.crashAt > 4500) {
            s.id += 1; s.phase = 1; s.t0 = now; s.myBet = 0; s.cashed = false; s.bets = 0; s.total = 0; s.crashAt = 0;
            save();
          }
        }
        return {
          id: s.id, phase: s.phase,
          bettingEndsAt: Math.floor((s.t0 + 12000) / 1000),
          startedAt: Math.floor(s.t0 / 1000),
          blockNumberUsed: 0, crashBps: s.crash, blockHashUsed: '',
          totalBets: BigInt(Math.round(s.total)) * 10n ** 18n, bettors: s.bets,
          multBps: mult(), myBet: BigInt(Math.round(s.myBet)) * 10n ** 18n,
          cashed: s.cashed, balance: BigInt(Math.round(s.bal)) * 10n ** 18n
        };
      },
      async liveRows() {
        const names = ['0x1a', '0x2b', '0x3c', '0x4d', '0x5e', '0x6f', '0x7a', '0x8b', '0x9c', '0xad', '0xbe', '0xcf'];
        return names.map((n, i) => ({
          addr: n, stake: [1547, 197.8, 185.2, 125.9, 109.5, 94.6, 92.6, 91.2, 87.6, 74.6, 73, 63][i],
          odds: i % 3 === 0 ? 0 : 1.6, win: i % 3 === 0 ? 0 : 0
        }));
      },
      async history() { return load().hist; },
      async claim() { const s = load(); s.bal = Math.min(10000, s.bal + 1000); save(); },
      async openRound() {},
      async bet(amt) { const s = load(); s.bal -= amt; s.myBet += amt; s.bets += 1; s.total += amt; save(); },
      async cashOut() { const s = load(); const m = mult() / 10000; s.bal += s.myBet * m; s.cashed = true; s.hist.unshift({ id: s.id, ts: Date.now(), bet: s.myBet, odds: m, win: s.myBet * m, crash: 0 }); save(); },
      async lock() {},
      async settle() {},
      async derive() { return load().crash; },
      async roundEvent() { const s = load(); return { args: [BigInt(s.id), 0n, '0x' + 'ab'.repeat(32), BigInt(s.crash), 0n] }; }
    };
  })();

  const A = isChain ? chain : stub;

  /* ------------------------------------------------------------------- UI */

  function phaseName(p) { return ['idle', 'betting', 'flying', 'ended'][p] || 'idle'; }

  function render(r) {
    S.round = r;
    const phase = phaseName(r.phase);
    const crashed = phase === 'flying' && Number(r.multBps) >= Number(r.crashBps);

    drawChart(r, r.multBps, Date.now());

    const left = Math.max(0, (r.bettingEndsAt || 0) - Math.floor(Date.now() / 1000));
    const finished = crashed || phase === 'ended';
    if (finished && S.crashSeen.round !== r.id) S.crashSeen = { round: r.id, at: Date.now() };
    if (!finished && S.crashSeen.round === r.id && phase === 'betting') S.crashSeen = { round: -1, at: 0 };
    const nextIn = finished ? Math.max(0, 5 - Math.floor((Date.now() - S.crashSeen.at) / 1000)) : 0;
    S.nextRoundIn = nextIn;
    if (phase === 'betting') el.note.textContent = 'ROUND #' + r.id + ' · COUNTDOWN · ' + left + 's';
    else if (phase === 'flying' && !crashed) el.note.textContent = 'ROUND #' + r.id + ' · FLYING';
    else if (crashed) el.note.textContent = 'ROUND #' + r.id + ' · CRASHED AT ' + fmtX(r.crashBps) + 'x · NEXT ROUND IN ' + nextIn + 's';
    else if (phase === 'ended') el.note.textContent = 'ROUND #' + r.id + ' · NEXT ROUND IN ' + nextIn + 's';
    else el.note.textContent = 'ROUND #' + r.id + ' · READY';
    // never let a stalled RPC look like a frozen game
    if (isChain && S.staleNote) {
      if (Date.now() - S.lastOk > 12000) el.note.textContent += ' · RECONNECTING…';
      else S.staleNote = false;
    }

    el.balance.textContent = r.balance !== undefined ? fmt2(fmtPts(r.balance)) : '—';

    const canBet = phase === 'betting' || phase === 'idle' || phase === 'ended' || crashed;
    const inFlight = phase === 'flying' && !crashed && Number(r.myBet || 0) > 0 && !r.cashed;
    S.inFlight = inFlight;
    document.querySelectorAll('.place').forEach((b) => {
      const first = b.dataset.place === '1';
      const cash = inFlight && first;
      b.classList.toggle('cash', cash);
      b.disabled = cash ? false : (!canBet || (inFlight && !first));
      if (cash) { b.innerHTML = 'CASH OUT<small>' + fmtX(r.multBps) + 'x · ' + fmt0(Number(r.myBet) / 1e18) + ' pts</small>'; return; }
      if (inFlight) { b.innerHTML = 'PLACE A BET<small>(on the next round)</small>'; return; }
      b.innerHTML = canBet ? 'PLACE A BET' : 'PLACE A BET<small>(on the next round)</small>';
    });


    // live bets
    const liveKey = r.id + ':' + String(r.totalBets);
    if (liveKey !== S.liveCache.key) {
      S.liveCache.key = liveKey;
      S.liveCache.id = r.id;
      A.liveRows(r.id).then((rows) => { S.liveCache.rows = rows; paintLive(rows, r); }).catch(() => {});
    } else {
      paintLive(S.liveCache.rows, r);
    }
  }

  function paintLive(rows, r) {
    const bets = rows.length ? rows : [];
    el.stBets.textContent = String(Math.max(r.bettors || 0, bets.length));
    el.stTotal.textContent = fmt0(Number(r.totalBets) / 1e18) + ' pts';
    const win = bets.reduce((s, b) => s + (b.win || 0), 0);
    el.stWin.textContent = fmt0(win) + ' pts';
    if (!bets.length) {
      el.liveRows.innerHTML = (r.bettors || 0) === 0
        ? '<div class="row"><span class="u">—</span><span class="o zero">x0</span><span class="b">0</span><span class="w zero">0</span></div>'
        : '';
      return;
    }
    el.liveRows.innerHTML = bets.slice(0, 40).map((b) => {
      const o = b.odds ? 'x' + b.odds.toFixed(2) : 'x0';
      return '<div class="row"><span class="u">' + mask(b.addr) + '</span>' +
        '<span class="o' + (b.odds ? '' : ' zero') + '">' + o + '</span>' +
        '<span class="b">' + fmt0(b.stake) + '</span>' +
        '<span class="w' + (b.win ? '' : ' zero') + '">' + fmt0(b.win || 0) + '</span></div>';
    }).join('');
  }

  function paintHistory(rows) {
    const withRows = rows && rows.length;
    [el.histEmpty, el.histEmpty2].forEach((e) => { if (e) e.style.display = withRows ? 'none' : 'flex'; });
    const html = (rows || []).map((x) => {
      const d = new Date(x.ts || Date.now());
      const date = d.toLocaleDateString('en-GB');
      const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
      return '<div class="row h"><span>' + date + '</span><span>' + time + '</span><span>' + x.id + '</span>' +
        '<span>' + fmt0(x.bet) + '</span><span>' + (x.odds ? 'x' + x.odds.toFixed(2) : 'x0') + '</span>' +
        '<span>' + fmt0(x.win || 0) + '</span><span class="crash">' + (x.crash ? fmtX(x.crash) + 'x' : '—') + '</span></div>';
    }).join('');
    if (el.histRows) el.histRows.innerHTML = html;
    if (el.histRows2) el.histRows2.innerHTML = html;
  }

  async function refresh() {
    if (!A || (isChain && !S.read)) return;
    if (S.backoffUntil && Date.now() < S.backoffUntil) return;
    try {
      const r = await A.refresh();
      render(r);

      // ---- keeper: the page drives the round cycle on its own ----------------
      // betting window over  -> lock (fixes the crash point from the block hash)
      // multiplier past crash -> settle (ends the round, records the crash)
      // round ended          -> open the next round
      // Each step retries every few seconds: a revert or a dropped RPC is not fatal.
      const nowSec = Math.floor(Date.now() / 1000);
      const ph = phaseName(r.phase);
      const crashedNow = ph === 'flying' && Number(r.multBps) >= Number(r.crashBps);
      // a tx receipt that never comes must not freeze the cycle
      if (S.keeperBusy && Date.now() - (S.keeperStartedAt || 0) > 20000) S.keeperBusy = false;
      if (isChain && S.signer && !S.busy && !S.keeperBusy) {
        if (ph === 'betting' && nowSec >= r.bettingEndsAt) keeper('lock:' + r.id, A.lock);
        else if (crashedNow) keeper('settle:' + r.id, A.settle);
        else if (ph === 'ended') keeper('open:' + r.id, A.openRound);
      }
      S.lastOk = Date.now();

      // autoplay
      const phase = phaseName(r.phase);
      if (phase === 'flying' && r.myBet > 0n && !r.cashed && S.autoFired !== String(r.id)) {
        for (const k of [1, 2]) {
          const target = S.autoplay[k];
          if (target && Number(r.multBps) / 10000 >= target && S.signer) {
            S.autoFired = String(r.id);
            await A.cashOut().catch(() => {});
            toast('Auto cash-out at ' + fmtX(r.multBps) + 'x', 'good');
          }
        }
      }

      if (r.id !== S.lastRoundKey || Date.now() - S.histCache.at > 45000) {
        S.lastRoundKey = r.id;
        S.histCache.at = Date.now();
        A.history().then(paintHistory).catch(() => {});
      }
      S.errors = 0;
    } catch (e) {
      S.errors = (S.errors || 0) + 1;
      const msg = String((e && (e.shortMessage || e.message)) || '');
      if (/429|rate.?limit|too many|timeout|failed to fetch|network/i.test(msg) || S.errors >= 2) {
        if (RPCS.length > 1) rotateRpc();
        S.backoffUntil = Date.now() + 4000;
      }
      if (S.errors >= 2) S.staleNote = true;
    }
  }

  // One keeper step at a time, retried every 4s until it lands.
  function keeper(key, fn) {
    const now = Date.now();
    if (now - (S.keeperAt[key] || 0) < 4000) return;
    S.keeperAt[key] = now;
    if (Object.keys(S.keeperAt).length > 60) S.keeperAt = { [key]: now };
    S.keeperBusy = true;
    S.keeperStartedAt = now;
    fn().then(() => {
      S.keeperBusy = false; S.keeperErr = null;
      setTimeout(refresh, 600);
    }).catch((e) => {
      S.keeperBusy = false;
      S.keeperErr = (e && (e.shortMessage || e.message)) || 'err';
    });
  }

  /* ----------------------------------------------------------------- acts */

  async function placeBet(slot) {
    if (S.busy) return;
    const s0 = await ensureSigner();
    if (!s0) return;
    const amt = Number(S.slots[slot].amount);
    if (!(amt >= 3)) { toast('Minimum stake is 3 points', 'bad'); return; }
    S.busy = true;
    status('Sending the bet…', '', true);
    try {
      await A.bet(amt);
      status('Bet placed: ' + fmt0(amt) + ' pts', 'good');
      S.slots[slot].placed = BigInt(Math.round(amt)) * 10n ** 18n;
      await refresh();
    } catch (e) { status(errMsg(e), 'bad', true); }
    S.busy = false;
  }

  function errMsg(e) {
    const s = (e && (e.shortMessage || e.message)) || 'error';
    if (/crashed/i.test(s)) return 'Crashed before the transaction landed';
    if (/cooldown/i.test(s)) return 'Faucet cooldown, try again later';
    if (/insufficient funds/i.test(s)) { openWallet(); return 'This wallet needs testnet gas first — tap GET TEST ETH in the wallet panel'; }
    if (/not enough points/i.test(s)) return 'Not enough points';
    if (/round still running|not betting|betting closed/i.test(s)) return 'That round already closed';
    return s.slice(0, 110);
  }

  async function cashOutAll() {
    const s0 = await ensureSigner();
    if (!s0) return;
    S.busy = true;
    status('Cashing out…', '', true);
    try { await A.cashOut(); status('Cashed out', 'good'); await refresh(); }
    catch (e) { status(errMsg(e), 'bad', true); }
    S.busy = false;
  }

  async function ensureSigner() {
    if (S.signer) return S.signer;
    if (keystore()) return unlock();
    openWallet();
    return null;
  }

  function openWallet() { el.wsheet.hidden = false; }
  function closeWallet() { el.wsheet.hidden = true; }

  async function doVerify(id) {
    const rid = Number(id || el.vRound.value);
    if (!rid) { toast('Enter a round id', 'bad'); return; }
    el.vOut.innerHTML = '<div class="vline"><span class="k">looking up round…</span></div>';
    try {
      const ev = await A.roundEvent(rid);
      if (!ev) { el.vOut.innerHTML = '<div class="vline bad"><span class="k">round</span><span class="v">not found</span></div>'; return; }
      const blockNo = Number(ev.args[1]);
      const hash = ev.args[2];
      const recorded = Number(ev.args[3]);
      const recomputed = Number(await A.derive(rid, hash));
      const ok = recorded === recomputed;
      el.vRoundNo.textContent = String(rid);
      el.vHash.textContent = hash && hash !== '0x' + '0'.repeat(64) ? short(hash) : '—';
      el.vCrash.textContent = fmtX(recorded) + 'x';
      el.vRecomputed.textContent = fmtX(recomputed) + 'x';
      if (isChain && hash) el.vScan.href = C.explorer + '/block/' + blockNo;
      el.vOut.innerHTML = [
        line('block hash', hash),
        line('block number', String(blockNo)),
        line('crash recorded on-chain', fmtX(recorded) + 'x'),
        line('recomputed by the contract', fmtX(recomputed) + 'x'),
        line('verdict', ok ? 'MATCH ✓' : 'MISMATCH ✗', ok ? 'ok' : 'bad')
      ].join('');
    } catch (e) {
      el.vOut.innerHTML = '<div class="vline bad"><span class="k">error</span><span class="v">' + (e.message || '').slice(0, 70) + '</span></div>';
    }
  }
  const line = (k, v, cls) => '<div class="vline ' + (cls || '') + '"><span class="k">' + k + '</span><span class="v">' + v + '</span></div>';

  /* ----------------------------------------------------------------- boot */

  function rotateRpc() {
    rpcIdx = (rpcIdx + 1) % RPCS.length;
    S.provider = new ethers.JsonRpcProvider(RPCS[rpcIdx], C.chainId || 84532, { staticNetwork: true, timeout: 8000 });
    if (C.address) S.read = new ethers.Contract(C.address, ABI, S.provider);
    if (S.signer && S.signer.privateKey) {
      S.signer = new ethers.Wallet(S.signer.privateKey, S.provider);
      S.write = new ethers.Contract(C.address, ABI, S.signer);
    }
    S.errors = 0;
    S.liveCache.key = '';
  }

  function boot() {
    if (C.address) {
      el.contractLine.innerHTML = 'Contract: <a style="color:#9fd0ff" href="' + C.explorer + '/address/' + C.address + '" target="_blank" rel="noopener">' + C.address.slice(0, 10) + '…' + C.address.slice(-6) + '</a>';
    } else {
      el.contractLine.textContent = 'Contract: not deployed yet (stub mode)';
    }
    if (STUB || !C.address) {
      const b = document.createElement('div');
      b.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:60;background:#F0A014;color:#000;font:700 10px Roboto,Arial;padding:3px;text-align:center;letter-spacing:1px';
      b.textContent = 'STUB MODE — NO CHAIN, LOCAL SIMULATION';
      document.body.appendChild(b);
    }

    if (C.address && window.ethers) {
      S.provider = new ethers.JsonRpcProvider(RPCS[0], C.chainId, { staticNetwork: true, timeout: 8000 });
      S.read = new ethers.Contract(C.address, ABI, S.provider);
    } else if (window.ethers) {
      S.provider = new ethers.JsonRpcProvider(C.rpc || 'https://sepolia.base.org', C.chainId || 84532, { staticNetwork: true });
    }

    sizeChart();
    window.addEventListener('resize', () => { sizeChart(); drawChart(S.round, S.round ? S.round.multBps : 10000); });

    el.walletBtn.onclick = openWallet;
    el.wsheetClose.onclick = closeWallet;
    $('btnConnect').onclick = connectInjected;
    $('btnCreate').onclick = createWallet;
    $('btnCopy2').onclick = async () => {
      try { await navigator.clipboard.writeText(el.addr.textContent); toast('Address copied — paste it in the faucet', 'good'); }
      catch (e) { toast('Copy this address: ' + el.addr.textContent); }
    };
    const f2 = document.getElementById('faucet2');
    if (f2) { f2.href = C.faucet2 || 'https://faucet.terrawallet.us/base-sepolia'; }
    $('btnCopy').onclick = async () => {
      try { await navigator.clipboard.writeText(el.addr.textContent); toast('Address copied', 'good'); }
      catch (e) { toast(el.addr.textContent); }
    };
    $('btnExport').onclick = () => {
      const ks = keystore();
      if (!ks) { toast('No stored wallet', 'bad'); return; }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([ks], { type: 'application/json' }));
      a.download = 'crash-wallet.json';
      a.click();
      toast('Keystore exported — keep it somewhere safe', 'good');
    };
    $('btnClaim').onclick = async () => {
      const s0 = await ensureSigner();
      if (!s0) { toast('Create or connect a wallet first', 'bad'); return; }
      S.busy = true;
      try { await A.claim(); toast('+1000 points', 'good'); await refresh(); }
      catch (e) { toast(errMsg(e), 'bad'); }
      S.busy = false;
    };
    $('btnOut').onclick = () => { S.signer = null; S.write = null; S.account = null; renderWallet(); toast('Wallet locked'); };
    el.faucet && (el.faucet.href = C.faucet || 'https://www.alchemy.com/faucets/base-sepolia');

    document.querySelectorAll('[data-chips]').forEach((box) => {
      const slot = box.dataset.chips.replace('b', '');
      box.querySelectorAll('button').forEach((b) => {
        b.onclick = () => { S.slots[slot].amount = Number(b.textContent); $('stake' + slot).value = b.textContent; };
      });
    });
    document.querySelectorAll('[data-clear]').forEach((b) => {
      b.onclick = () => { $('stake' + b.dataset.clear).value = ''; S.slots[b.dataset.clear].amount = 0; };
    });
    ['1', '2'].forEach((k) => {
      $('stake' + k).addEventListener('input', (e) => { S.slots[k].amount = Number(e.target.value.replace(',', '.')) || 0; });
    });
    document.querySelectorAll('[data-place]').forEach((b) => {
      b.onclick = () => { if (S.inFlight) cashOutAll(); else placeBet(b.dataset.place); };
    });
    document.querySelectorAll('[data-auto]').forEach((b) => {
      b.onclick = async () => {
        const k = b.dataset.auto;
        if (S.autoplay[k]) { S.autoplay[k] = 0; b.innerHTML = 'ENABLE<br>AUTOPLAY'; return; }
        const v = prompt('Auto cash-out at which multiplier?', '2.00');
        const n = Number(v);
        if (n >= 1.01) { S.autoplay[k] = n; b.innerHTML = 'AUTO AT<br>' + n.toFixed(2) + 'x'; }
      };
    });
    document.querySelectorAll('[data-close]').forEach((b) => {
      b.onclick = () => { const c = b.closest('.betcard'); c.style.display = 'none'; };
    });
    el.addBet.onclick = () => {
      const c = document.querySelector('.betcard[data-slot="2"]');
      c.style.display = c.style.display === 'none' ? 'block' : 'none';
    };
    el.vBtn.onclick = () => doVerify();
    el.tnc.onclick = () => toast('Testnet demo. Points only, no deposits, no withdrawals.');
    el.histHead.onclick = () => { if (window.innerWidth < 980) el.hsheet.hidden = false; };
    el.hsheetClose.onclick = () => { el.hsheet.hidden = true; };
    el.hsheet.onclick = (e) => { if (e.target === el.hsheet) el.hsheet.hidden = true; };
    el.wsheet.onclick = (e) => { if (e.target === el.wsheet) el.wsheet.hidden = true; };

    renderWallet();
    refresh();
    setInterval(refresh, isChain ? 3000 : 900);
    setInterval(() => { drawChart(S.round, S.round ? S.round.multBps : 10000); }, 120);
    setInterval(() => { refreshGas(); }, 15000);
    if (!isChain) A.history().then(paintHistory).catch(() => {});
    if (isChain) A.history().then(paintHistory).catch(() => {});
  }

  window.__crash = S;
  document.addEventListener('DOMContentLoaded', boot);
})();
