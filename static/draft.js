(() => {
  const LOT_SIZES = { NIFTY: 65, BANKNIFTY: 30, FINNIFTY: 65, MIDCPNIFTY: 120, SENSEX: 20, CRUDEOIL: 100, CRUDEOILM: 10 };
  const STRIKE_STEPS = { NIFTY: 50, BANKNIFTY: 100, FINNIFTY: 50, MIDCPNIFTY: 25, SENSEX: 100, CRUDEOIL: 50, CRUDEOILM: 50 };
  const LS_KEY = "hnse_draft_portfolios_v1";

  let appState = {
    activeStrategyId: null,
    selectedStrategyIds: [],
    activeSymbol: "NIFTY",
    activeExpiry: "",
    showClosed: true,
    strategies: [],
  };

  // Strategy Builder state (live sandbox before pushing to Draft Portfolio)
  let sbLegs = [];
  let sbTargetPct = 0;   // -5% to +5%
  let sbSimDays = 0;     // days simulated forward
  let sbHoverSpot = null;
  let sbMult = 1;

  const chains = new Map();
  const prevLtpMap = new Map();
  let pollTimer = null;
  let pollInFlight = false;
  let editingLegId = null;
  let omSide = "BUY";
  let lastPayoffHoverSpot = null;

  const $ = (id) => document.getElementById(id);
  const fmtINR = (n, d = 0) => {
    const v = Number(n || 0);
    return `${v < 0 ? "-" : ""}₹${Math.abs(v).toLocaleString("en-IN", { minimumFractionDigits: d, maximumFractionDigits: d })}`;
  };
  const fmtSigned = (n, d = 0) => {
    const v = Number(n || 0);
    return `${v > 0 ? "+" : v < 0 ? "-" : ""}₹${Math.abs(v).toLocaleString("en-IN", { minimumFractionDigits: d, maximumFractionDigits: d })}`;
  };
  const fmtNum = (n, d = 2) => Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: d, maximumFractionDigits: d });
  const fmtShortExp = (iso) => {
    if (!iso || iso.length < 10) return iso || "";
    const m = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    return `${Number(iso.slice(8, 10))} ${m[Number(iso.slice(5, 7)) - 1] || iso.slice(5, 7)}`;
  };
  const uid = () => `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const nowStr = () => new Date().toLocaleTimeString("en-IN", { hour12: false });
  const nowDateTimeStr = () => {
    const d = new Date();
    const mon = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][d.getMonth()];
    return `${String(d.getDate()).padStart(2, "0")} ${mon} ${d.toLocaleTimeString("en-IN", { hour12: false })}`;
  };
  const escapeHtml = (s) => String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // Live intraday tick buffer per option contract (key: "SYM|EXP|STRIKE|TYPE")
  const strikeTicks = new Map();
  let activeStrikeModal = null;
  let scHoverIdx = -1;
  const strikeKey = (sym, exp, strike, type) => `${sym}|${exp}|${Number(strike)}|${type}`;
  function recordStrikeTick(sym, exp, strike, type, ltp) {
    if (!(ltp > 0)) return;
    const k = strikeKey(sym, exp, strike, type);
    let arr = strikeTicks.get(k);
    if (!arr) { arr = []; strikeTicks.set(k, arr); }
    const last = arr[arr.length - 1];
    const ts = nowStr();
    if (!last || last.ltp !== ltp || last.ts !== ts) {
      arr.push({ ts, ltp });
      if (arr.length > 500) arr.shift();
    }
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $("dpToast");
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2200);
  }

  // ---------- Black-Scholes ----------
  function normCdf(x) {
    const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
    const sign = x < 0 ? -1 : 1;
    const t = 1 / (1 + p * Math.abs(x) / Math.SQRT2);
    const y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-x * x / 2);
    return 0.5 * (1 + sign * y);
  }
  const normPdf = (x) => Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
  function yearsToExpiry(expIso, simDays = 0) {
    if (!expIso) return 1 / 365;
    const t = Date.parse(`${expIso}T15:30:00+05:30`);
    if (isNaN(t)) return 1 / 365;
    return Math.max(1 / (365 * 24 * 60), (t - Date.now()) / (365 * 86400 * 1000) - simDays / 365);
  }
  function bsPrice(S, K, T, sigma, type) {
    if (type === "FUT") return S;
    if (T <= 1e-6 || sigma <= 0.001) return type === "CE" ? Math.max(0, S - K) : Math.max(0, K - S);
    const r = 0.065;
    const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * Math.sqrt(T));
    const d2 = d1 - sigma * Math.sqrt(T);
    return type === "CE" ? S * normCdf(d1) - K * Math.exp(-r * T) * normCdf(d2) : K * Math.exp(-r * T) * normCdf(-d2) - S * normCdf(-d1);
  }
  function bsGreeks(S, K, T, sigma, type) {
    if (type === "FUT") return { delta: 1, gamma: 0, theta: 0, vega: 0 };
    if (T <= 1e-6 || sigma <= 0.001 || S <= 0 || K <= 0) {
      const itm = type === "CE" ? S > K : S < K;
      return { delta: itm ? (type === "CE" ? 1 : -1) : 0, gamma: 0, theta: 0, vega: 0 };
    }
    const r = 0.065, sqT = Math.sqrt(T);
    const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqT);
    const d2 = d1 - sigma * sqT;
    const pdf = normPdf(d1);
    const delta = type === "CE" ? normCdf(d1) : normCdf(d1) - 1;
    const gamma = pdf / (S * sigma * sqT);
    const thetaYear = type === "CE"
      ? (-(S * pdf * sigma) / (2 * sqT) - r * K * Math.exp(-r * T) * normCdf(d2))
      : (-(S * pdf * sigma) / (2 * sqT) + r * K * Math.exp(-r * T) * normCdf(-d2));
    return { delta, gamma, theta: thetaYear / 365, vega: (S * pdf * sqT) / 100 };
  }

  // ---------- Persistence ----------
  let saveTimer = null;
  function saveState() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(appState)); } catch {}
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      fetch("/api/draft/state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: appState }),
      }).catch(() => {});
    }, 300);
  }
  function makeDefaultStrategy(sym = "NIFTY") {
    return { id: uid(), name: `My Strategy - ${sym}`, symbol: sym, notes: "", legs: [], orders: [], createdAt: new Date().toISOString() };
  }
  function getActiveStrat() {
    return appState.strategies.find((s) => s.id === appState.activeStrategyId) || appState.strategies[0] || null;
  }
  function ensureStrategy() {
    if (!appState.strategies.length) {
      const s = makeDefaultStrategy(appState.activeSymbol || "NIFTY");
      appState.strategies = [s];
      appState.activeStrategyId = s.id;
      appState.selectedStrategyIds = [s.id];
    }
    if (!appState.activeStrategyId || !appState.strategies.some((s) => s.id === appState.activeStrategyId)) {
      appState.activeStrategyId = appState.strategies[0].id;
    }
    if (!Array.isArray(appState.selectedStrategyIds) || !appState.selectedStrategyIds.length) {
      appState.selectedStrategyIds = [appState.activeStrategyId];
    }
  }
  async function loadState() {
    let loaded = null;
    try {
      const r = await fetch("/api/draft/state", { cache: "no-store" });
      if (r.ok) {
        const j = await r.json();
        if (j.ok && j.state && Array.isArray(j.state.strategies) && j.state.strategies.length) loaded = j.state;
      }
    } catch {}
    if (!loaded) {
      try {
        const raw = localStorage.getItem(LS_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && Array.isArray(parsed.strategies) && parsed.strategies.length) loaded = parsed;
        }
      } catch {}
    }
    if (loaded) appState = Object.assign(appState, loaded);
    ensureStrategy();
    if ($("showClosedChk")) $("showClosedChk").checked = appState.showClosed !== false;
  }

  // ---------- Live Option Chain ----------
  const chainKey = (sym, exp) => `${sym}|${exp || "nearest"}`;
  async function fetchChain(sym, exp = "", force = false) {
    try {
      const qs = new URLSearchParams({ symbol: sym });
      if (exp) qs.set("expiry", exp);
      if (force) qs.set("force", "1");
      const r = await fetch(`/api/draft/chain?${qs.toString()}`);
      if (!r.ok) return null;
      const d = await r.json();
      if (!d.ok) return null;
      const rowMap = new Map();
      for (const row of (d.rows || [])) rowMap.set(Number(row.strike), row);
      d.map = rowMap;
      chains.set(chainKey(sym, d.expiry), d);
      if (!exp) chains.set(chainKey(sym, ""), d);
      return d;
    } catch {
      return null;
    }
  }
  function getChain(sym, exp) {
    return chains.get(chainKey(sym, exp)) || chains.get(chainKey(sym, ""));
  }
  function getStrikeQuote(sym, exp, strike, type) {
    const ch = getChain(sym, exp);
    if (!ch) return { ltp: 0, iv: 14, spot: 0 };
    if (type === "FUT") return { ltp: ch.spot || 0, iv: 0, spot: ch.spot || 0 };
    const row = ch.map.get(Number(strike));
    if (!row) return { ltp: 0, iv: 14, spot: ch.spot || 0 };
    return {
      ltp: type === "CE" ? Number(row.ceLtp || 0) : Number(row.peLtp || 0),
      iv: (type === "CE" ? Number(row.ceIv || 0) : Number(row.peIv || 0)) || 14,
      spot: ch.spot || 0,
    };
  }
  function getLegQuote(leg) {
    const q = getStrikeQuote(leg.symbol, leg.expiry, leg.strike, leg.type);
    if (q.ltp > 0) {
      leg.lastLtp = q.ltp;
      recordStrikeTick(leg.symbol, leg.expiry, leg.strike, leg.type, q.ltp);
    }
    if (q.iv > 0) leg.lastIv = q.iv;
    return {
      ltp: q.ltp > 0 ? q.ltp : (leg.lastLtp ?? leg.avg ?? 0),
      iv: q.iv > 0 ? q.iv : (leg.lastIv ?? 14),
      spot: q.spot || 0,
    };
  }
  function legPnl(leg) {
    const q = getLegQuote(leg);
    const unbooked = leg.openQty !== 0 ? (q.ltp - leg.avg) * leg.openQty : 0;
    const booked = Number(leg.booked || 0);
    return { ltp: q.ltp, iv: q.iv, spot: q.spot, unbooked, booked, total: unbooked + booked };
  }
  function strategySummary(strat) {
    let total = 0, unbooked = 0, booked = 0, openCount = 0;
    let netDelta = 0, netTheta = 0, netGamma = 0, netVega = 0;
    for (const leg of (strat?.legs || [])) {
      const p = legPnl(leg);
      total += p.total; unbooked += p.unbooked; booked += p.booked;
      if (leg.openQty !== 0) {
        openCount++;
        const ch = getChain(leg.symbol, leg.expiry);
        const S = ch?.spot || p.spot;
        if (S > 0) {
          const g = bsGreeks(S, Number(leg.strike), yearsToExpiry(leg.expiry), Math.max(0.05, (p.iv || 14) / 100), leg.type);
          netDelta += g.delta * leg.openQty;
          netTheta += g.theta * leg.openQty;
          netGamma += g.gamma * leg.openQty;
          netVega += g.vega * leg.openQty;
        }
      }
    }
    return { total, unbooked, booked, openCount, totalLegs: (strat?.legs || []).length, netDelta, netTheta, netGamma, netVega };
  }

  // ---------- Tab Helper ----------
  function switchTab(tabName) {
    document.querySelectorAll(".dp-tab").forEach((x) => x.classList.toggle("active", x.dataset.tab === tabName));
    document.querySelectorAll(".dp-tab-pane").forEach((x) => x.classList.toggle("active", x.id === `tab-${tabName}`));
    document.querySelector(".dp-main")?.classList.toggle("chart-mode", tabName === "chart");
    if (tabName === "payoff") requestAnimationFrame(renderPayoffChart);
    if (tabName === "builder") requestAnimationFrame(renderBuilder);
    if (tabName === "oi") { fetchRef925(appState.activeSymbol); requestAnimationFrame(renderOiAnalysis); }
    if (tabName === "journal") requestAnimationFrame(renderJournal);
    if (tabName === "chart") {
      loadDraftChart();
      requestAnimationFrame(() => {
        renderDraftChart();
        $("tab-chart")?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    }
  }

  // ---------- Payoff Calculator ----------
  function calcPayoffStats(legs, spot, simDays = 0) {
    if (!legs.length || !spot) return null;
    const lo = spot * 0.86, hi = spot * 1.14, steps = 280;
    let maxP = -Infinity, minP = Infinity;
    const pts = [];
    for (let i = 0; i <= steps; i++) {
      const s = lo + (hi - lo) * (i / steps);
      let expP = 0, t0P = 0;
      for (const l of legs) {
        const q = l.signedQty;
        const expV = l.type === "FUT" ? s : (l.type === "CE" ? Math.max(0, s - l.strike) : Math.max(0, l.strike - s));
        const t0V = bsPrice(s, Number(l.strike), yearsToExpiry(l.expiry, simDays), Math.max(0.05, (l.iv || 14) / 100), l.type);
        expP += (expV - l.price) * q;
        t0P += (t0V - l.price) * q;
      }
      pts.push({ s, expP, t0P });
      if (expP > maxP) maxP = expP;
      if (expP < minP) minP = expP;
    }
    const slopeHi = pts[steps].expP - pts[steps - 5].expP;
    const slopeLo = pts[0].expP - pts[5].expP;
    const bes = [];
    for (let i = 1; i < pts.length; i++) {
      if ((pts[i - 1].expP <= 0 && pts[i].expP >= 0) || (pts[i - 1].expP >= 0 && pts[i].expP <= 0)) {
        const frac = Math.abs(pts[i - 1].expP) / Math.max(1e-6, Math.abs(pts[i].expP - pts[i - 1].expP));
        bes.push(Math.round(pts[i - 1].s + frac * (pts[i].expP - pts[i - 1].expP ? pts[i].s - pts[i - 1].s : 0)));
      }
    }
    const avgIv = Math.max(0.08, legs.reduce((a, l) => a + ((l.iv || 14) / 100), 0) / legs.length);
    const T = yearsToExpiry(legs[0].expiry);
    const sd = spot * avgIv * Math.sqrt(T);
    let pop = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      if (pts[i].expP > 0) pop += normCdf((pts[i + 1].s - spot) / sd) - normCdf((pts[i].s - spot) / sd);
    }
    return {
      maxP: (slopeHi > 1 || slopeLo > 1) ? null : maxP,
      maxL: (slopeHi < -1 || slopeLo < -1) ? null : minP,
      bes,
      pop: Math.round(Math.max(0, Math.min(100, pop * 100))),
      pts,
    };
  }

  function drawPayoffCanvas(canvas, legs, spot, hoverSpot, hoverElId, simDays = 0, targetSpot = null) {
    if (!canvas) return;
    const rect = canvas.parentElement.getBoundingClientRect();
    if (rect.width < 50 || rect.height < 50) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    const W = rect.width, H = rect.height;
    const isLight = document.documentElement.dataset.theme === "light";
    ctx.clearRect(0, 0, W, H);
    if (!legs.length || !spot) {
      ctx.fillStyle = isLight ? "#64748b" : "#8b9bb4";
      ctx.font = "13px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("Select/add legs to render live Payoff Graph", W / 2, H / 2);
      return;
    }
    const pad = { l: 64, r: 22, t: 22, b: 28 };
    const pW = W - pad.l - pad.r, pH = H - pad.t - pad.b;
    const lo = spot * 0.94, hi = spot * 1.06, N = 160;
    const pts = [];
    let yMin = Infinity, yMax = -Infinity;
    for (let i = 0; i <= N; i++) {
      const s = lo + (hi - lo) * (i / N);
      let expP = 0, t0P = 0;
      for (const l of legs) {
        const expV = l.type === "FUT" ? s : (l.type === "CE" ? Math.max(0, s - l.strike) : Math.max(0, l.strike - s));
        const t0V = bsPrice(s, Number(l.strike), yearsToExpiry(l.expiry, simDays), Math.max(0.05, (l.iv || 14) / 100), l.type);
        expP += (expV - l.price) * l.signedQty;
        t0P += (t0V - l.price) * l.signedQty;
      }
      pts.push({ s, expP, t0P });
      yMin = Math.min(yMin, expP, t0P);
      yMax = Math.max(yMax, expP, t0P);
    }
    const yPad = Math.max(400, (yMax - yMin) * 0.14);
    yMin -= yPad; yMax += yPad;
    const sx = (s) => pad.l + ((s - lo) / (hi - lo)) * pW;
    const sy = (v) => pad.t + ((yMax - v) / (yMax - yMin)) * pH;
    const y0 = sy(0);

    ctx.strokeStyle = isLight ? "#e2e8f0" : "#1e293b";
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const yy = pad.t + (pH * i) / 4;
      ctx.beginPath(); ctx.moveTo(pad.l, yy); ctx.lineTo(W - pad.r, yy); ctx.stroke();
      ctx.fillStyle = isLight ? "#64748b" : "#8b9bb4";
      ctx.font = "10.5px ui-monospace, monospace";
      ctx.textAlign = "right";
      ctx.fillText(fmtINR(yMax - ((yMax - yMin) * i) / 4, 0), pad.l - 6, yy + 4);
    }
    for (let i = 0; i <= 6; i++) {
      const xx = pad.l + (pW * i) / 6;
      ctx.fillStyle = isLight ? "#64748b" : "#8b9bb4";
      ctx.textAlign = "center";
      ctx.fillText(Math.round(lo + ((hi - lo) * i) / 6).toLocaleString("en-IN"), xx, H - 8);
    }

    ctx.strokeStyle = isLight ? "#94a3b8" : "#475569";
    ctx.beginPath(); ctx.moveTo(pad.l, y0); ctx.lineTo(W - pad.r, y0); ctx.stroke();

    ctx.save(); ctx.beginPath(); ctx.rect(pad.l, pad.t, pW, Math.max(0, y0 - pad.t)); ctx.clip();
    ctx.beginPath(); ctx.moveTo(sx(pts[0].s), y0);
    for (const p of pts) ctx.lineTo(sx(p.s), sy(p.expP));
    ctx.lineTo(sx(pts[N].s), y0); ctx.closePath();
    ctx.fillStyle = "rgba(22, 163, 74, 0.22)"; ctx.fill(); ctx.restore();

    ctx.save(); ctx.beginPath(); ctx.rect(pad.l, y0, pW, Math.max(0, pad.t + pH - y0)); ctx.clip();
    ctx.beginPath(); ctx.moveTo(sx(pts[0].s), y0);
    for (const p of pts) ctx.lineTo(sx(p.s), sy(p.expP));
    ctx.lineTo(sx(pts[N].s), y0); ctx.closePath();
    ctx.fillStyle = "rgba(239, 68, 68, 0.22)"; ctx.fill(); ctx.restore();

    ctx.strokeStyle = "#16a34a"; ctx.lineWidth = 2.2;
    ctx.beginPath(); pts.forEach((p, i) => i ? ctx.lineTo(sx(p.s), sy(p.expP)) : ctx.moveTo(sx(p.s), sy(p.expP))); ctx.stroke();

    ctx.strokeStyle = "#38bdf8"; ctx.lineWidth = 1.8; ctx.setLineDash([5, 4]);
    ctx.beginPath(); pts.forEach((p, i) => i ? ctx.lineTo(sx(p.s), sy(p.t0P)) : ctx.moveTo(sx(p.s), sy(p.t0P))); ctx.stroke();
    ctx.setLineDash([]);

    const spX = sx(spot);
    ctx.strokeStyle = "#f59e0b"; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(spX, pad.t); ctx.lineTo(spX, pad.t + pH); ctx.stroke();
    ctx.fillStyle = "#f59e0b"; ctx.font = "bold 10px ui-monospace, monospace"; ctx.textAlign = "center";
    ctx.fillText(`Spot ${Math.round(spot)}`, spX, pad.t - 6);

    const activeS = hoverSpot != null ? hoverSpot : targetSpot;
    if (activeS != null && activeS >= lo && activeS <= hi) {
      let expP = 0, t0P = 0;
      for (const l of legs) {
        const expV = l.type === "FUT" ? activeS : (l.type === "CE" ? Math.max(0, activeS - l.strike) : Math.max(0, l.strike - activeS));
        const t0V = bsPrice(activeS, Number(l.strike), yearsToExpiry(l.expiry, simDays), Math.max(0.05, (l.iv || 14) / 100), l.type);
        expP += (expV - l.price) * l.signedQty;
        t0P += (t0V - l.price) * l.signedQty;
      }
      const hx = sx(activeS);
      ctx.strokeStyle = isLight ? "#334155" : "#94a3b8"; ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(hx, pad.t); ctx.lineTo(hx, pad.t + pH); ctx.stroke(); ctx.setLineDash([]);
      const el = $(hoverElId);
      if (el) el.textContent = `Spot ${Math.round(activeS)} | Expiry: ${fmtSigned(expP, 0)} | Target/T+0: ${fmtSigned(t0P, 0)}`;
    }
  }

  // ---------- Strategy Builder Logic ----------
  function loadBuilderPreset(name, silent = false) {
    const sym = appState.activeSymbol;
    const ch = getChain(sym, appState.activeExpiry);
    const step = STRIKE_STEPS[sym] || 50;
    const lotSize = LOT_SIZES[sym] || 50;
    const atm = ch?.atmStrike || (sym === "SENSEX" ? 82000 : sym === "BANKNIFTY" ? 62700 : (sym === "CRUDEOIL" || sym === "CRUDEOILM") ? 7550 : 25200);
    const exp = ch?.expiry || appState.activeExpiry || "";
    const mk = (side, off, type) => {
      const k = atm + off * step;
      const q = getStrikeQuote(sym, exp, k, type);
      return { id: uid(), checked: true, symbol: sym, expiry: exp, strike: k, type, side, lots: 1, lotSize, price: q.ltp > 0 ? q.ltp : 10, iv: q.iv || 14 };
    };
    const presets = {
      bull_put: [mk("SELL", 0, "PE"), mk("BUY", -4, "PE")],
      bull_call: [mk("BUY", 0, "CE"), mk("SELL", 4, "CE")],
      buy_call: [mk("BUY", 0, "CE")],
      sell_put: [mk("SELL", 0, "PE")],
      bear_call: [mk("SELL", 0, "CE"), mk("BUY", 4, "CE")],
      bear_put: [mk("BUY", 0, "PE"), mk("SELL", -4, "PE")],
      buy_put: [mk("BUY", 0, "PE")],
      sell_call: [mk("SELL", 0, "CE")],
      short_straddle: [mk("SELL", 0, "CE"), mk("SELL", 0, "PE")],
      long_straddle: [mk("BUY", 0, "CE"), mk("BUY", 0, "PE")],
      short_strangle: [mk("SELL", 4, "CE"), mk("SELL", -4, "PE")],
      iron_condor: [mk("SELL", 4, "CE"), mk("BUY", 8, "CE"), mk("SELL", -4, "PE"), mk("BUY", -8, "PE")],
      iron_fly: [mk("SELL", 0, "CE"), mk("SELL", 0, "PE"), mk("BUY", 4, "CE"), mk("BUY", -4, "PE")],
    };
    sbLegs = presets[name] || presets.bull_put;
    renderBuilder();
    if (!silent) showToast(`Loaded ${name.replace("_", " ").toUpperCase()}`);
  }

  function syncBuilderPricesFromLive() {
    for (const l of sbLegs) {
      const q = getStrikeQuote(l.symbol, l.expiry, l.strike, l.type);
      if (q.ltp > 0) l.price = q.ltp;
      if (q.iv > 0) l.iv = q.iv;
    }
  }

  function renderBuilder() {
    const wrap = $("sbLegsWrap");
    if (!wrap) return;
    const ch = getChain(appState.activeSymbol, appState.activeExpiry);
    const exps = ch?.expiries || (appState.activeExpiry ? [appState.activeExpiry] : []);
    const active = sbLegs.filter((l) => l.checked);
    $("sbTitleCount").textContent = `${active.length} of ${sbLegs.length} selected`;
    $("sbChkAll").checked = sbLegs.length > 0 && active.length === sbLegs.length;

    if (!sbLegs.length) {
      wrap.innerHTML = `<div class="sb-empty-card"><strong>Strategy Builder is clear</strong><span>Pick any <b>Ready-made</b> preset above, click <b>+ Add Leg</b>, or click <b>⤵ Load Open</b> to analyze existing positions.</span></div>`;
    } else {
      wrap.innerHTML = sbLegs.map((l) => {
        const expOpts = (exps.includes(l.expiry) ? exps : [l.expiry, ...exps]).filter(Boolean).map((e) => `<option value="${e}" ${e === l.expiry ? "selected" : ""}>${fmtShortExp(e)}</option>`).join("");
        return `
          <div class="sb-leg-row" data-id="${l.id}">
            <input type="checkbox" class="sb-l-chk" ${l.checked ? "checked" : ""} />
            <button type="button" class="sb-leg-bs ${l.side === "BUY" ? "buy" : "sell"}">${l.side[0]}</button>
            <select class="sb-leg-sel sb-l-exp">${expOpts}</select>
            <div class="sb-strike-grp">
              <button type="button" class="sb-step sb-k-dn">−</button>
              <input type="number" class="sb-leg-in sb-l-k" value="${l.strike}" />
              <button type="button" class="sb-step sb-k-up">+</button>
            </div>
            <select class="sb-leg-sel sb-l-type">
              <option value="CE" ${l.type === "CE" ? "selected" : ""}>CE</option>
              <option value="PE" ${l.type === "PE" ? "selected" : ""}>PE</option>
              <option value="FUT" ${l.type === "FUT" ? "selected" : ""}>FUT</option>
            </select>
            <input type="number" class="sb-leg-in sb-l-lots" min="1" max="500" value="${l.lots}" title="Lots" />
            <input type="number" class="sb-leg-in sb-l-price" step="0.05" min="0" value="${Number(l.price || 0).toFixed(2)}" title="Price" />
            <button type="button" class="dp-icon-btn danger sb-l-del" title="Remove leg">🗑</button>
          </div>
        `;
      }).join("");

      wrap.querySelectorAll(".sb-leg-row").forEach((row) => {
        const leg = sbLegs.find((x) => x.id === row.dataset.id);
        if (!leg) return;
        const step = STRIKE_STEPS[leg.symbol] || 50;
        const refreshLegLtp = () => {
          const q = getStrikeQuote(leg.symbol, leg.expiry, leg.strike, leg.type);
          if (q.ltp > 0) leg.price = q.ltp;
          if (q.iv > 0) leg.iv = q.iv;
          renderBuilder();
        };
        row.querySelector(".sb-l-chk").addEventListener("change", (e) => { leg.checked = e.target.checked; renderBuilder(); });
        row.querySelector(".sb-leg-bs").addEventListener("click", () => { leg.side = leg.side === "BUY" ? "SELL" : "BUY"; renderBuilder(); });
        row.querySelector(".sb-l-exp").addEventListener("change", (e) => { leg.expiry = e.target.value; fetchChain(leg.symbol, leg.expiry).then(refreshLegLtp); });
        row.querySelector(".sb-k-dn").addEventListener("click", () => { leg.strike -= step; refreshLegLtp(); });
        row.querySelector(".sb-k-up").addEventListener("click", () => { leg.strike += step; refreshLegLtp(); });
        row.querySelector(".sb-l-k").addEventListener("change", (e) => { leg.strike = Number(e.target.value || leg.strike); refreshLegLtp(); });
        row.querySelector(".sb-l-type").addEventListener("change", (e) => { leg.type = e.target.value; refreshLegLtp(); });
        row.querySelector(".sb-l-lots").addEventListener("change", (e) => { leg.lots = Math.max(1, Number(e.target.value || 1)); renderBuilder(); });
        row.querySelector(".sb-l-price").addEventListener("change", (e) => { leg.price = Math.max(0, Number(e.target.value || 0)); renderBuilderAnalytics(); });
        row.querySelector(".sb-l-del").addEventListener("click", () => { sbLegs = sbLegs.filter((x) => x.id !== leg.id); renderBuilder(); });
      });
    }
    renderBuilderAnalytics();
  }

  function renderBuilderAnalytics() {
    const ch = getChain(appState.activeSymbol, appState.activeExpiry);
    const spot = ch?.spot || 0;
    const targetSpot = spot ? spot * (1 + sbTargetPct / 100) : 0;
    $("sbTargetSpotLbl").textContent = spot ? `${Math.round(targetSpot).toLocaleString("en-IN")} (${sbTargetPct >= 0 ? "+" : ""}${sbTargetPct.toFixed(1)}%)` : "—";
    $("sbDteLbl").textContent = `${sbSimDays}D`;

    const calcLegs = sbLegs.filter((l) => l.checked).map((l) => ({
      ...l,
      signedQty: (l.side === "BUY" ? 1 : -1) * Math.round(l.lots * sbMult * (l.lotSize || LOT_SIZES[l.symbol] || 1)),
    }));

    // Net Premium + Zerodha-style Estimated Margin & Funds Needed (BUY-hedge-first assumption)
    let netPrem = 0, timeVal = 0, intrVal = 0, nakedShortMargin = 0, longPrem = 0, hasShort = false, hasLong = false, isMcxStrat = false;
    for (const l of calcLegs) {
      const symL = String(l.symbol || "").toUpperCase();
      const isMcxL = symL === "CRUDEOIL" || symL === "CRUDEOILM";
      if (isMcxL) isMcxStrat = true;
      const baseRate = isMcxL ? 0.20 : 0.105; // Est. SPAN+Exp: ~20% MCX Crude Oil vs ~10.5% Equity Index
      netPrem += -l.price * l.signedQty; // positive = Credit (Get), negative = Debit (Pay)
      const iv0 = l.type === "FUT" ? 0 : (l.type === "CE" ? Math.max(0, spot - l.strike) : Math.max(0, l.strike - spot));
      intrVal += iv0 * l.signedQty;
      timeVal += (l.price - iv0) * l.signedQty;
      if (l.signedQty < 0) {
        hasShort = true;
        nakedShortMargin += Math.abs(l.signedQty) * spot * baseRate;
      } else {
        hasLong = true;
        longPrem += Math.abs(l.signedQty) * l.price;
      }
    }
    $("sbPremLabel").textContent = netPrem >= 0 ? "Net Credit (Get):" : "Net Debit (Pay):";
    $("sbPremVal").textContent = fmtINR(Math.abs(netPrem), 0);
    $("sbPremVal").className = `dp-mono ${netPrem >= 0 ? "up" : "down"}`;
    const sbFeesEl = $("sbEstFees");
    if (sbFeesEl) {
      if (calcLegs.length) {
        const rtOrders = [];
        for (const l of calcLegs) {
          const qAbs = Math.abs(l.signedQty || 0);
          const oppSide = l.side === "BUY" ? "SELL" : "BUY";
          rtOrders.push({ symbol: l.symbol, side: l.side, qty: qAbs, price: l.price });
          rtOrders.push({ symbol: l.symbol, side: oppSide, qty: qAbs, price: l.price });
        }
        const fb = estimateChargesBreakdown(rtOrders);
        const legTag = calcLegs.length === 1 ? "1L" : `${calcLegs.length}L`;
        sbFeesEl.textContent = `Est. Fees (${legTag} RT): ₹${Math.round(fb.total)}`;
        sbFeesEl.title = [
          `Estimated Round-Trip Fees (${calcLegs.length} ${calcLegs.length === 1 ? "leg" : "legs"}, entry + exit = ${rtOrders.length} orders):`,
          `• Brokerage (${rtOrders.length} × ₹20): ₹${fb.brok.toFixed(0)}`,
          `• STT / CTT: ₹${fb.tax.toFixed(1)}`,
          `• Exchange Txn: ₹${fb.exch.toFixed(1)}`,
          `• Stamp + SEBI: ₹${(fb.stamp + fb.sebi).toFixed(1)}`,
          `• GST (18%): ₹${fb.gst.toFixed(1)}`,
          `Total Est.: ₹${Math.round(fb.total)}`,
        ].join("\n");
      } else {
        sbFeesEl.textContent = "Fees: ₹0";
        sbFeesEl.title = "Select 1 leg or a spread to estimate round-trip brokerage & taxes.";
      }
    }

    const stats = calcPayoffStats(calcLegs, spot, sbSimDays);
    if (stats) {
      const mMaxP = stats.maxP == null ? "Unlimited" : fmtSigned(stats.maxP, 0);
      const mMaxL = stats.maxL == null ? "Unlimited" : fmtSigned(stats.maxL, 0);
      $("sbMaxP").textContent = mMaxP;
      $("sbMaxL").textContent = mMaxL;
      $("sbBE").textContent = stats.bes.length ? stats.bes.slice(0, 2).join(" / ") : "—";
      $("sbRR").textContent = (stats.maxP != null && stats.maxL != null && stats.maxL < 0) ? (Math.abs(stats.maxP / stats.maxL)).toFixed(2) : "—";
      $("sbPOP").textContent = `${stats.pop}%`;
      $("sbTimeVal").textContent = fmtSigned(timeVal, 0);
      $("sbIntrVal").textContent = fmtSigned(intrVal, 0);
      const isHedged = hasShort && hasLong && stats.maxL != null;
      const finalMargin = !hasShort
        ? longPrem
        : isHedged
        ? Math.min(nakedShortMargin, Math.max(Math.abs(stats.maxL) * 1.15, nakedShortMargin * 0.25))
        : nakedShortMargin + longPrem;
      // Zerodha rule: BUY hedge first → peak cash ≈ longPrem + hedged short requirement
      const fundsNeeded = !hasShort
        ? longPrem
        : isHedged
        ? Math.max(finalMargin, longPrem + Math.abs(stats.maxL) * 1.05)
        : finalMargin;
      const hedgeBenefit = isHedged ? Math.max(0, (nakedShortMargin + longPrem) - finalMargin) : 0;

      $("sbMargin").textContent = fmtINR(finalMargin, 0);
      const subEl = $("sbMarginSub");
      if (subEl) {
        if (isHedged && hedgeBenefit > 0) {
          subEl.innerHTML = `Funds: <b>${fmtINR(fundsNeeded, 0)}</b> · <span style="color:#4ade80">Saved ${fmtINR(hedgeBenefit, 0)}</span>`;
        } else if (hasShort) {
          subEl.textContent = `Funds: ${fmtINR(fundsNeeded, 0)} (naked)`;
        } else {
          subEl.textContent = `Premium only (BUY)`;
        }
      }
      const boxEl = $("sbMarginBox");
      if (boxEl) {
        boxEl.title = [
          `Estimated Zerodha-Style Margin (${isMcxStrat ? "MCX ~20% base" : "Index ~10.5% base"})`,
          `• Final Margin (blocked): ${fmtINR(finalMargin, 0)}`,
          `• Funds Needed (BUY-hedge-first): ${fmtINR(fundsNeeded, 0)}`,
          hedgeBenefit > 0 ? `• Hedge Benefit (saved): ${fmtINR(hedgeBenefit, 0)}` : `• Hedge Benefit: ₹0 (add protective BUY leg to reduce margin)`,
          hasShort && hasLong ? `• Tip: On Zerodha, execute BUY hedge leg FIRST → SELL leg second.` : "",
          `Note: Estimated only — exact SPAN/Exposure requires broker API.`,
        ].filter(Boolean).join("\n");
      }
    } else {
      ["sbMaxP","sbMaxL","sbBE","sbRR","sbPOP","sbTimeVal","sbIntrVal","sbMargin"].forEach((id) => { $(id).textContent = "—"; });
      if ($("sbMarginSub")) $("sbMarginSub").textContent = "";
    }

    drawPayoffCanvas($("sbPayoffCanvas"), calcLegs, spot, sbHoverSpot, "sbPayoffHover", sbSimDays, targetSpot);

    // P&L Table
    const tblBody = $("sbPnlTableBody");
    if (tblBody) {
      if (!calcLegs.length || !spot) {
        tblBody.innerHTML = `<tr><td colspan="4" class="empty-cell">Add legs to view P&amp;L matrix</td></tr>`;
      } else {
        const moves = [-3, -2, -1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2, 3];
        tblBody.innerHTML = moves.map((mv) => {
          const s = spot * (1 + mv / 100);
          let t0 = 0, exp = 0;
          for (const l of calcLegs) {
            const expV = l.type === "FUT" ? s : (l.type === "CE" ? Math.max(0, s - l.strike) : Math.max(0, l.strike - s));
            const t0V = bsPrice(s, Number(l.strike), yearsToExpiry(l.expiry, sbSimDays), Math.max(0.05, (l.iv || 14) / 100), l.type);
            exp += (expV - l.price) * l.signedQty;
            t0 += (t0V - l.price) * l.signedQty;
          }
          return `<tr class="${mv === 0 ? "atm-row" : ""}">
            <td class="dp-mono"><strong>${Math.round(s).toLocaleString("en-IN")}</strong></td>
            <td class="num">${mv > 0 ? "+" : ""}${mv.toFixed(1)}%</td>
            <td class="num ${t0 >= 0 ? "up" : "down"}">${fmtSigned(t0, 0)}</td>
            <td class="num ${exp >= 0 ? "up" : "down"}"><strong>${fmtSigned(exp, 0)}</strong></td>
          </tr>`;
        }).join("");
      }
    }

    // Greeks Table
    const gBody = $("sbGreeksBody");
    if (gBody) {
      const mulLot = $("sbGreeksMulChk")?.checked !== false;
      if (!calcLegs.length || !spot) {
        gBody.innerHTML = `<tr><td colspan="5" class="empty-cell">Add legs to view Greeks</td></tr>`;
      } else {
        let totD = 0, totT = 0, totG = 0, totV = 0;
        const rowsHtml = calcLegs.map((l) => {
          const g = bsGreeks(targetSpot || spot, Number(l.strike), yearsToExpiry(l.expiry, sbSimDays), Math.max(0.05, (l.iv || 14) / 100), l.type);
          const factor = mulLot ? l.signedQty : (l.side === "BUY" ? 1 : -1) * l.lots * sbMult;
          const d = g.delta * factor, t = g.theta * factor, gm = g.gamma * factor, v = g.vega * factor;
          totD += d; totT += t; totG += gm; totV += v;
          const inst = l.type === "FUT" ? `${fmtShortExp(l.expiry)} ${l.symbol} FUT` : `${fmtShortExp(l.expiry)} ${l.strike} ${l.type}`;
          return `<tr>
            <td><span class="dp-bs ${l.side === "BUY" ? "b" : "s"}">${l.side[0]}</span>${l.lots * sbMult}L × ${inst}</td>
            <td class="num">${d.toFixed(2)}</td>
            <td class="num ${t >= 0 ? "up" : "down"}">${t.toFixed(1)}</td>
            <td class="num">${gm.toFixed(4)}</td>
            <td class="num">${v.toFixed(2)}</td>
          </tr>`;
        }).join("");
        gBody.innerHTML = rowsHtml + `<tr style="font-weight:800; background:var(--panel-2);">
          <td>Total</td>
          <td class="num">${totD.toFixed(2)}</td>
          <td class="num ${totT >= 0 ? "up" : "down"}">${totT.toFixed(1)}</td>
          <td class="num">${totG.toFixed(4)}</td>
          <td class="num">${totV.toFixed(2)}</td>
        </tr>`;
      }
    }
  }

  // Day-wise / Date Range Strategy Filter (defaults to Today so historical clutter is hidden)
  let stratDatePreset = "today";
  let stratDateFrom = "";
  let stratDateTo = "";
  let stratDateBound = false;

  function toIstYmd(dtOrIso) {
    try {
      const d = dtOrIso instanceof Date ? dtOrIso : new Date(dtOrIso);
      if (isNaN(d.getTime())) return "";
      return new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
      }).format(d);
    } catch { return ""; }
  }

  function getIstYesterdayYmd() {
    const d = new Date(Date.now() - 86400 * 1000);
    return toIstYmd(d);
  }

  function getStrategyDates(s) {
    // Primary date = strategy creation / entry date (never overridden by closing yesterday's trade today!)
    const dates = new Set();
    if (s?.createdAt) {
      const ymd = toIstYmd(s.createdAt);
      if (ymd) return new Set([ymd]);
    }
    const monMap = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" };
    const yr = toIstYmd(new Date()).slice(0, 4);
    for (const o of (s?.orders || [])) {
      if (o.isoTime) {
        const ymd = toIstYmd(o.isoTime);
        if (ymd) { dates.add(ymd); continue; }
      }
      const m = String(o.time || "").match(/^(\d{2})\s+([A-Za-z]{3})/);
      if (m && monMap[m[2]]) dates.add(`${yr}-${monMap[m[2]]}-${m[1]}`);
    }
    if (dates.size) {
      const earliest = Array.from(dates).sort()[0];
      return new Set([earliest]);
    }
    return new Set([toIstYmd(new Date())]);
  }

  function getFilteredStrategies() {
    const all = appState.strategies || [];
    if (stratDatePreset === "all") return all;
    const today = toIstYmd(new Date());
    const yest = getIstYesterdayYmd();
    return all.filter((s) => {
      const dates = getStrategyDates(s);
      const hasOpen = (s.legs || []).some((l) => l.openQty !== 0);
      if (stratDatePreset === "today") return dates.has(today);
      if (stratDatePreset === "yesterday") return dates.has(yest);
      if (stratDatePreset === "open") return hasOpen;
      if (stratDatePreset === "range") {
        const f = stratDateFrom || "0000-01-01";
        const t = stratDateTo || "9999-12-31";
        for (const d of dates) if (d >= f && d <= t) return true;
        return false;
      }
      return true;
    });
  }

  function bindStratDateFilter() {
    if (stratDateBound) return;
    const preset = $("stratDatePreset");
    const row = $("stratDateRangeRow");
    const fEl = $("stratDateFrom");
    const tEl = $("stratDateTo");
    if (!preset) return;
    stratDateBound = true;
    const today = toIstYmd(new Date());
    if (fEl && !fEl.value) fEl.value = today;
    if (tEl && !tEl.value) tEl.value = today;
    preset.value = stratDatePreset;
    preset.addEventListener("change", () => {
      stratDatePreset = preset.value;
      if (row) row.style.display = stratDatePreset === "range" ? "flex" : "none";
      if (stratDatePreset === "range") {
        stratDateFrom = fEl?.value || today;
        stratDateTo = tEl?.value || today;
      }
      renderSidebar();
    });
    const onRange = () => {
      stratDateFrom = fEl?.value || "";
      stratDateTo = tEl?.value || "";
      renderSidebar();
    };
    fEl?.addEventListener("change", onRange);
    tEl?.addEventListener("change", onRange);
  }

  // ---------- Render Draft Workspace ----------
  function renderSidebar() {
    ensureStrategy();
    bindStratDateFilter();
    const visible = getFilteredStrategies();
    const totalAll = appState.strategies.length;
    const selSet = new Set(appState.selectedStrategyIds);
    let gTot = 0, gUnb = 0, gBk = 0, gTheta = 0, visSel = 0;
    for (const s of visible) {
      if (selSet.has(s.id)) {
        visSel++;
        const sm = strategySummary(s);
        gTot += sm.total; gUnb += sm.unbooked; gBk += sm.booked; gTheta += sm.netTheta;
      }
    }
    const metaEl = $("stratFilterMeta");
    if (metaEl) metaEl.textContent = visible.length === totalAll ? `${totalAll} total` : `${visible.length}/${totalAll} shown`;
    $("selCountLabel").textContent = `${visSel} of ${visible.length} Strateg${visible.length === 1 ? "y" : "ies"}`;
    const setC = (el, val) => { el.textContent = fmtSigned(val, 0); el.classList.toggle("up", val > 0.01); el.classList.toggle("down", val < -0.01); };
    setC($("sideTotalPnl"), gTot); setC($("sideUnbookedPnl"), gUnb); setC($("sideBookedPnl"), gBk);
    $("sideDecay").textContent = fmtSigned(gTheta, 0);
    $("selectAllStratChk").checked = visSel === visible.length && visible.length > 0;
    if (!visible.length) {
      $("stratList").innerHTML = `<div style="padding:14px 10px;text-align:center;color:var(--muted);font-size:11.5px;">No strategies for selected date.<br/>Switch filter to <b>All Dates</b> or create one.</div>`;
      return;
    }
    $("stratList").innerHTML = visible.map((s) => {
      const sm = strategySummary(s);
      const datesArr = Array.from(getStrategyDates(s)).sort();
      const dLabel = datesArr[datesArr.length - 1] ? datesArr[datesArr.length - 1].slice(5) : "";
      return `<div class="dp-strat-item ${s.id === appState.activeStrategyId ? "active" : ""}" data-id="${s.id}">
        <input type="checkbox" class="si-chk" data-id="${s.id}" ${selSet.has(s.id) ? "checked" : ""} />
        <div class="dp-si-info"><div class="dp-si-name">${escapeHtml(s.name)}</div><div class="dp-si-meta">${sm.openCount} of ${sm.totalLegs} pos${dLabel ? ` · ${dLabel}` : ""}</div></div>
        <div class="dp-si-pnl ${sm.total > 0.01 ? "up" : sm.total < -0.01 ? "down" : ""}">${fmtSigned(sm.total, 0)}</div>
        <button type="button" class="dp-icon-btn si-del-btn" data-id="${s.id}" title="Delete strategy">🗑</button>
      </div>`;
    }).join("");
    document.querySelectorAll(".dp-strat-item").forEach((el) => {
      el.addEventListener("click", (e) => {
        if (e.target.classList.contains("si-chk") || e.target.closest(".si-del-btn")) return;
        appState.activeStrategyId = el.dataset.id;
        const st = getActiveStrat();
        if (st?.symbol) appState.activeSymbol = st.symbol;
        $("dpSidebar").classList.remove("open");
        saveState(); renderAll(); refreshVisibleChains(false);
      });
    });
    document.querySelectorAll(".si-del-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        deleteStrategyById(btn.dataset.id);
      });
    });
    document.querySelectorAll(".si-chk").forEach((cb) => {
      cb.addEventListener("change", (e) => {
        e.stopPropagation();
        const s = new Set(appState.selectedStrategyIds);
        if (cb.checked) s.add(cb.dataset.id); else s.delete(cb.dataset.id);
        appState.selectedStrategyIds = Array.from(s);
        saveState(); renderSidebar();
      });
    });
  }

  function renderMetricsBar(strat, sm) {
    const sym = appState.activeSymbol;
    document.querySelectorAll("#symPills .dp-pill").forEach((b) => b.classList.toggle("active", b.dataset.sym === sym));
    const ch = getChain(sym, appState.activeExpiry);
    $("spotSymLabel").textContent = sym;
    if (ch?.spot) {
      $("spotPriceLabel").textContent = fmtNum(ch.spot, 2);
      $("spotChgLabel").textContent = `${ch.dayChangePct >= 0 ? "+" : ""}${ch.dayChangePct.toFixed(2)}%`;
      $("spotChgLabel").className = `dp-chg ${ch.dayChangePct >= 0 ? "up" : "down"}`;
      const sel = $("expirySelect"), exps = ch.expiries || [];
      if (exps.length && sel.dataset.sym !== `${sym}:${exps.join(",")}`) {
        sel.innerHTML = exps.map((e) => `<option value="${e}">${fmtShortExp(e)} (${e})</option>`).join("");
        sel.dataset.sym = `${sym}:${exps.join(",")}`;
      }
      if (!appState.activeExpiry || !exps.includes(appState.activeExpiry)) appState.activeExpiry = ch.expiry || exps[0] || "";
      sel.value = appState.activeExpiry;
    }
    const openLegs = (strat?.legs || []).filter((l) => l.openQty !== 0 && l.symbol === sym).map((l) => ({ ...l, signedQty: l.openQty, price: l.avg, iv: getLegQuote(l).iv }));
    const stats = calcPayoffStats(openLegs, ch?.spot || 0, 0);
    $("statBE").textContent = stats?.bes?.length ? stats.bes.slice(0, 2).join(" / ") : "—";
    $("statMaxP").textContent = stats ? (stats.maxP == null ? "Unlimited" : fmtSigned(stats.maxP, 0)) : "—";
    $("statMaxL").textContent = stats ? (stats.maxL == null ? "Unlimited" : fmtSigned(stats.maxL, 0)) : "—";
    $("statPOP").textContent = stats ? `${stats.pop}%` : "—";
    $("statDelta").textContent = sm.netDelta.toFixed(1);
    $("statTheta").textContent = fmtSigned(sm.netTheta, 0);
    $("statGamma").textContent = sm.netGamma.toFixed(3);
    $("statVega").textContent = fmtSigned(sm.netVega, 0);
  }

  function renderPositions(strat) {
    const body = $("positionsBody");
    const legs = (strat?.legs || []).filter((l) => appState.showClosed || l.openQty !== 0);
    if (!legs.length) {
      body.innerHTML = `<tr><td colspan="9" class="empty-cell">No positions yet. Open <strong>🛠 Strategy Builder</strong>, <strong>Option Chain</strong>, or click <strong>+ Add Order</strong>!</td></tr>`;
      return;
    }
    body.innerHTML = legs.map((l) => {
      const p = legPnl(l), prev = prevLtpMap.get(l.id);
      const flash = (prev != null && p.ltp !== prev) ? (p.ltp > prev ? "dp-flash-up" : "dp-flash-dn") : "";
      prevLtpMap.set(l.id, p.ltp);
      const isClosed = l.openQty === 0;
      const sideCls = l.initialSide === "SELL" || l.openQty < 0 ? "s" : "b";
      const lotSize = l.lotSize || LOT_SIZES[l.symbol] || 1;
      const lots = l.openQty / lotSize;
      const inst = l.type === "FUT" ? `${fmtShortExp(l.expiry)} ${l.symbol} FUT` : `${fmtShortExp(l.expiry)} ${l.strike} ${l.type}`;
      const timeMeta = [
        l.entryTime ? `In: ${l.entryTime}` : "",
        l.exitTime ? `Out: ${l.exitTime}` : "",
      ].filter(Boolean).join(" • ");
      const pslPill = (!isClosed && l.premSl && l.premSl.enabled && l.premSl.triggerLtp > 0)
        ? `<span class="dp-leg-sl-pill" data-psl-leg="${l.id}" title="Armed Premium SL (${l.premSl.confirmTicks || 2} confirm ticks${l.premSl.linkedExitAll ? ', linked spread exit' : ''}) — click to edit">SL ₹${fmtNum(l.premSl.triggerLtp, 2)}</span>`
        : "";
      return `<tr class="${isClosed ? "closed-row" : ""}">
        <td><input type="checkbox" class="leg-chk" data-id="${l.id}" checked /></td>
        <td>
          <div><span class="dp-bs ${sideCls}">${sideCls.toUpperCase()}</span><strong class="dp-strike-link" data-leg-id="${l.id}" title="Click to view live strike chart">${inst}</strong> <span style="color:var(--muted);font-size:11px;">${l.symbol}</span>${pslPill}</div>
          ${timeMeta ? `<div class="dp-leg-times">${escapeHtml(timeMeta)}</div>` : ""}
        </td>
        <td class="num">${l.openQty} <span style="color:var(--muted);font-size:11px;">(${Number.isInteger(lots) ? lots : lots.toFixed(1)}L)</span></td>
        <td class="num">${fmtNum(l.avg, 2)}</td>
        <td class="num ${flash}"><strong>${fmtNum(p.ltp, 2)}</strong></td>
        <td class="num ${p.total > 0.01 ? "up" : p.total < -0.01 ? "down" : ""}"><strong>${fmtSigned(p.total, 0)}</strong></td>
        <td class="num ${p.unbooked > 0.01 ? "up" : p.unbooked < -0.01 ? "down" : ""}">${fmtSigned(p.unbooked, 0)}</td>
        <td class="num ${p.booked > 0.01 ? "up" : p.booked < -0.01 ? "down" : ""}">${fmtSigned(p.booked, 0)}</td>
        <td class="num">
          ${!isClosed ? `<button class="dp-act-btn" data-act="addlot" data-id="${l.id}">+1L</button>` : ""}
          <button class="dp-act-btn" data-act="edit" data-id="${l.id}">Edit</button>
          ${!isClosed ? `<button class="dp-act-btn exit" data-act="exit" data-id="${l.id}">Exit</button>` : ""}
          <button class="dp-act-btn del" data-act="del" data-id="${l.id}">×</button>
        </td>
      </tr>`;
    }).join("");
    body.querySelectorAll(".dp-act-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.id, act = btn.dataset.act;
        if (act === "addlot") addLotToLeg(id);
        else if (act === "edit") openEditLeg(id);
        else if (act === "exit") exitLeg(id);
        else if (act === "del") deleteLeg(id);
      });
    });
    body.querySelectorAll(".dp-strike-link").forEach((el) => {
      el.addEventListener("click", () => {
        const leg = getActiveStrat()?.legs.find((x) => x.id === el.dataset.legId);
        if (leg) openStrikeChartModal(leg);
      });
    });
    body.querySelectorAll(".dp-leg-sl-pill").forEach((el) => {
      el.addEventListener("click", () => openPremSlModal("active"));
    });
  }

  function renderChain() {
    const strat = getActiveStrat();
    $("chainStratLabel").textContent = strat?.name || "—";
    const sym = appState.activeSymbol;
    $("chainLotSizeInput").value = LOT_SIZES[sym] || 50;
    const ch = getChain(sym, appState.activeExpiry);
    const body = $("chainBody");
    if (!ch?.rows?.length) {
      body.innerHTML = `<tr><td colspan="9" class="empty-cell">Loading live ${sym} option chain…</td></tr>`;
      return;
    }
    const rows = ch.rows, atmIdx = rows.findIndex((r) => Number(r.strike) === Number(ch.atmStrike));
    const lo = Math.max(0, (atmIdx >= 0 ? atmIdx : Math.floor(rows.length / 2)) - 14);
    body.innerHTML = rows.slice(lo, Math.min(rows.length, lo + 29)).map((r) => `
      <tr class="${Number(r.strike) === Number(ch.atmStrike) ? "atm-row" : ""}">
        <td class="num">${(r.ceOi || 0).toLocaleString("en-IN")}</td>
        <td class="num">${r.ceIv ? r.ceIv.toFixed(1) : "—"}</td>
        <td class="num"><strong>${fmtNum(r.ceLtp, 2)}</strong></td>
        <td class="ctr"><button class="dp-oc-btn buy" data-side="BUY" data-type="CE" data-k="${r.strike}" data-ltp="${r.ceLtp}" data-iv="${r.ceIv || 14}">B</button><button class="dp-oc-btn sell" data-side="SELL" data-type="CE" data-k="${r.strike}" data-ltp="${r.ceLtp}" data-iv="${r.ceIv || 14}">S</button></td>
        <td class="ctr strike-col">${r.strike}</td>
        <td class="ctr"><button class="dp-oc-btn buy" data-side="BUY" data-type="PE" data-k="${r.strike}" data-ltp="${r.peLtp}" data-iv="${r.peIv || 14}">B</button><button class="dp-oc-btn sell" data-side="SELL" data-type="PE" data-k="${r.strike}" data-ltp="${r.peLtp}" data-iv="${r.peIv || 14}">S</button></td>
        <td class="num"><strong>${fmtNum(r.peLtp, 2)}</strong></td>
        <td class="num">${r.peIv ? r.peIv.toFixed(1) : "—"}</td>
        <td class="num">${(r.peOi || 0).toLocaleString("en-IN")}</td>
      </tr>`).join("");
    body.querySelectorAll(".dp-oc-btn").forEach((b) => {
      b.addEventListener("click", () => {
        placeOrder({
          symbol: sym, expiry: ch.expiry, strike: Number(b.dataset.k), type: b.dataset.type, side: b.dataset.side,
          lots: Math.max(1, Number($("chainLotsInput").value || 1)),
          lotSize: Math.max(1, Number($("chainLotSizeInput").value || LOT_SIZES[sym] || 50)),
          price: Number(b.dataset.ltp || 0), iv: Number(b.dataset.iv || 14),
        });
      });
    });
  }

  function renderOrderbook(strat) {
    const orders = strat?.orders || [];
    $("obCount").textContent = String(orders.length);
    const body = $("orderbookBody");
    if (!orders.length) { body.innerHTML = `<tr><td colspan="7" class="empty-cell">No paper orders placed yet.</td></tr>`; return; }
    body.innerHTML = [...orders].reverse().map((o, i) => `<tr>
      <td class="dp-mono">${escapeHtml(o.time)}</td>
      <td><span class="dp-bs ${o.side === "BUY" ? "b" : "s"}">${o.side[0]}</span>${o.side}</td>
      <td><strong class="dp-strike-link ob-strike-link" data-oidx="${orders.length - 1 - i}" title="Click to view strike chart">${escapeHtml(o.instrument)}</strong></td>
      <td class="num">${o.qty}</td>
      <td class="num">${fmtNum(o.price, 2)}</td>
      <td class="num ${o.realizedPnl > 0.01 ? "up" : o.realizedPnl < -0.01 ? "down" : ""}">${o.realizedPnl != null ? fmtSigned(o.realizedPnl, 0) : "—"}</td>
      <td style="color:var(--muted);">${escapeHtml(o.note || "")}</td>
    </tr>`).join("");
    body.querySelectorAll(".ob-strike-link").forEach((el) => {
      el.addEventListener("click", () => {
        const o = orders[Number(el.dataset.oidx)];
        if (!o) return;
        const m = String(o.instrument || "").match(/^([A-Z]+)\s+(\d+\s+\w+)\s+(\d+(?:\.\d+)?)\s+(CE|PE)$/);
        if (o.symbol && o.expiry && o.strike && o.type) {
          openStrikeChartModal({ symbol: o.symbol, expiry: o.expiry, strike: o.strike, type: o.type, avg: o.price, openQty: o.side === "BUY" ? o.qty : -o.qty });
        } else if (m) {
          const leg = (getActiveStrat()?.legs || []).find((l) => l.symbol === m[1] && Number(l.strike) === Number(m[3]) && l.type === m[4]);
          if (leg) openStrikeChartModal(leg);
          else showToast("Strike chart available for active/recent legs");
        }
      });
    });
  }

  function renderPayoffChart() {
    const strat = getActiveStrat(), sym = appState.activeSymbol;
    const ch = getChain(sym, appState.activeExpiry);
    const legs = (strat?.legs || []).filter((l) => l.openQty !== 0 && l.symbol === sym).map((l) => ({ ...l, signedQty: l.openQty, price: l.avg, iv: getLegQuote(l).iv }));
    drawPayoffCanvas($("payoffCanvas"), legs, ch?.spot || 0, lastPayoffHoverSpot, "payoffHover", 0, null);
  }

  function renderAll() {
    ensureStrategy();
    const strat = getActiveStrat();
    const sm = strategySummary(strat);
    $("activeStratName").textContent = strat.name;
    $("activeStratSub").textContent = `${sm.openCount} of ${sm.totalLegs} Positions`;
    const setK = (el, val) => { el.textContent = fmtSigned(val, 0); el.classList.toggle("up", val > 0.01); el.classList.toggle("down", val < -0.01); };
    setK($("mainTotalPnl"), sm.total); setK($("mainUnbookedPnl"), sm.unbooked); setK($("mainBookedPnl"), sm.booked);
    const fb = estimateChargesBreakdown(strat.orders || []);
    const fees = fb.total;
    const netEl = $("mainNetPnl");
    const tipText = [
      `Gross P&L: ${fmtSigned(sm.total, 0)}`,
      `• Brokerage (${(strat.orders || []).length} orders × ₹20): ₹${fb.brok.toFixed(0)}`,
      `• STT / CTT: ₹${fb.tax.toFixed(1)}`,
      `• Exchange Txn: ₹${fb.exch.toFixed(1)}`,
      `• Stamp + SEBI: ₹${(fb.stamp + fb.sebi).toFixed(1)}`,
      `• GST (18%): ₹${fb.gst.toFixed(1)}`,
      `Total Charges: ₹${Math.round(fees)}`,
    ].join("\n");
    if (netEl) {
      const netVal = sm.total - fees;
      setK(netEl, netVal);
      netEl.title = tipText;
    }
    const feesLbl = $("mainFeesLabel");
    if (feesLbl) {
      const nLegs = sm.totalLegs || 0;
      const nOrd = (strat.orders || []).length;
      if (nOrd > 0) {
        const tag = nLegs === 1 ? "1L" : nLegs > 1 ? `${nLegs}L` : `${nOrd}O`;
        feesLbl.textContent = `Fees (${tag}): ₹${Math.round(fees)}`;
        feesLbl.title = tipText;
      } else {
        feesLbl.textContent = "Fees: ₹0";
        feesLbl.title = "Add a single leg or spread to calculate brokerage & taxes.";
      }
    }
    const slBtn = $("slTgtBtn");
    if (slBtn) {
      const r = strat.riskRules;
      const on = r && r.enabled && (r.sl > 0 || r.tgt > 0);
      slBtn.textContent = on ? `🛡 ${r.sl > 0 ? `-₹${r.sl}` : ""}${r.sl > 0 && r.tgt > 0 ? "/" : ""}${r.tgt > 0 ? `+₹${r.tgt}` : ""}` : "🛡 SL/TGT";
      slBtn.style.borderColor = on ? "#f59e0b" : "";
    }
    const pslBtn = $("premSlBtn");
    if (pslBtn) {
      const armedCount = (strat.legs || []).filter((l) => l.openQty !== 0 && l.premSl && l.premSl.enabled && l.premSl.triggerLtp > 0).length;
      pslBtn.textContent = armedCount > 0 ? `🎯 SL (${armedCount})` : "🎯 Prem SL";
      pslBtn.style.borderColor = armedCount > 0 ? "#f59e0b" : "";
    }
    checkStrategyAutoSlTgt(strat, sm.total);
    checkLegPremiumSL(strat);
    checkDailyMaxLossGuard();
    updateExtraBadges();
    renderSidebar();
    renderMetricsBar(strat, sm);
    renderPositions(strat);
    renderChain();
    renderOrderbook(strat);
    if ($("tab-payoff").classList.contains("active")) renderPayoffChart();
    if ($("tab-builder").classList.contains("active")) renderBuilderAnalytics();
    if ($("tab-chart")?.classList.contains("active")) renderDraftChart();
    if ($("tab-oi")?.classList.contains("active")) renderOiAnalysis();
    if ($("tab-journal")?.classList.contains("active")) renderJournal();
    updateBiasChip();
    if (activeStrikeModal && !$("strikeChartModal")?.hidden) renderStrikeChart();
  }

  // ---------- Order Ops ----------
  function placeOrder({ symbol, expiry, strike, type, side, lots, lotSize, price, iv }, silent = false) {
    ensureStrategy();
    const strat = getActiveStrat();
    const signedQty = (side === "BUY" ? 1 : -1) * Math.round(lots * lotSize);
    const inst = type === "FUT" ? `${fmtShortExp(expiry)} ${symbol} FUT` : `${fmtShortExp(expiry)} ${strike} ${type}`;
    const existing = strat.legs.find((l) => l.symbol === symbol && l.expiry === expiry && l.type === type && Number(l.strike) === Number(strike) && l.openQty !== 0);
    let realized = null;
    const tsNow = nowDateTimeStr();
    if (existing) {
      const sameDir = (existing.openQty > 0 && signedQty > 0) || (existing.openQty < 0 && signedQty < 0);
      if (sameDir) {
        const newQty = existing.openQty + signedQty;
        existing.avg = ((Math.abs(existing.openQty) * existing.avg) + (Math.abs(signedQty) * price)) / Math.abs(newQty);
        existing.openQty = newQty;
      } else {
        const closed = Math.min(Math.abs(existing.openQty), Math.abs(signedQty));
        realized = (price - existing.avg) * closed * (existing.openQty > 0 ? 1 : -1);
        existing.booked = (existing.booked || 0) + realized;
        const rem = existing.openQty + signedQty;
        existing.openQty = rem;
        if (rem === 0) {
          existing.exitTime = tsNow;
        } else if ((rem > 0) !== (existing.initialSide === "BUY")) {
          existing.avg = price;
          existing.initialSide = rem > 0 ? "BUY" : "SELL";
          existing.entryTime = tsNow;
          existing.exitTime = "";
        }
      }
    } else {
      strat.legs.push({ id: uid(), symbol, expiry, strike: Number(strike), type, initialSide: side, openQty: signedQty, lotSize, avg: price, lastLtp: price, lastIv: iv || 14, booked: 0, entryTime: tsNow, exitTime: "" });
    }
    strat.orders.push({ time: tsNow, side, instrument: `${symbol} ${inst}`, symbol, expiry, strike: Number(strike), type, qty: Math.abs(signedQty), price, realizedPnl: realized, note: `${lots}L × ${lotSize}` });
    saveState(); renderAll();
    if (!silent) showToast(`${side} ${Math.abs(signedQty)} ${inst} @ ₹${fmtNum(price, 2)}`);
  }
  const addLotToLeg = (legId) => {
    const leg = getActiveStrat()?.legs.find((l) => l.id === legId);
    if (!leg || leg.openQty === 0) return;
    const q = getLegQuote(leg);
    placeOrder({ symbol: leg.symbol, expiry: leg.expiry, strike: leg.strike, type: leg.type, side: leg.openQty > 0 ? "BUY" : "SELL", lots: 1, lotSize: leg.lotSize || LOT_SIZES[leg.symbol] || 1, price: q.ltp, iv: q.iv });
  };
  const exitLeg = (legId) => {
    const leg = getActiveStrat()?.legs.find((l) => l.id === legId);
    if (!leg || leg.openQty === 0) return;
    const q = getLegQuote(leg), lotSize = leg.lotSize || LOT_SIZES[leg.symbol] || 1;
    placeOrder({ symbol: leg.symbol, expiry: leg.expiry, strike: leg.strike, type: leg.type, side: leg.openQty > 0 ? "SELL" : "BUY", lots: Math.abs(leg.openQty) / lotSize, lotSize, price: q.ltp, iv: q.iv });
  };
  const deleteLeg = (legId) => {
    const st = getActiveStrat();
    if (!st) return;
    st.legs = st.legs.filter((l) => l.id !== legId);
    saveState(); renderAll();
  };

  // ---------- Modals ----------
  async function syncOrderModalChain() {
    const sym = $("omSymbol").value, expSel = $("omExpiry");
    $("omLotSize").value = LOT_SIZES[sym] || 50;
    const ch = await fetchChain(sym, expSel.value || "", false);
    if (!ch) { $("omLiveHint").textContent = "Live LTP unavailable"; return; }
    const exps = ch.expiries || [];
    if (expSel.dataset.sym !== `${sym}:${exps.join(",")}`) {
      expSel.innerHTML = exps.map((e) => `<option value="${e}">${fmtShortExp(e)} (${e})</option>`).join("");
      expSel.dataset.sym = `${sym}:${exps.join(",")}`;
      expSel.value = ch.expiry || exps[0] || "";
    }
    if (!editingLegId && !$("omStrike").value) $("omStrike").value = ch.atmStrike || "";
    updateOrderModalHint();
  }
  function updateOrderModalHint() {
    const ch = getChain($("omSymbol").value, $("omExpiry").value);
    if (!ch) return;
    const q = getStrikeQuote($("omSymbol").value, $("omExpiry").value, Number($("omStrike").value || 0), $("omType").value);
    $("omLiveHint").textContent = `Spot: ${fmtNum(ch.spot, 2)} | Live LTP: ₹${fmtNum(q.ltp, 2)}`;
    if (!editingLegId && q.ltp > 0) $("omPrice").value = q.ltp.toFixed(2);
  }
  function openAddOrder() {
    editingLegId = null;
    $("orderModalTitle").textContent = "Add Option / Futures Order";
    $("omSaveBtn").textContent = "Add Order";
    $("omSymbol").value = appState.activeSymbol;
    $("omType").value = "CE"; $("omStrike").value = ""; $("omLots").value = 1; $("omPrice").value = "";
    omSide = "BUY"; $("omBuyBtn").classList.add("active"); $("omSellBtn").classList.remove("active");
    $("orderModal").hidden = false;
    syncOrderModalChain();
  }
  function openEditLeg(legId) {
    const leg = getActiveStrat()?.legs.find((l) => l.id === legId);
    if (!leg) return;
    editingLegId = legId;
    $("orderModalTitle").textContent = "Edit Position";
    $("omSaveBtn").textContent = "Save Changes";
    $("omSymbol").value = leg.symbol; $("omType").value = leg.type; $("omStrike").value = leg.strike;
    $("omLotSize").value = leg.lotSize || LOT_SIZES[leg.symbol] || 1;
    $("omLots").value = Math.max(1, Math.abs(leg.openQty) / (leg.lotSize || LOT_SIZES[leg.symbol] || 1));
    $("omPrice").value = leg.avg.toFixed(2);
    omSide = leg.openQty < 0 ? "SELL" : "BUY";
    $("omBuyBtn").classList.toggle("active", omSide === "BUY");
    $("omSellBtn").classList.toggle("active", omSide === "SELL");
    $("orderModal").hidden = false;
    syncOrderModalChain().then(() => { $("omExpiry").value = leg.expiry; updateOrderModalHint(); });
  }

  // ---------- Live Polling ----------
  async function refreshVisibleChains(force = false) {
    if (pollInFlight) return;
    pollInFlight = true;
    try {
      const needed = new Set([chainKey(appState.activeSymbol, appState.activeExpiry)]);
      for (const s of appState.strategies) for (const l of (s.legs || [])) if (l.openQty !== 0) needed.add(chainKey(l.symbol, l.expiry));
      for (const l of sbLegs) needed.add(chainKey(l.symbol, l.expiry));
      await Promise.all(Array.from(needed).map((k) => { const [sym, exp] = k.split("|"); return fetchChain(sym, exp === "nearest" ? "" : exp, force); }));
      if ($("tab-chart")?.classList.contains("active") && dcState.candles.length) {
        await mergeDraftLiveBars(dcState.symbol, dcState.tf);
      }
      if ($("tab-oi")?.classList.contains("active") && oiWindowMin > 0) {
        await fetchOiWindow(appState.activeSymbol, appState.activeExpiry, oiWindowMin);
      }
      fetchSignal925AndVix();
      $("lastTickTs").textContent = nowStr();
      renderAll();
    } finally {
      pollInFlight = false;
    }
  }
  function startPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    const ms = Number($("pollSelect").value || 0);
    $("liveDot").classList.toggle("on", ms > 0);
    if (ms > 0) pollTimer = setInterval(() => { if (!document.hidden) refreshVisibleChains(false); }, ms);
  }

  // ---------- Bind ALL Events IMMEDIATELY (never blocked by fetch!) ----------
  function bindEvents() {
    $("pollSelect").addEventListener("change", startPolling);
    $("refreshNowBtn").addEventListener("click", async () => {
      await loadState();
      renderAll();
      await refreshVisibleChains(true);
    });
    $("themeBtn").addEventListener("click", () => {
      const isL = document.documentElement.dataset.theme === "light";
      document.documentElement.dataset.theme = isL ? "" : "light";
      try { localStorage.setItem("hnse_theme", isL ? "dark" : "light"); } catch {}
      $("themeBtn").textContent = isL ? "☀" : "🌙";
      renderAll();
    });
    $("themeBtn").textContent = document.documentElement.dataset.theme === "light" ? "🌙" : "☀";

    // Header Menu Dropdown (fixed-positioned so never clipped on mobile/iPad)
    const dpMenuWrap = $("dpMenuWrap");
    const dpMenuBtn = $("dpMenuBtn");
    const dpMenu = $("dpMenu");
    if (dpMenuBtn && dpMenu && dpMenuWrap) {
      const posMenu = () => {
        const r = dpMenuBtn.getBoundingClientRect();
        dpMenu.style.top = `${Math.round(r.bottom + 6)}px`;
        dpMenu.style.right = `${Math.max(8, Math.round(window.innerWidth - r.right))}px`;
      };
      dpMenuBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const willOpen = dpMenu.hidden;
        dpMenu.hidden = !willOpen;
        if (willOpen) posMenu();
      });
      dpMenu.addEventListener("click", (e) => { if (e.target.closest(".dp-menu-item")) dpMenu.hidden = true; });
      document.addEventListener("click", (e) => { if (!dpMenuWrap.contains(e.target)) dpMenu.hidden = true; });
      window.addEventListener("resize", () => { if (!dpMenu.hidden) posMenu(); });
      window.addEventListener("keydown", (e) => { if (e.key === "Escape") dpMenu.hidden = true; });
    }
    $("dpMenuThemeBtn")?.addEventListener("click", () => $("themeBtn").click());
    $("dpFullscreenBtn")?.addEventListener("click", () => {
      if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {});
      else document.exitFullscreen?.().catch(() => {});
    });
    $("dpLogoutBtn")?.addEventListener("click", async () => {
      try {
        const res = await fetch("/api/logout", { method: "POST" });
        const d = await res.json().catch(() => ({}));
        if (d.pinConfigured === false) {
          showToast("No APP_PIN configured yet.");
          return;
        }
        window.location.href = "/login";
      } catch {
        window.location.href = "/login";
      }
    });

    $("mobSidebarBtn").addEventListener("click", () => $("dpSidebar").classList.add("open"));
    $("closeSidebarBtn").addEventListener("click", () => $("dpSidebar").classList.remove("open"));
    $("openBuilderBtn").addEventListener("click", () => switchTab("builder"));

    $("showClosedChk").addEventListener("change", (e) => { appState.showClosed = e.target.checked; saveState(); renderPositions(getActiveStrat()); });
    $("selectAllStratChk").addEventListener("change", (e) => { appState.selectedStrategyIds = e.target.checked ? appState.strategies.map((s) => s.id) : []; saveState(); renderSidebar(); });
    $("newStratBtn").addEventListener("click", () => {
      const name = prompt("New strategy name:", `Strategy ${appState.strategies.length + 1}`);
      if (!name || !name.trim()) return;
      const st = makeDefaultStrategy(appState.activeSymbol);
      st.name = name.trim();
      appState.strategies.push(st);
      appState.activeStrategyId = st.id;
      appState.selectedStrategyIds.push(st.id);
      saveState(); renderAll();
    });
    const renameFn = () => { const st = getActiveStrat(); if (!st) return; const n = prompt("Rename strategy:", st.name); if (n && n.trim()) { st.name = n.trim(); saveState(); renderAll(); } };
    $("renameStratBtn").addEventListener("click", renameFn);
    $("activeStratName").addEventListener("click", renameFn);
    $("deleteStratBtn").addEventListener("click", () => deleteStrategyById(appState.activeStrategyId));
    $("cloneStratBtn")?.addEventListener("click", () => {
      const src = getActiveStrat();
      if (!src) return;
      const copy = JSON.parse(JSON.stringify(src));
      copy.id = uid();
      copy.name = `${src.name} (Copy)`;
      copy.legs = (copy.legs || []).map((l) => ({ ...l, id: uid() }));
      copy.createdAt = new Date().toISOString();
      appState.strategies.push(copy);
      appState.activeStrategyId = copy.id;
      appState.selectedStrategyIds.push(copy.id);
      saveState();
      renderAll();
      showToast(`Cloned "${src.name}"`);
    });
    $("slTgtBtn")?.addEventListener("click", () => {
      const st = getActiveStrat();
      if (!st) return;
      const r = st.riskRules || { enabled: false, sl: 0, tgt: 0, trail: 0, peak: 0 };
      $("stEnabledChk").checked = Boolean(r.enabled);
      $("stSlInput").value = r.sl || "";
      $("stTgtInput").value = r.tgt || "";
      $("stTrailInput").value = r.trail || "";
      $("stStatusHint").textContent = r.peak > 0 ? `Peak P&L tracked: ${fmtSigned(r.peak, 0)} • Active SL triggers auto-exit + Telegram alert.` : "Leave 0 to disable any rule. Sends Telegram alert automatically on trigger.";
      $("slTgtModal").hidden = false;
    });
    $("closeSlTgtModal")?.addEventListener("click", () => { $("slTgtModal").hidden = true; });
    $("stClearBtn")?.addEventListener("click", () => {
      const st = getActiveStrat();
      if (st) { st.riskRules = { enabled: false, sl: 0, tgt: 0, trail: 0, peak: 0 }; saveState(); renderAll(); }
      $("slTgtModal").hidden = true;
      showToast("SL/Target rules cleared");
    });
    $("stSaveBtn")?.addEventListener("click", () => {
      const st = getActiveStrat();
      if (!st) return;
      st.riskRules = {
        enabled: $("stEnabledChk").checked,
        sl: Math.max(0, Number($("stSlInput").value || 0)),
        tgt: Math.max(0, Number($("stTgtInput").value || 0)),
        trail: Math.max(0, Number($("stTrailInput").value || 0)),
        peak: st.riskRules?.peak || 0,
      };
      saveState();
      renderAll();
      $("slTgtModal").hidden = true;
      showToast(st.riskRules.enabled ? "Auto SL/Target rules armed!" : "Rules saved (disabled)");
    });
    $("exportObCsvBtn")?.addEventListener("click", () => {
      const st = getActiveStrat();
      const orders = st?.orders || [];
      if (!orders.length) { showToast("No orders to export"); return; }
      const header = "Time,Side,Instrument,Qty,Price,RealizedPnL,Note";
      const rows = orders.map((o) => [o.time, o.side, `"${String(o.instrument || "").replace(/"/g, '""')}"`, o.qty, o.price, o.realizedPnl ?? "", `"${String(o.note || "").replace(/"/g, '""')}"`].join(","));
      const blob = new Blob([[header, ...rows].join("\n")], { type: "text/csv;charset=utf-8;" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${(st.name || "draft").replace(/[^a-z0-9]+/gi, "_")}_orderbook.csv`;
      a.click();
      URL.revokeObjectURL(a.href);
      showToast(`Exported ${orders.length} orders to CSV`);
    });
    $("exitAllBtn").addEventListener("click", () => {
      const open = (getActiveStrat()?.legs || []).filter((l) => l.openQty !== 0);
      if (!open.length) { showToast("No open positions"); return; }
      if (!confirm(`Exit all ${open.length} open position(s) at live LTP?`)) return;
      open.forEach((l) => exitLeg(l.id));
    });

    document.querySelectorAll("#symPills .dp-pill").forEach((b) => {
      b.addEventListener("click", () => {
        const nextSym = b.dataset.sym;
        appState.activeSymbol = nextSym;
        appState.activeExpiry = "";
        const st = getActiveStrat(); if (st) st.symbol = nextSym;
        saveState();
        // Update UI immediately (0ms feedback) — never wait for background pollInFlight
        renderAll();
        fetchRef925(nextSym);
        if ($("tab-chart")?.classList.contains("active")) loadDraftChart(true);
        fetchChain(nextSym, "", false).then((ch) => {
          if (appState.activeSymbol !== nextSym || !ch) return;
          appState.activeExpiry = ch.expiry || "";
          $("lastTickTs").textContent = nowStr();
          renderAll();
        });
      });
    });
    $("expirySelect").addEventListener("change", () => {
      const sym = appState.activeSymbol;
      const exp = $("expirySelect").value;
      appState.activeExpiry = exp;
      renderAll();
      fetchChain(sym, exp, false).then((ch) => {
        if (appState.activeSymbol !== sym || appState.activeExpiry !== exp || !ch) return;
        $("lastTickTs").textContent = nowStr();
        renderAll();
      });
    });
    document.querySelectorAll(".dp-tab").forEach((t) => t.addEventListener("click", () => switchTab(t.dataset.tab)));

    // Builder Events
    document.querySelectorAll("#sbCatTabs .sb-cat-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        const cat = tab.dataset.cat;
        document.querySelectorAll("#sbCatTabs .sb-cat-tab").forEach((t) => t.classList.toggle("active", t === tab));
        document.querySelectorAll("#sbPresets .sb-preset").forEach((btn) => { btn.hidden = btn.dataset.cat !== cat; });
      });
    });
    document.querySelectorAll("#sbPresets .sb-preset").forEach((b) => b.addEventListener("click", () => loadBuilderPreset(b.dataset.p, false)));
    $("sbChkAll").addEventListener("change", (e) => { sbLegs.forEach((l) => { l.checked = e.target.checked; }); renderBuilder(); });
    $("sbAddLegBtn").addEventListener("click", () => {
      const sym = appState.activeSymbol, ch = getChain(sym, appState.activeExpiry);
      const exp = ch?.expiry || appState.activeExpiry || "", k = ch?.atmStrike || 25200;
      const q = getStrikeQuote(sym, exp, k, "CE");
      sbLegs.push({ id: uid(), checked: true, symbol: sym, expiry: exp, strike: k, type: "CE", side: "BUY", lots: 1, lotSize: LOT_SIZES[sym] || 50, price: q.ltp > 0 ? q.ltp : 10, iv: q.iv || 14 });
      renderBuilder();
    });
    $("sbClearBtn").addEventListener("click", () => { sbLegs = []; renderBuilder(); });
    $("sbResetPricesBtn").addEventListener("click", () => { syncBuilderPricesFromLive(); renderBuilder(); showToast("Builder prices synced to live LTP"); });
    $("sbLoadActiveBtn").addEventListener("click", () => {
      const open = (getActiveStrat()?.legs || []).filter((l) => l.openQty !== 0);
      if (!open.length) { showToast("No open positions in active strategy"); return; }
      sbLegs = open.map((l) => ({
        id: uid(), checked: true, symbol: l.symbol, expiry: l.expiry, strike: l.strike, type: l.type,
        side: l.openQty > 0 ? "BUY" : "SELL",
        lots: Math.max(1, Math.round(Math.abs(l.openQty) / (l.lotSize || LOT_SIZES[l.symbol] || 1))),
        lotSize: l.lotSize || LOT_SIZES[l.symbol] || 50, price: getLegQuote(l).ltp, iv: getLegQuote(l).iv || 14,
      }));
      renderBuilder(); showToast(`Loaded ${sbLegs.length} open leg(s)`);
    });
    $("sbShiftDn").addEventListener("click", () => { sbLegs.forEach((l) => { if (l.checked) l.strike -= (STRIKE_STEPS[l.symbol] || 50); }); syncBuilderPricesFromLive(); renderBuilder(); });
    $("sbShiftUp").addEventListener("click", () => { sbLegs.forEach((l) => { if (l.checked) l.strike += (STRIKE_STEPS[l.symbol] || 50); }); syncBuilderPricesFromLive(); renderBuilder(); });
    $("sbWidthDn").addEventListener("click", () => {
      sbLegs.forEach((l) => {
        if (!l.checked) return;
        const st = STRIKE_STEPS[l.symbol] || 50;
        if (l.side === "BUY") l.strike += (l.type === "PE" ? st : -st);
      });
      syncBuilderPricesFromLive(); renderBuilder();
    });
    $("sbWidthUp").addEventListener("click", () => {
      sbLegs.forEach((l) => {
        if (!l.checked) return;
        const st = STRIKE_STEPS[l.symbol] || 50;
        if (l.side === "BUY") l.strike += (l.type === "PE" ? -st : st);
      });
      syncBuilderPricesFromLive(); renderBuilder();
    });
    $("sbHedgeBtn").addEventListener("click", () => {
      const shorts = sbLegs.filter((l) => l.checked && l.side === "SELL" && l.type !== "FUT");
      if (!shorts.length) { showToast("No short option leg to hedge"); return; }
      const s0 = shorts[0], dist = (STRIKE_STEPS[s0.symbol] || 50) * 4;
      const k = s0.type === "PE" ? s0.strike - dist : s0.strike + dist;
      const q = getStrikeQuote(s0.symbol, s0.expiry, k, s0.type);
      sbLegs.push({ id: uid(), checked: true, symbol: s0.symbol, expiry: s0.expiry, strike: k, type: s0.type, side: "BUY", lots: s0.lots, lotSize: s0.lotSize, price: q.ltp > 0 ? q.ltp : 5, iv: q.iv || 14 });
      renderBuilder(); showToast(`Added ${k} ${s0.type} hedge`);
    });
    $("sbMultSel").addEventListener("change", (e) => { sbMult = Number(e.target.value || 1); renderBuilderAnalytics(); });
    $("sbTradeAllBtn").addEventListener("click", () => {
      const chosen = sbLegs.filter((l) => l.checked);
      if (!chosen.length) { showToast("Select at least 1 leg"); return; }
      chosen.forEach((l) => placeOrder({ symbol: l.symbol, expiry: l.expiry, strike: l.strike, type: l.type, side: l.side, lots: l.lots * sbMult, lotSize: l.lotSize || LOT_SIZES[l.symbol] || 50, price: l.price, iv: l.iv }, true));
      showToast(`Traded ${chosen.length} leg(s) into ${getActiveStrat().name}`);
      switchTab("positions");
    });
    $("sbAddToNewBtn").addEventListener("click", () => {
      const chosen = sbLegs.filter((l) => l.checked);
      if (!chosen.length) { showToast("Select at least 1 leg"); return; }
      const name = prompt("New Draft Strategy name:", `${appState.activeSymbol} Strategy ${appState.strategies.length + 1}`);
      if (!name || !name.trim()) return;
      const st = makeDefaultStrategy(appState.activeSymbol);
      st.name = name.trim();
      appState.strategies.push(st);
      appState.activeStrategyId = st.id;
      appState.selectedStrategyIds.push(st.id);
      chosen.forEach((l) => placeOrder({ symbol: l.symbol, expiry: l.expiry, strike: l.strike, type: l.type, side: l.side, lots: l.lots * sbMult, lotSize: l.lotSize || LOT_SIZES[l.symbol] || 50, price: l.price, iv: l.iv }, true));
      saveState(); showToast(`Created "${st.name}" with ${chosen.length} leg(s)`);
      switchTab("positions");
    });

    document.querySelectorAll(".sb-subtab").forEach((b) => {
      b.addEventListener("click", () => {
        document.querySelectorAll(".sb-subtab").forEach((x) => x.classList.remove("active"));
        document.querySelectorAll(".sb-subpane").forEach((x) => x.classList.remove("active"));
        b.classList.add("active");
        $(`sb-sub-${b.dataset.sub}`).classList.add("active");
        $("sbGreeksMulWrap").style.display = b.dataset.sub === "greeks" ? "inline-flex" : "none";
        if (b.dataset.sub === "graph") requestAnimationFrame(renderBuilderAnalytics);
      });
    });
    $("sbGreeksMulChk").addEventListener("change", renderBuilderAnalytics);
    $("sbTargetSpotRange").addEventListener("input", (e) => { sbTargetPct = Number(e.target.value || 0); renderBuilderAnalytics(); });
    $("sbDteRange").addEventListener("input", (e) => { sbSimDays = Number(e.target.value || 0); renderBuilderAnalytics(); });
    $("sbSimResetBtn").addEventListener("click", () => { sbTargetPct = 0; sbSimDays = 0; $("sbTargetSpotRange").value = 0; $("sbDteRange").value = 0; renderBuilderAnalytics(); });

    // Order & Notes Modals
    $("addLegBtn").addEventListener("click", openAddOrder);
    $("closeOrderModal").addEventListener("click", () => { $("orderModal").hidden = true; });
    $("omCancelBtn").addEventListener("click", () => { $("orderModal").hidden = true; });
    $("omBuyBtn").addEventListener("click", () => { omSide = "BUY"; $("omBuyBtn").classList.add("active"); $("omSellBtn").classList.remove("active"); });
    $("omSellBtn").addEventListener("click", () => { omSide = "SELL"; $("omSellBtn").classList.add("active"); $("omBuyBtn").classList.remove("active"); });
    $("omSymbol").addEventListener("change", () => { $("omExpiry").dataset.sym = ""; $("omStrike").value = ""; syncOrderModalChain(); });
    $("omExpiry").addEventListener("change", updateOrderModalHint);
    $("omType").addEventListener("change", updateOrderModalHint);
    $("omStrike").addEventListener("input", updateOrderModalHint);
    $("omSaveBtn").addEventListener("click", () => {
      const sym = $("omSymbol").value, exp = $("omExpiry").value, type = $("omType").value;
      const strike = Number($("omStrike").value || 0);
      const lots = Math.max(0.01, Number($("omLots").value || 1));
      const lotSize = Math.max(1, Number($("omLotSize").value || LOT_SIZES[sym] || 1));
      const price = Math.max(0, Number($("omPrice").value || 0));
      if (type !== "FUT" && strike <= 0) { showToast("Enter a valid strike"); return; }
      if (editingLegId) {
        const leg = getActiveStrat()?.legs.find((l) => l.id === editingLegId);
        if (leg) {
          leg.symbol = sym; leg.expiry = exp; leg.type = type; leg.strike = strike;
          leg.lotSize = lotSize; leg.avg = price;
          leg.openQty = (omSide === "BUY" ? 1 : -1) * Math.round(lots * lotSize);
          leg.initialSide = omSide;
          saveState(); renderAll();
        }
      } else {
        placeOrder({ symbol: sym, expiry: exp, strike, type, side: omSide, lots, lotSize, price });
      }
      $("orderModal").hidden = true;
    });
    $("notesBtn").addEventListener("click", () => { $("notesTextarea").value = getActiveStrat()?.notes || ""; $("notesModal").hidden = false; });
    $("closeNotesModal").addEventListener("click", () => { $("notesModal").hidden = true; });
    $("saveNotesBtn").addEventListener("click", () => { const st = getActiveStrat(); if (st) { st.notes = $("notesTextarea").value; saveState(); showToast("Notes saved"); } $("notesModal").hidden = true; });

    // Payoff canvas hover
    const wireHover = (canvasId, onSet) => {
      const c = $(canvasId);
      const handle = (x) => {
        const rect = c.getBoundingClientRect();
        const ch = getChain(appState.activeSymbol, appState.activeExpiry);
        if (!ch?.spot) return;
        const frac = Math.max(0, Math.min(1, (x - rect.left - 64) / Math.max(1, rect.width - 86)));
        onSet(ch.spot * (0.94 + frac * 0.12));
      };
      c.addEventListener("mousemove", (e) => handle(e.clientX));
      c.addEventListener("touchmove", (e) => { if (e.touches[0]) handle(e.touches[0].clientX); }, { passive: true });
      c.addEventListener("mouseleave", () => onSet(null));
    };
    wireHover("payoffCanvas", (s) => { lastPayoffHoverSpot = s; renderPayoffChart(); });
    wireHover("sbPayoffCanvas", (s) => { sbHoverSpot = s; renderBuilderAnalytics(); });
    window.addEventListener("resize", () => {
      if ($("tab-payoff").classList.contains("active")) renderPayoffChart();
      if ($("tab-builder").classList.contains("active")) renderBuilderAnalytics();
      if ($("tab-chart")?.classList.contains("active")) renderDraftChart();
    });

    // Live Index Chart controls
    $("dcTfSel")?.addEventListener("change", () => loadDraftChart(true));
    $("dcRangeSel")?.addEventListener("change", () => loadDraftChart(true));
    $("dcPsychBtn")?.addEventListener("click", () => {
      dcState.psych = !dcState.psych;
      $("dcPsychBtn").classList.toggle("on", dcState.psych);
      $("dcPsychBtn").textContent = dcState.psych ? "Psych Levels: ON" : "Psych Levels: OFF";
      renderDraftChart();
    });
    $("dcDrawRefBtn")?.addEventListener("click", () => {
      dcState.refTime = ($("dcRefTimeInput").value || "09:25").trim();
      dcState.refPrice = $("dcRefPriceSel").value || "close";
      dcState.refEnabled = true;
      computeDraftRefLine();
      renderDraftChart();
      if (dcState.refLevel != null) showToast(`${dcState.refTime} (${dcState.refPrice}) line: ${fmtNum(dcState.refLevel, 2)}`);
    });
    $("dcClearRefBtn")?.addEventListener("click", () => {
      dcState.refEnabled = false;
      dcState.refLevel = null;
      renderDraftChart();
    });
    $("dcResetBtn")?.addEventListener("click", () => {
      dcState.viewEnd = dcState.candles.length + 3;
      dcState.viewStart = Math.max(-0.5, dcState.candles.length - 120);
      renderDraftChart();
    });
    wireDraftChartInteractions();
  }

  // ---------- Embedded Live Index Chart (Psych Levels + 9:25 Line) ----------
  const dcState = {
    symbol: "",
    tf: "5m",
    range: "2D",
    candles: [],
    prevClose: null,
    psych: true,
    refEnabled: true,
    refTime: "09:25",
    refPrice: "close",
    refLevel: null,
    viewStart: 0,
    viewEnd: 100,
    hoverIdx: -1,
    loading: false,
  };

  function computeDraftRefLine() {
    dcState.refLevel = null;
    if (!dcState.refEnabled || !dcState.candles.length) return;
    const latestDate = dcState.candles[dcState.candles.length - 1].date;
    const target = dcState.candles.find((c) => c.date === latestDate && c.time === dcState.refTime)
      || [...dcState.candles].reverse().find((c) => c.time === dcState.refTime);
    if (target) dcState.refLevel = Number(target[dcState.refPrice] ?? target.close);
  }

  function deleteStrategyById(id) {
    const st = appState.strategies.find((s) => s.id === id);
    if (!st) return;
    if (!confirm(`Delete strategy "${st.name}"?`)) return;
    appState.strategies = appState.strategies.filter((s) => s.id !== id);
    appState.selectedStrategyIds = appState.selectedStrategyIds.filter((x) => x !== id);
    if (!appState.strategies.length) {
      const fresh = makeDefaultStrategy(appState.activeSymbol || "NIFTY");
      appState.strategies = [fresh];
      appState.activeStrategyId = fresh.id;
      appState.selectedStrategyIds = [fresh.id];
    } else if (appState.activeStrategyId === id) {
      appState.activeStrategyId = appState.strategies[0].id;
    }
    saveState();
    renderAll();
    showToast(`Deleted "${st.name}"`);
  }

  let scChartMode = "5m"; // "5m" | "1m" | "line"
  let scLastCount = 0;
  let scView = { start: 0, count: 0, auto: true }; // auto=true fits all candles
  let scMouse = { x: -1, y: -1, inside: false };
  let scDrag = { active: false, startX: 0, startIdx: 0 };

  function scResetView() {
    scView = { start: 0, count: 0, auto: true };
    scHoverIdx = -1;
  }

  function scZoom(factor, focusFrac = 0.85) {
    if (scLastCount < 2) return;
    const curCount = scView.auto ? scLastCount : Math.max(2, scView.count);
    const curStart = scView.auto ? 0 : scView.start;
    const nextCount = Math.max(2, Math.min(scLastCount, Math.round(curCount * factor)));
    const anchor = curStart + curCount * focusFrac;
    let nextStart = Math.round(anchor - nextCount * focusFrac);
    nextStart = Math.max(0, Math.min(scLastCount - nextCount, nextStart));
    scView = { start: nextStart, count: nextCount, auto: nextCount >= scLastCount };
    renderStrikeChart();
  }

  function groupStrikeCandles(ticks, bucketMin = 5) {
    const out = [];
    for (const t of ticks) {
      const hhmm = String(t.ts || "").slice(0, 5) || nowStr().slice(0, 5);
      const parts = hhmm.split(":");
      const hh = parts[0] || "00";
      const mm = Number(parts[1] || 0);
      const bMm = bucketMin > 1 ? Math.floor(mm / bucketMin) * bucketMin : mm;
      const mKey = `${hh}:${String(bMm).padStart(2, "0")}`;
      const px = Number(t.ltp || 0);
      if (px <= 0) continue;
      const last = out[out.length - 1];
      if (!last || last.ts !== mKey) {
        out.push({ ts: mKey, o: px, h: px, l: px, c: px });
      } else {
        if (px > last.h) last.h = px;
        if (px < last.l) last.l = px;
        last.c = px;
      }
    }
    return out;
  }

  function openStrikeChartModal(leg) {
    activeStrikeModal = {
      id: leg.id,
      symbol: leg.symbol,
      expiry: leg.expiry,
      strike: Number(leg.strike),
      type: leg.type,
      avg: Number(leg.avg || 0),
      openQty: Number(leg.openQty || 0),
      sl: (leg.premSl && leg.premSl.enabled && leg.premSl.triggerLtp > 0) ? Number(leg.premSl.triggerLtp) : 0,
    };
    scResetView();
    scMouse = { x: -1, y: -1, inside: false };
    const modal = $("strikeChartModal");
    if (modal) modal.hidden = false;
    renderStrikeChart();
  }

  function renderStrikeChart() {
    if (!activeStrikeModal) return;
    const m = activeStrikeModal;
    const curLeg = getActiveStrat()?.legs?.find((l) => l.id === m.id);
    if (curLeg) {
      m.sl = (curLeg.premSl && curLeg.premSl.enabled && curLeg.premSl.triggerLtp > 0) ? Number(curLeg.premSl.triggerLtp) : 0;
    }
    const q = getStrikeQuote(m.symbol, m.expiry, m.strike, m.type);
    const ltp = q.ltp > 0 ? q.ltp : m.avg;
    recordStrikeTick(m.symbol, m.expiry, m.strike, m.type, ltp);
    const ticks = strikeTicks.get(strikeKey(m.symbol, m.expiry, m.strike, m.type)) || [{ ts: nowStr(), ltp }];
    const pts = ticks.length === 1 ? [{ ts: "Entry", ltp: m.avg || ltp }, ticks[0]] : ticks;
    const isCandles = scChartMode === "5m" || scChartMode === "1m";
    const allItems = isCandles ? groupStrikeCandles(pts, scChartMode === "5m" ? 5 : 1) : pts;
    scLastCount = allItems.length;

    // Slice visible window (supports zoom & pan)
    let vCount = scView.auto ? allItems.length : Math.max(2, Math.min(allItems.length, scView.count));
    let vStart = scView.auto ? 0 : Math.max(0, Math.min(allItems.length - vCount, scView.start));
    const vis = allItems.slice(vStart, vStart + vCount);

    const inst = m.type === "FUT" ? `${fmtShortExp(m.expiry)} ${m.symbol} FUT` : `${fmtShortExp(m.expiry)} ${m.strike} ${m.type}`;
    const pnl = m.openQty !== 0 ? (ltp - m.avg) * m.openQty : 0;
    const diff = ltp - m.avg;
    const pct = m.avg > 0 ? (diff / m.avg) * 100 : 0;
    $("scModalTitle").textContent = `${m.symbol} ${inst}`;
    $("scModalSub").innerHTML = `Avg: ₹${fmtNum(m.avg, 2)} • Live LTP: <strong>₹${fmtNum(ltp, 2)}</strong> (${diff >= 0 ? "+" : ""}${diff.toFixed(2)}, ${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%)` +
      (m.openQty !== 0 ? ` • P&L: <strong class="${pnl >= 0 ? "up" : "down"}">${fmtSigned(pnl, 0)}</strong>` : "") +
      (m.sl > 0 ? ` • <span style="color:#f87171;">SL: ₹${fmtNum(m.sl, 2)}</span>` : "");

    const b5 = $("sc5mBtn"), b1 = $("sc1mBtn"), lBtn = $("scLineBtn");
    if (b5) b5.style.borderColor = scChartMode === "5m" ? "#3b82f6" : "";
    if (b1) b1.style.borderColor = scChartMode === "1m" ? "#3b82f6" : "";
    if (lBtn) lBtn.style.borderColor = scChartMode === "line" ? "#3b82f6" : "";

    const canvas = $("strikeChartCanvas");
    if (!canvas) return;
    const rect = canvas.parentElement.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    const W = rect.width, H = rect.height;
    const isLight = document.documentElement.dataset.theme === "light";
    ctx.clearRect(0, 0, W, H);

    // TradingView-style right price axis
    const pad = { l: 12, r: 64, t: 16, b: 26 };
    const pW = W - pad.l - pad.r, pH = H - pad.t - pad.b;
    let yMin = m.avg > 0 ? m.avg : Infinity, yMax = m.avg > 0 ? m.avg : -Infinity;
    if (m.sl > 0) {
      if (m.sl < yMin) yMin = m.sl;
      if (m.sl > yMax) yMax = m.sl;
    }
    if (isCandles) {
      for (const c of vis) { if (c.l < yMin) yMin = c.l; if (c.h > yMax) yMax = c.h; }
    } else {
      for (const p of vis) { if (p.ltp < yMin) yMin = p.ltp; if (p.ltp > yMax) yMax = p.ltp; }
    }
    const yPad = Math.max(0.5, (yMax - yMin) * 0.16);
    yMin -= yPad; yMax += yPad;
    const yOf = (v) => pad.t + ((yMax - v) / Math.max(1e-6, yMax - yMin)) * pH;
    const priceAtY = (y) => yMax - ((y - pad.t) / Math.max(1, pH)) * (yMax - yMin);

    const drawPill = (x, y, text, bg, fg = "#fff", align = "left") => {
      ctx.font = "10.5px ui-monospace, monospace";
      const tw = ctx.measureText(text).width + 10;
      const th = 17;
      const bx = align === "center" ? x - tw / 2 : x;
      ctx.fillStyle = bg;
      ctx.fillRect(bx, y - th / 2, tw, th);
      ctx.fillStyle = fg;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(text, bx + tw / 2, y + 0.5);
    };

    // Grid + Right Y-Axis labels
    ctx.strokeStyle = isLight ? "#e2e8f0" : "#1e293b";
    ctx.lineWidth = 1;
    ctx.font = "10.5px ui-monospace, monospace";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (let i = 0; i <= 4; i++) {
      const yy = Math.round(pad.t + (pH * i) / 4) + 0.5;
      const val = yMax - ((yMax - yMin) * i) / 4;
      ctx.beginPath(); ctx.moveTo(pad.l, yy); ctx.lineTo(W - pad.r, yy); ctx.stroke();
      ctx.fillStyle = isLight ? "#64748b" : "#8b9bb4";
      ctx.fillText(val.toFixed(2), W - pad.r + 6, yy);
    }

    // Entry Avg dashed line + right pill
    if (m.avg >= yMin && m.avg <= yMax) {
      const ay = Math.round(yOf(m.avg)) + 0.5;
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = "#f59e0b";
      ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.moveTo(pad.l, ay); ctx.lineTo(W - pad.r, ay); ctx.stroke();
      ctx.fillStyle = "#f59e0b";
      ctx.textAlign = "left";
      ctx.textBaseline = "bottom";
      ctx.fillText(`Avg ${m.avg.toFixed(2)}`, pad.l + 4, ay - 2);
      ctx.restore();
      drawPill(W - pad.r + 1, ay, m.avg.toFixed(1), "#d97706", "#fff");
    }

    // Armed SL dashed line + right pill
    if (m.sl > 0 && m.sl >= yMin && m.sl <= yMax) {
      const sy = Math.round(yOf(m.sl)) + 0.5;
      ctx.save();
      ctx.setLineDash([6, 3]);
      ctx.strokeStyle = "#ef4444";
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(pad.l, sy); ctx.lineTo(W - pad.r, sy); ctx.stroke();
      ctx.fillStyle = "#ef4444";
      ctx.textAlign = "left";
      ctx.textBaseline = "bottom";
      ctx.fillText(`SL ${m.sl.toFixed(2)}`, pad.l + 4, sy - 2);
      ctx.restore();
      drawPill(W - pad.r + 1, sy, m.sl.toFixed(1), "#dc2626", "#fff");
    }

    // Live LTP dashed line + pill
    const ly = Math.round(yOf(ltp)) + 0.5;
    const isProfit = m.openQty === 0 ? diff >= 0 : pnl >= 0;
    const liveCol = isProfit ? "#16a34a" : "#dc2626";
    ctx.save();
    ctx.setLineDash([2, 3]);
    ctx.strokeStyle = isProfit ? "rgba(34,197,94,0.45)" : "rgba(239,68,68,0.45)";
    ctx.beginPath(); ctx.moveTo(pad.l, ly); ctx.lineTo(W - pad.r, ly); ctx.stroke();
    ctx.restore();
    drawPill(W - pad.r + 1, ly, ltp.toFixed(1), liveCol, "#fff");

    // Draw Candles or Line
    const n = vis.length;
    const slotW = pW / Math.max(1, n);
    const xOf = (i) => isCandles
      ? pad.l + slotW * i + slotW / 2
      : pad.l + (i / Math.max(1, n - 1)) * pW;

    if (isCandles && n > 0) {
      const bodyW = Math.max(2, Math.min(18, slotW * 0.65));
      vis.forEach((c, i) => {
        const cx = xOf(i);
        const bull = c.c >= c.o;
        const col = bull ? "#22c55e" : "#ef4444";
        ctx.strokeStyle = col;
        ctx.lineWidth = 1.25;
        ctx.beginPath(); ctx.moveTo(cx, yOf(c.h)); ctx.lineTo(cx, yOf(c.l)); ctx.stroke();
        const yTop = yOf(Math.max(c.o, c.c));
        const yBot = yOf(Math.min(c.o, c.c));
        ctx.fillStyle = col;
        ctx.fillRect(cx - bodyW / 2, yTop, bodyW, Math.max(1.5, yBot - yTop));
      });
    } else if (n > 0) {
      const lineCol = isProfit ? "#22c55e" : "#ef4444";
      ctx.beginPath();
      vis.forEach((p, i) => i ? ctx.lineTo(xOf(i), yOf(p.ltp)) : ctx.moveTo(xOf(i), yOf(p.ltp)));
      ctx.strokeStyle = lineCol;
      ctx.lineWidth = 2.2;
      ctx.stroke();

      ctx.lineTo(xOf(n - 1), pad.t + pH);
      ctx.lineTo(xOf(0), pad.t + pH);
      ctx.closePath();
      ctx.fillStyle = isProfit ? "rgba(34, 197, 94, 0.14)" : "rgba(239, 68, 68, 0.14)";
      ctx.fill();
    }

    // X-Axis ticks (up to 6 evenly spaced)
    ctx.fillStyle = isLight ? "#475569" : "#94a3b8";
    ctx.font = "10px ui-monospace, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const step = Math.max(1, Math.ceil(n / 6));
    for (let i = 0; i < n; i += step) {
      ctx.fillText(vis[i].ts, xOf(i), pad.t + pH + 7);
    }
    if (n > 1 && (n - 1) % step !== 0) {
      ctx.fillText(vis[n - 1].ts, xOf(n - 1), pad.t + pH + 7);
    }

    // Interactive Crosshair (both X & Y + price/time pills)
    const hi = (scHoverIdx >= 0 && scHoverIdx < n) ? scHoverIdx : n - 1;
    const hItem = vis[hi];
    if (scMouse.inside && n > 0 && hItem) {
      const cx = Math.round(xOf(hi)) + 0.5;
      const cy = Math.round(Math.max(pad.t, Math.min(pad.t + pH, scMouse.y))) + 0.5;
      ctx.save();
      ctx.strokeStyle = isLight ? "rgba(15,23,42,0.35)" : "rgba(148,163,184,0.45)";
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(cx, pad.t); ctx.lineTo(cx, pad.t + pH); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(pad.l, cy); ctx.lineTo(W - pad.r, cy); ctx.stroke();
      ctx.restore();
      drawPill(W - pad.r + 1, cy, priceAtY(cy).toFixed(2), isLight ? "#334155" : "#475569", "#fff");
      drawPill(cx, pad.t + pH + 10, hItem.ts, isLight ? "#334155" : "#475569", "#fff", "center");
    }

    if (isCandles && hItem) {
      $("scHoverInfo").textContent = `${hItem.ts} • O ₹${fmtNum(hItem.o, 2)}  H ₹${fmtNum(hItem.h, 2)}  L ₹${fmtNum(hItem.l, 2)}  C ₹${fmtNum(hItem.c, 2)} • ${n}/${allItems.length} candle(s) • Wheel: Zoom • Drag: Pan`;
    } else if (hItem) {
      $("scHoverInfo").textContent = `${hItem.ts} • Option Price: ₹${fmtNum(hItem.ltp, 2)} • ${ticks.length} ticks • Wheel: Zoom • Drag: Pan`;
    }
  }

  // ---------- Smart OI Analysis & 09:25 Direction Compass ----------
  const ref925Cache = new Map();
  let oiMode = "chg"; // "chg" | "total"
  let oiWindowMin = 0; // 0 = Full Day, 5/10/15/30/60 = rolling intraday window
  let oiWindowData = null;
  let oiHoverIdx = -1;
  let lastOiBiasCat = "neutral";

  // Smart Telegram trade direction alerts (persisted toggle + anti-spam signal change & 5m cooldown)
  const TG_ALERT_LS = "hnse_draft_tg_alert";
  const TG_SL_ONLY_LS = "hnse_tg_sl_only";
  let tgAlertOn = false;
  let tgSlOnly = false;
  try { tgAlertOn = localStorage.getItem(TG_ALERT_LS) === "1"; } catch {}
  try { tgSlOnly = localStorage.getItem(TG_SL_ONLY_LS) === "1"; } catch {}
  const tgLastSignal = new Map(); // sym -> { key, ts }
  const premSlNearSentMap = new Map(); // legId -> true while inside near-zone (hysteresis)

  // Return actionable intraday strikes (ATM ± N) so deep OTM hedge walls (e.g. 79000 PE / 86000 CE) don't hide real support/resistance
  function getActionableOiRows(ch, n = 10) {
    const allRows = ch?.rows || [];
    if (!allRows.length) return [];
    const atmIdx = allRows.findIndex((r) => Number(r.strike) === Number(ch.atmStrike));
    const center = atmIdx >= 0 ? atmIdx : Math.floor(allRows.length / 2);
    return allRows.slice(Math.max(0, center - n), Math.min(allRows.length, center + n + 1));
  }

  // Smart 3-level live S/R helper:
  // - activeSup: highest Put OI strike <= Spot (in-profit Put writers defending floor)
  // - activeRes: highest Call OI strike >= Spot (in-profit Call writers defending ceiling)
  // - brokenSup / brokenRes: trapped overall OI walls flipped across Spot
  function computeSmartSRLevels(ch, rows) {
    const srRows = (rows && rows.length) ? rows : getActionableOiRows(ch, 10);
    if (!srRows.length) return { activeSup: null, activeRes: null, brokenSup: null, brokenRes: null, maxPain: 0 };
    const spot = Number(ch?.spot || 0);
    const below = spot > 0 ? srRows.filter((r) => Number(r.strike) <= spot) : srRows;
    const above = spot > 0 ? srRows.filter((r) => Number(r.strike) >= spot) : srRows;

    const rawTopPe = srRows.reduce((a, b) => (b.peOi || 0) > (a.peOi || 0) ? b : a, srRows[0]);
    const rawTopCe = srRows.reduce((a, b) => (b.ceOi || 0) > (a.ceOi || 0) ? b : a, srRows[0]);
    const activeSup = below.length ? below.reduce((a, b) => (b.peOi || 0) > (a.peOi || 0) ? b : a, below[0]) : rawTopPe;
    const activeRes = above.length ? above.reduce((a, b) => (b.ceOi || 0) > (a.ceOi || 0) ? b : a, above[0]) : rawTopCe;

    const brokenSup = (spot > 0 && rawTopPe && Number(rawTopPe.strike) > spot && Number(rawTopPe.strike) !== Number(activeSup?.strike))
      ? rawTopPe : null;
    const brokenRes = (spot > 0 && rawTopCe && Number(rawTopCe.strike) < spot && Number(rawTopCe.strike) !== Number(activeRes?.strike))
      ? rawTopCe : null;
    return { activeSup, activeRes, brokenSup, brokenRes, maxPain: computeMaxPain(srRows) };
  }

  function buildTgDirectionMessage(sym, ch, sig) {
    const winRows = getActionableOiRows(ch, 10);
    const sr = computeSmartSRLevels(ch, winRows);
    const diffStr = sig.diff925 != null ? `${sig.diff925 >= 0 ? "+" : ""}${sig.diff925.toFixed(0)} pts` : "—";
    const chgPct = ch?.dayChangePct != null ? `${ch.dayChangePct >= 0 ? "+" : ""}${ch.dayChangePct.toFixed(2)}%` : "";
    const act = sig.cat === "bullish" ? "Check Bullish Spreads" : sig.cat === "bearish" ? "Check Bearish Spreads" : "Wait / Neutral Condor";
    const topCe = [...winRows].sort((a, b) => (b.ceChgOi || 0) - (a.ceChgOi || 0)).slice(0, 2).filter((r) => (r.ceChgOi || 0) > 0);
    const topPe = [...winRows].sort((a, b) => (b.peChgOi || 0) - (a.peChgOi || 0)).slice(0, 2).filter((r) => (r.peChgOi || 0) > 0);
    const ceTopStr = topCe.map((r) => `${r.strike} (${fmtOISigned(r.ceChgOi)})`).join(", ") || "—";
    const peTopStr = topPe.map((r) => `${r.strike} (${fmtOISigned(r.peChgOi)})`).join(", ") || "—";
    return [
      `🎯 <b>TRADE DIRECTION ALERT: ${sym}</b>`,
      `Signal: <b>${sig.label}</b>`,
      `Spot: <b>₹${fmtNum(sig.spot, 2)}</b> (${chgPct})`,
      `Strategy Level: <b>${sig.close925 > 0 ? "₹" + fmtNum(sig.close925, 2) : "—"}</b> (${diffStr})`,
      `Call OI Chg (ATM±10): <b>${fmtOISigned(sig.totCeChg)}</b> | Put OI Chg (ATM±10): <b>${fmtOISigned(sig.totPeChg)}</b>`,
      `Top CE+ Strikes: <b>${ceTopStr}</b>`,
      `Top PE+ Strikes: <b>${peTopStr}</b>`,
      `PCR: <b>${sig.pcrTotal != null ? sig.pcrTotal.toFixed(2) : "—"}</b> | Max Pain: <b>${sr.maxPain || "—"}</b>`,
      sr.activeRes && sr.activeSup ? `Active Res: <b>${sr.activeRes.strike}</b> (${fmtOI(sr.activeRes.ceOi)}) | Active Sup: <b>${sr.activeSup.strike}</b> (${fmtOI(sr.activeSup.peOi)})` : "",
      sr.brokenSup ? `⚠ Broken Sup (Trapped PE): <b>${sr.brokenSup.strike}</b> (${(sr.brokenSup.peChgOi || 0) < 0 ? "Unwinding — Breakdown" : "Adding — Trap Watch"})` : "",
      sr.brokenRes ? `⚠ Broken Res (Trapped CE): <b>${sr.brokenRes.strike}</b> (${(sr.brokenRes.ceChgOi || 0) < 0 ? "Covering — Breakout" : "Adding — Trap Watch"})` : "",
      `Action: <i>${act}</i> • ${nowStr()} IST`,
    ].filter(Boolean).join("\n");
  }

  async function sendTgDirectionAlert(sym, ch, sig, manual = false, dedupeKey = "") {
    const text = buildTgDirectionMessage(sym, ch, sig);
    try {
      const r = await fetch("/api/telegram/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text,
          force: true,
          manual,
          priority: manual ? "critical" : "warning",
          dedupeKey: dedupeKey ? `oi:${sym}:${dedupeKey}` : "",
          cooldownSec: 600,
        }),
      });
      const j = await r.json().catch(() => ({}));
      if (manual) {
        if (r.ok && j.ok) showToast(`Telegram alert sent for ${sym}`);
        else showToast(j.error || "Configure Telegram in Settings first");
      }
    } catch {
      if (manual) showToast("Could not reach Telegram endpoint");
    }
  }

  function isInMarketHours(sym) {
    const now = new Date();
    const dayStr = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata", weekday: "short" }).format(now);
    if (dayStr === "Sat" || dayStr === "Sun") return false;
    const hm = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false }).format(now);
    if (sym === "CRUDEOIL" || sym === "CRUDEOILM") return hm >= "09:00" && hm <= "23:30";
    return hm >= "09:15" && hm <= "15:30";
  }

  function maybeAutoTgAlert(sym, ch, sig) {
    if (!tgAlertOn || tgSlOnly || !sig || !ch?.rows?.length || !(sig.spot > 0)) return;
    if (!isInMarketHours(sym)) return;
    const sr = computeSmartSRLevels(ch, getActionableOiRows(ch, 10));
    const srTol = sig.spot * 0.0015; // ±0.15% around active/broken OI wall

    const nearSup = sr.activeSup?.strike > 0 && Math.abs(sig.spot - sr.activeSup.strike) <= srTol;
    const nearRes = sr.activeRes?.strike > 0 && Math.abs(sig.spot - sr.activeRes.strike) <= srTol;
    const nearBrokenSup = sr.brokenSup?.strike > 0 && Math.abs(sig.spot - sr.brokenSup.strike) <= srTol;
    const nearBrokenRes = sr.brokenRes?.strike > 0 && Math.abs(sig.spot - sr.brokenRes.strike) <= srTol;
    const near925Decisive = sig.near925 && /AT Strategy Level • OI/.test(sig.label);

    let triggerKey = "";
    let triggerTitle = "";
    if (near925Decisive) {
      triggerKey = `925:${sig.label}`;
      triggerTitle = sig.label;
    } else if (nearSup) {
      triggerKey = `SUP:${sr.activeSup.strike}`;
      triggerTitle = `🟢 AT ACTIVE SUPPORT ${sr.activeSup.strike} (PE OI ${fmtOI(sr.activeSup.peOi)})`;
    } else if (nearRes) {
      triggerKey = `RES:${sr.activeRes.strike}`;
      triggerTitle = `🔴 AT ACTIVE RESISTANCE ${sr.activeRes.strike} (CE OI ${fmtOI(sr.activeRes.ceOi)})`;
    } else if (nearBrokenSup) {
      triggerKey = `BSUP:${sr.brokenSup.strike}`;
      triggerTitle = `⚠ RETESTING BROKEN SUP ${sr.brokenSup.strike} (Trapped PE)`;
    } else if (nearBrokenRes) {
      triggerKey = `BRES:${sr.brokenRes.strike}`;
      triggerTitle = `⚠ RETESTING BROKEN RES ${sr.brokenRes.strike} (Trapped CE)`;
    } else {
      return; // Silent everywhere else — sniper setups only!
    }

    const prev = tgLastSignal.get(sym);
    const now = Date.now();
    if (prev && prev.key === triggerKey && (now - prev.ts) < 600000) return;
    tgLastSignal.set(sym, { key: triggerKey, ts: now });
    sendTgDirectionAlert(sym, ch, { ...sig, label: triggerTitle }, false, triggerKey);
    showToast(`🔔 TG Alert: ${sym} ${triggerTitle}`);
  }

  async function fetchOiWindow(sym, exp, mins) {
    if (!mins || mins <= 0) { oiWindowData = null; return; }
    try {
      const qs = new URLSearchParams({ symbol: sym, minutes: String(mins) });
      if (exp) qs.set("expiry", exp);
      const r = await fetch(`/api/draft/oi-window?${qs.toString()}`);
      if (!r.ok) return;
      const d = await r.json();
      if (d.ok && appState.activeSymbol === sym && oiWindowMin === mins) oiWindowData = d;
    } catch {}
  }

  const fmtOI = (v) => {
    const abs = Math.abs(Number(v || 0));
    const sgn = v < 0 ? "-" : "";
    if (abs >= 1e7) return `${sgn}${(abs / 1e7).toFixed(2)}Cr`;
    if (abs >= 1e5) return `${sgn}${(abs / 1e5).toFixed(2)}L`;
    if (abs >= 1e3) return `${sgn}${(abs / 1e3).toFixed(1)}k`;
    return `${sgn}${Math.round(abs)}`;
  };
  const fmtOISigned = (v) => `${v > 0 ? "+" : ""}${fmtOI(v)}`;

  async function fetchRef925(sym) {
    if (!sym) return;
    if (ref925Cache.has(sym)) { updateBiasChip(); return; }
    try {
      const r = await fetch(`/api/draft/ref925?symbol=${encodeURIComponent(sym)}`);
      if (!r.ok) return;
      const d = await r.json();
      if (d.ok && d.close925 > 0) {
        ref925Cache.set(sym, d);
        updateBiasChip();
        if ($("tab-oi")?.classList.contains("active")) renderOiAnalysis();
      }
    } catch {}
  }

  function computeDirectionSignal(sym, ch) {
    const spot = ch?.spot || 0;
    const ref = ref925Cache.get(sym);
    const close925 = ref?.close925 || 0;
    const diff925 = (spot > 0 && close925 > 0) ? spot - close925 : null;
    const pct925 = (diff925 != null && close925 > 0) ? (diff925 / close925) * 100 : null;
    // Smart ±0.12% dead-zone around 09:25 close (~30 pts NIFTY, ~75 pts BANKNIFTY, ~100 pts SENSEX) to prevent whipsaw flips!
    const bufferPts = close925 > 0 ? close925 * 0.0012 : 0;
    let bias925 = 0; // 1 = decisively above, -1 = decisively below, 0 = near/at 09:25 zone
    let near925 = false;
    if (diff925 != null) {
      if (diff925 > bufferPts) bias925 = 1;
      else if (diff925 < -bufferPts) bias925 = -1;
      else near925 = true;
    }

    let totCe = 0, totPe = 0, totCeChg = 0, totPeChg = 0;
    const oiWinRows = ch?.rows?.length ? getActionableOiRows(ch, 10) : [];
    for (const r of oiWinRows) {
      totCe += Number(r.ceOi || 0);
      totPe += Number(r.peOi || 0);
      totCeChg += Number(r.ceChgOi || 0);
      totPeChg += Number(r.peChgOi || 0);
    }
    const pcrTotal = totCe > 0 ? totPe / totCe : null;
    const pcrChg = totCeChg > 0 ? totPeChg / totCeChg : null;
    const oiDiff = totPeChg - totCeChg;
    // Require meaningful OI imbalance (>5% of total combined OI change)
    const oiScale = Math.max(1e4, (Math.abs(totPeChg) + Math.abs(totCeChg)) * 0.05);
    const biasOi = Math.abs(oiDiff) < oiScale ? 0 : (oiDiff > 0 ? 1 : -1);

    let label = "◆ WAIT / CHOPPY";
    let cls = "mix";
    let cat = "neutral";
    if (bias925 === 1 && biasOi === 1) { label = "▲▲ STRONG BULLISH"; cls = "bull"; cat = "bullish"; }
    else if (bias925 === -1 && biasOi === -1) { label = "▼▼ STRONG BEARISH"; cls = "bear"; cat = "bearish"; }
    else if (near925 && biasOi === 1) { label = "▲ AT Strategy Level • OI BULLISH"; cls = "bull"; cat = "bullish"; }
    else if (near925 && biasOi === -1) { label = "▼ AT Strategy Level • OI BEARISH"; cls = "bear"; cat = "bearish"; }
    else if (near925) { label = "◆ AT Strategy Level • WAIT"; cls = "mix"; cat = "neutral"; }
    else if (bias925 === 1 && biasOi === 0) { label = "▲ BULLISH (Above Strategy Level)"; cls = "bull"; cat = "bullish"; }
    else if (bias925 === -1 && biasOi === 0) { label = "▼ BEARISH (Below Strategy Level)"; cls = "bear"; cat = "bearish"; }
    else if (bias925 === 1 && biasOi === -1) { label = "◆ MIXED (Price↑ / Call OI↑)"; cls = "mix"; cat = "neutral"; }
    else if (bias925 === -1 && biasOi === 1) { label = "◆ MIXED (Price↓ / Put OI↑)"; cls = "mix"; cat = "neutral"; }
    else if (biasOi === 1) { label = "▲ MILD BULLISH (Put OI)"; cls = "mix"; cat = "bullish"; }
    else if (biasOi === -1) { label = "▼ MILD BEARISH (Call OI)"; cls = "mix"; cat = "bearish"; }

    return { spot, close925, diff925, pct925, bufferPts, near925, totCe, totPe, totCeChg, totPeChg, pcrTotal, pcrChg, label, cls, cat };
  }

  function updateBiasChip() {
    const chip = $("liveBiasChip");
    if (!chip) return;
    const sym = appState.activeSymbol;
    const ch = getChain(sym, appState.activeExpiry);
    const sig = computeDirectionSignal(sym, ch);
    lastOiBiasCat = sig.cat;
    if (sig.close925 > 0) {
      const sign = sig.diff925 >= 0 ? "+" : "";
      $("bias925Text").textContent = `Strategy Level ${Math.round(sig.close925)} (${sign}${sig.diff925.toFixed(0)})`;
      chip.title = `Strategy Level: ${sig.close925.toFixed(2)} | Neutral Dead-Zone: ±${Math.round(sig.bufferPts)} pts (±0.12%) | ${sig.near925 ? "INSIDE dead-zone — OI breaks the tie" : "Decisively outside dead-zone"}`;
    } else {
      $("bias925Text").textContent = "Strategy Level: —";
    }
    $("biasSignalText").textContent = sig.label;
    chip.className = `dp-bias-chip ${sig.cls}`;
    maybeAutoTgAlert(sym, ch, sig);
  }

  function computeMaxPain(rows) {
    if (!rows.length) return 0;
    let bestK = rows[0].strike, bestLoss = Infinity;
    for (const cand of rows) {
      const k = cand.strike;
      let loss = 0;
      for (const r of rows) {
        if (k > r.strike) loss += (k - r.strike) * (r.ceOi || 0);
        if (k < r.strike) loss += (r.strike - k) * (r.peOi || 0);
      }
      if (loss < bestLoss) { bestLoss = loss; bestK = k; }
    }
    return bestK;
  }

  function renderOiAnalysis() {
    const sym = appState.activeSymbol;
    const ch = getChain(sym, appState.activeExpiry);
    const sig = computeDirectionSignal(sym, ch);
    lastOiBiasCat = sig.cat;

    const banner = $("oiDirBanner");
    if (banner) {
      banner.textContent = sig.label;
      banner.className = `oi-dir-banner ${sig.cls}`;
    }
    const actBtn = $("oiActionBtn");
    if (actBtn) {
      actBtn.textContent = sig.cat === "bullish" ? "▲ Open Bullish Presets" : sig.cat === "bearish" ? "▼ Open Bearish Presets" : "◆ Open Neutral Presets";
    }

    $("oiCallChg").textContent = fmtOISigned(sig.totCeChg);
    $("oiCallChg").className = sig.totCeChg >= 0 ? "down" : "up";
    $("oiPutChg").textContent = fmtOISigned(sig.totPeChg);
    $("oiPutChg").className = sig.totPeChg >= 0 ? "up" : "down";
    $("oiPcrTotal").textContent = sig.pcrTotal != null ? sig.pcrTotal.toFixed(2) : "—";
    $("oiPcrChg").textContent = sig.pcrChg != null ? sig.pcrChg.toFixed(2) : "—";
    if (sig.close925 > 0) {
      const sign = sig.diff925 >= 0 ? "+" : "";
      $("oi925Kpi").textContent = `${fmtNum(sig.close925, 1)} (${sign}${sig.diff925.toFixed(0)})`;
      $("oi925Kpi").className = sig.diff925 >= 0 ? "up" : "down";
    } else {
      $("oi925Kpi").textContent = "—";
      $("oi925Kpi").className = "";
    }

    const allRowsRaw = ch?.rows || [];
    const useWin = (oiMode === "chg" && oiWindowMin > 0 && oiWindowData && oiWindowData.symbol === sym && oiWindowData.deltas);
    const allRows = useWin
      ? allRowsRaw.map((r) => {
          const d = oiWindowData.deltas[String(r.strike)];
          return d ? { ...r, ceChgOi: d[0], peChgOi: d[1] } : { ...r, ceChgOi: 0, peChgOi: 0 };
        })
      : allRowsRaw;
    const winMeta = $("oiWinMeta");
    if (winMeta) {
      if (oiWindowMin <= 0) {
        winMeta.textContent = "Showing Full Day OI Change vs previous close";
      } else if (useWin) {
        const sDiff = Number(oiWindowData.toSpot || 0) - Number(oiWindowData.fromSpot || 0);
        const sSign = sDiff >= 0 ? "+" : "";
        const netW = Number(oiWindowData.totPeChg || 0) - Number(oiWindowData.totCeChg || 0);
        const wBias = netW > 0 ? "▲ BULLISH" : netW < 0 ? "▼ BEARISH" : "◆ FLAT";
        winMeta.innerHTML = `${oiWindowData.fromTs} → ${oiWindowData.toTs} (${oiWindowData.elapsedMin}m) | Spot: ${sSign}${sDiff.toFixed(1)} | Call Δ: <strong class="${oiWindowData.totCeChg >= 0 ? "down" : "up"}">${fmtOISigned(oiWindowData.totCeChg)}</strong> | Put Δ: <strong class="${oiWindowData.totPeChg >= 0 ? "up" : "down"}">${fmtOISigned(oiWindowData.totPeChg)}</strong> | <strong>${wBias}</strong>`;
      } else {
        winMeta.textContent = `Collecting live snapshots for ${oiWindowMin}m window… (auto-fills every minute)`;
      }
    }
    if (!allRows.length) {
      $("oiMaxPain").textContent = "—";
      $("oiTopCe").textContent = "—";
      $("oiTopPe").textContent = "—";
      return;
    }
    const rangeN = Number($("oiRangeSel")?.value || 10);
    const atmIdx = allRows.findIndex((r) => Number(r.strike) === Number(ch.atmStrike));
    const center = atmIdx >= 0 ? atmIdx : Math.floor(allRows.length / 2);
    const rows = rangeN >= 999 ? allRows : allRows.slice(Math.max(0, center - rangeN), Math.min(allRows.length, center + rangeN + 1));
    const srRows = rangeN >= 999 ? getActionableOiRows(ch, 10) : rows;
    const sr = computeSmartSRLevels(ch, srRows);
    $("oiTopCe").textContent = sr.activeRes ? `${sr.activeRes.strike} (${fmtOI(sr.activeRes.ceOi)})` : "—";
    $("oiTopCe").title = sr.brokenRes ? `⚠ Broken Res below Spot: ${sr.brokenRes.strike} (${fmtOI(sr.brokenRes.ceOi)} CE)` : "Active Call OI Resistance (≥ Spot)";
    $("oiTopPe").textContent = sr.activeSup
      ? `${sr.activeSup.strike} (${fmtOI(sr.activeSup.peOi)})${sr.brokenSup ? ` ⚠${sr.brokenSup.strike}` : ""}`
      : "—";
    $("oiTopPe").title = sr.brokenSup ? `⚠ Broken Sup above Spot (Trapped PE): ${sr.brokenSup.strike} (${fmtOI(sr.brokenSup.peOi)} PE)` : "Active Put OI Support (≤ Spot)";
    $("oiMaxPain").textContent = `${sr.maxPain || "—"}`;

    const canvas = $("oiChartCanvas");
    if (!canvas) return;
    const rect = canvas.parentElement.getBoundingClientRect();
    if (rect.width < 60 || rect.height < 60) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    const W = rect.width, H = rect.height;
    const isLight = document.documentElement.dataset.theme === "light";
    ctx.clearRect(0, 0, W, H);

    const pad = { l: 58, r: 16, t: 28, b: 54 };
    const pW = W - pad.l - pad.r, pH = H - pad.t - pad.b;

    // Create crisp diagonal-stripe hatch patterns (Sensibull-style Increase caps!)
    const makeHatch = (fg, bg) => {
      const pc = document.createElement("canvas");
      pc.width = 8; pc.height = 8;
      const pctx = pc.getContext("2d");
      pctx.fillStyle = bg; pctx.fillRect(0, 0, 8, 8);
      pctx.strokeStyle = fg; pctx.lineWidth = 2;
      pctx.beginPath(); pctx.moveTo(-2, 8); pctx.lineTo(8, -2); pctx.moveTo(2, 10); pctx.lineTo(10, 2); pctx.stroke();
      return ctx.createPattern(pc, "repeat");
    };
    const peHatch = makeHatch("#22c55e", isLight ? "rgba(34,197,94,0.18)" : "rgba(34,197,94,0.20)");
    const ceHatch = makeHatch("#ef4444", isLight ? "rgba(239,68,68,0.18)" : "rgba(239,68,68,0.20)");

    // Always scale against FULL OI (curOi & baseOi = curOi - chg) so chart is NEVER blank even when Δ=0!
    let maxVal = 1;
    for (const r of rows) {
      const peCur = Math.max(0, Number(r.peOi || 0));
      const ceCur = Math.max(0, Number(r.ceOi || 0));
      const peChg = oiMode === "chg" ? Number(r.peChgOi || 0) : 0;
      const ceChg = oiMode === "chg" ? Number(r.ceChgOi || 0) : 0;
      const peTop = Math.max(peCur, peCur - peChg);
      const ceTop = Math.max(ceCur, ceCur - ceChg);
      if (peTop > maxVal) maxVal = peTop;
      if (ceTop > maxVal) maxVal = ceTop;
    }
    maxVal *= 1.12;
    const yOf = (v) => pad.t + pH - (v / maxVal) * pH;
    const slotW = pW / Math.max(1, rows.length);
    const bw = Math.max(4, Math.min(18, slotW * 0.36));

    // Horizontal grid
    ctx.strokeStyle = isLight ? "#e2e8f0" : "#1e293b";
    ctx.font = "10px ui-monospace, monospace";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let i = 0; i <= 4; i++) {
      const val = (maxVal * i) / 4;
      const y = Math.round(yOf(val)) + 0.5;
      ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(W - pad.r, y); ctx.stroke();
      ctx.fillStyle = isLight ? "#64748b" : "#8b9bb4";
      ctx.fillText(fmtOI(val), pad.l - 6, y);
    }

    // Helper: draw Sensibull stacked bar (solid base + hatched Increase OR hollow Decrease cap!)
    const drawStackedBar = (x, curOi, chg, solidCol, hatchPat, outlineCol) => {
      const cur = Math.max(0, Number(curOi || 0));
      const base = Math.max(0, cur - Number(chg || 0));
      const yBaseLine = pad.t + pH;
      if (oiMode !== "chg" || chg === 0) {
        const h = (cur / maxVal) * pH;
        ctx.fillStyle = solidCol;
        ctx.fillRect(x, yBaseLine - h, bw, h);
      } else if (chg > 0) {
        // Increase: solid base (0 -> base) + diagonal hatched cap (base -> cur), min 5px visible cap
        const hBase = (base / maxVal) * pH;
        const hCap = Math.max(5, ((cur - base) / maxVal) * pH);
        const yCapTop = Math.max(pad.t, yBaseLine - hBase - hCap);
        ctx.fillStyle = solidCol;
        ctx.fillRect(x, yBaseLine - hBase, bw, hBase);
        ctx.fillStyle = hatchPat;
        ctx.fillRect(x, yCapTop, bw, (yBaseLine - hBase) - yCapTop);
        ctx.strokeStyle = outlineCol;
        ctx.lineWidth = 1.2;
        ctx.strokeRect(x + 0.5, yCapTop, Math.max(1, bw - 1), Math.max(2, (yBaseLine - hBase) - yCapTop));
      } else {
        // Decrease: solid remaining (0 -> cur) + hollow empty outline cap (cur -> base), min 5px visible cap
        const hCur = (cur / maxVal) * pH;
        const hDrop = Math.max(5, ((base - cur) / maxVal) * pH);
        const yDropTop = Math.max(pad.t, yBaseLine - hCur - hDrop);
        ctx.fillStyle = solidCol;
        ctx.fillRect(x, yBaseLine - hCur, bw, hCur);
        ctx.strokeStyle = outlineCol;
        ctx.lineWidth = 1.6;
        ctx.strokeRect(x + 0.5, yDropTop, Math.max(1, bw - 1), Math.max(2, (yBaseLine - hCur) - yDropTop));
      }
    };

    // Draw Put (left, green) & Call (right, red) bars
    rows.forEach((r, idx) => {
      const cx = pad.l + idx * slotW + slotW / 2;
      if (idx === oiHoverIdx) {
        ctx.fillStyle = isLight ? "rgba(37,99,235,0.08)" : "rgba(56,189,248,0.09)";
        ctx.fillRect(pad.l + idx * slotW, pad.t, slotW, pH);
      }
      drawStackedBar(cx - bw - 1, r.peOi, r.peChgOi, "#22c55e", peHatch, "#22c55e");
      drawStackedBar(cx + 1, r.ceOi, r.ceChgOi, "#ef4444", ceHatch, "#ef4444");

      // X-axis strike label
      if (rows.length <= 24 || idx % 2 === 0) {
        ctx.save();
        ctx.translate(cx, pad.t + pH + 6);
        ctx.rotate(-0.45);
        ctx.fillStyle = Number(r.strike) === Number(ch.atmStrike) ? "#38bdf8" : (isLight ? "#475569" : "#94a3b8");
        ctx.font = Number(r.strike) === Number(ch.atmStrike) ? "bold 10px ui-monospace, monospace" : "9.5px ui-monospace, monospace";
        ctx.textAlign = "right";
        ctx.fillText(String(r.strike), 0, 0);
        ctx.restore();
      }
    });

    // Spot vertical line
    if (ch.spot >= rows[0].strike && ch.spot <= rows[rows.length - 1].strike) {
      let spIdx = 0;
      for (let i = 0; i < rows.length - 1; i++) {
        if (ch.spot >= rows[i].strike && ch.spot <= rows[i + 1].strike) {
          spIdx = i + (ch.spot - rows[i].strike) / Math.max(1e-6, rows[i + 1].strike - rows[i].strike);
          break;
        }
      }
      const spX = pad.l + (spIdx + 0.5) * slotW;
      ctx.save();
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = "#f59e0b";
      ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.moveTo(spX, pad.t); ctx.lineTo(spX, pad.t + pH); ctx.stroke();
      ctx.fillStyle = "#f59e0b";
      ctx.font = "bold 10px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.fillText(`${sym} ${ch.spot.toFixed(1)}`, spX, pad.t - 8);
      ctx.restore();
    }

    // Tooltip
    const tt = $("oiTooltip");
    if (tt) {
      if (oiHoverIdx >= 0 && oiHoverIdx < rows.length) {
        const r = rows[oiHoverIdx];
        const netChg = (r.peChgOi || 0) - (r.ceChgOi || 0);
        const sBias = netChg > 0 ? `<span class="up">Support (Bullish)</span>` : netChg < 0 ? `<span class="down">Resistance (Bearish)</span>` : "Neutral";
        const fromLbl = useWin && oiWindowData.fromTs ? `at ${oiWindowData.fromTs}` : "Prev";
        const peBase = Math.max(0, (r.peOi || 0) - (r.peChgOi || 0));
        const ceBase = Math.max(0, (r.ceOi || 0) - (r.ceChgOi || 0));
        tt.innerHTML = `
          <div style="font-weight:800;margin-bottom:5px;">Strike ${r.strike}</div>
          <div class="oi-tt-row"><span style="color:var(--muted);">Put OI ${fromLbl}:</span><span>${fmtOI(peBase)}</span></div>
          <div class="oi-tt-row"><span style="color:var(--muted);">Put OI chg:</span><strong class="${(r.peChgOi || 0) >= 0 ? "up" : "down"}">${fmtOISigned(r.peChgOi)}</strong></div>
          <div class="oi-tt-row" style="margin-bottom:5px;"><span style="color:var(--muted);">Put OI now:</span><strong>${fmtOI(r.peOi)}</strong></div>
          <div class="oi-tt-row"><span style="color:var(--muted);">Call OI ${fromLbl}:</span><span>${fmtOI(ceBase)}</span></div>
          <div class="oi-tt-row"><span style="color:var(--muted);">Call OI chg:</span><strong class="${(r.ceChgOi || 0) >= 0 ? "down" : "up"}">${fmtOISigned(r.ceChgOi)}</strong></div>
          <div class="oi-tt-row"><span style="color:var(--muted);">Call OI now:</span><strong>${fmtOI(r.ceOi)}</strong></div>
          <div class="oi-tt-row" style="border-top:1px solid var(--border);margin-top:5px;padding-top:4px;"><span>Bias:</span><strong>${sBias}</strong></div>
        `;
        const cx = pad.l + oiHoverIdx * slotW + slotW / 2;
        tt.style.left = `${Math.min(W - 210, Math.max(8, cx > W / 2 ? cx - 210 : cx + 14))}px`;
        tt.style.top = "14px";
        tt.hidden = false;
      } else {
        tt.hidden = true;
      }
    }
    canvas._oiRowsLen = rows.length;
  }

  // ---------- Pro Add-ons: Charges, Auto SL/TGT, VIX, Straddle, 9:25 State, Journal ----------
  let lastSignalStates = {};
  let lastVix = { value: null, chgPct: 0 };
  let lastSigFetchTs = 0;

  function estimateChargesBreakdown(orders) {
    let brok = 0, tax = 0, exch = 0, sebi = 0, stamp = 0, gst = 0;
    for (const o of (orders || [])) {
      const sym = String(o.symbol || "").toUpperCase();
      const isMcx = sym === "CRUDEOIL" || sym === "CRUDEOILM";
      const turnover = Math.abs(Number(o.qty || 0)) * Number(o.price || 0);
      const b = 20;
      const t = o.side === "SELL" ? turnover * (isMcx ? 0.0005 : 0.001) : 0;   // CTT 0.05% (MCX) vs STT 0.1% (NSE/BSE)
      const e = turnover * (isMcx ? 0.000418 : 0.0003503);                   // Exch txn charge
      const sb = turnover * 0.000001;
      const st = o.side === "BUY" ? turnover * 0.00003 : 0;
      const g = (b + e + sb) * 0.18;
      brok += b; tax += t; exch += e; sebi += sb; stamp += st; gst += g;
    }
    return { brok, tax, exch, sebi, stamp, gst, total: brok + tax + exch + sebi + stamp + gst };
  }

  function estimateCharges(orders) {
    return estimateChargesBreakdown(orders).total;
  }

  let autoExitLock = false;
  function checkStrategyAutoSlTgt(strat, totalPnl) {
    if (autoExitLock || !strat || !strat.riskRules || !strat.riskRules.enabled) return;
    const open = (strat.legs || []).filter((l) => l.openQty !== 0);
    if (!open.length) return;
    const r = strat.riskRules;
    if (r.trail > 0 && totalPnl > (r.peak || 0)) {
      const prevPeak = r.peak || 0;
      r.peak = totalPnl;
      const steps = Math.floor(r.peak / r.trail) - Math.floor(prevPeak / r.trail);
      if (steps > 0 && r.sl > 0) r.sl = Math.max(0, r.sl - steps * r.trail);
    }
    let hitReason = "";
    if (r.sl > 0 && totalPnl <= -r.sl) hitReason = `Auto Stop-Loss HIT (${fmtSigned(totalPnl, 0)} ≤ -₹${r.sl})`;
    else if (r.tgt > 0 && totalPnl >= r.tgt) hitReason = `Auto Target HIT (${fmtSigned(totalPnl, 0)} ≥ +₹${r.tgt})`;
    if (!hitReason) return;
    autoExitLock = true;
    r.enabled = false;
    open.forEach((l) => exitLeg(l.id));
    saveState();
    showToast(`🛡 ${hitReason}`);
    fetch("/api/telegram/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        force: true,
        priority: "critical",
        dedupeKey: `strat_sl:${strat.id}:${hitReason.slice(0, 18)}`,
        cooldownSec: 30,
        text: `🚨 <b>${hitReason}</b>\nStrategy: <b>${strat.name}</b>\nClosed ${open.length} open leg(s) at live LTP • ${nowStr()} IST`,
      }),
    }).catch(() => {});
    setTimeout(() => { autoExitLock = false; }, 2000);
  }

  // ---------- Option Premium (LTP) SL Calculator & Per-Leg Guard ----------
  let premSlMode = "active";
  let premSlLastRows = [];
  let premSlActiveAnchor = "auto";
  const premSlTickMap = new Map();

  function getPremSlBias(legs) {
    const netDelta = legs.reduce((s, l) => {
      const S = l.spot > 0 ? l.spot : l.strike;
      const sigma = Math.max(0.03, (l.iv > 0 ? l.iv : 14) / 100);
      const T = yearsToExpiry(l.expiry, 0);
      return s + bsGreeks(S, l.strike, T, sigma, l.type).delta * l.openQty;
    }, 0);
    if (netDelta > 0.05) return "bull";
    if (netDelta < -0.05) return "bear";
    return "neutral";
  }

  function apply925AnchorToModal(legs, forceAnchor = null) {
    const refRow = $("pslRefRow");
    const refMeta = $("pslRefMeta");
    const spotInp = $("pslSpotInput");
    if (!spotInp) return;

    const sym = legs[0]?.symbol || appState.activeSymbol;
    const spotNow = legs[0]?.spot || 0;
    const ref = ref925Cache.get(sym);
    const close925 = Number(ref?.close925 || 0);

    if (close925 > 0) {
      const buf = close925 * 0.0012;
      const slLow = Math.round(close925 - buf);
      const slExact = Math.round(close925);
      const slHigh = Math.round(close925 + buf);
      const bias = getPremSlBias(legs);
      const anchor = forceAnchor || (bias === "bull" ? "low" : bias === "bear" ? "high" : "exact");
      premSlActiveAnchor = anchor;

      if (refRow) {
        refRow.hidden = false;
        $("pslRefLowBtn").textContent = `9:25 −0.12% (${slLow})`;
        $("pslRefExactBtn").textContent = `9:25 (${slExact})`;
        $("pslRefHighBtn").textContent = `9:25 +0.12% (${slHigh})`;
        refRow.querySelectorAll(".psl-ref-btn").forEach((b) => b.classList.toggle("active", b.dataset.anchor === anchor));
      }
      if (refMeta) {
        const biasLbl = bias === "bull" ? "Bullish → downside SL" : bias === "bear" ? "Bearish → upside SL" : "Neutral";
        refMeta.textContent = `Auto 09:25 Strategy Level: ₹${slExact} (±0.12%: ${slLow}/${slHigh}) • ${biasLbl}`;
      }
      if (forceAnchor || !spotInp.dataset.userTouched) {
        spotInp.value = anchor === "low" ? slLow : anchor === "high" ? slHigh : slExact;
      }
    } else {
      if (refRow) refRow.hidden = true;
      if (refMeta) refMeta.textContent = "09:25 candle close not loaded yet (using ±3 strike steps fallback).";
      if (spotNow > 0 && !spotInp.dataset.userTouched) {
        const step = STRIKE_STEPS[sym] || 50;
        const bias = getPremSlBias(legs);
        spotInp.value = Math.round(bias === "bull" ? spotNow - step * 3 : spotNow + step * 3);
      }
    }
  }

  function roundTick(v) {
    return Math.max(0.05, Math.round(Number(v || 0) * 20) / 20);
  }

  function getPremSlSourceLegs(mode) {
    if (mode === "builder") {
      const mult = Number($("sbMultSel")?.value || 1);
      return sbLegs.filter((l) => l.checked).map((l) => {
        const lotSize = l.lotSize || LOT_SIZES[l.symbol] || 50;
        const qty = Math.round(l.lots * mult * lotSize);
        const signedQty = (l.side === "BUY" ? 1 : -1) * qty;
        const q = getLegQuote({ symbol: l.symbol, expiry: l.expiry, strike: l.strike, type: l.type, iv: l.iv, avg: l.price });
        return {
          id: l.id, isBuilder: true, symbol: l.symbol, expiry: l.expiry, strike: Number(l.strike), type: l.type,
          side: l.side, openQty: signedQty, absQty: Math.abs(signedQty), avg: Number(l.price || q.ltp || 0),
          ltp: Number(q.ltp || l.price || 0), iv: Number(q.iv || l.iv || 14), spot: Number(q.spot || 0),
          premSl: null,
        };
      });
    }
    const strat = getActiveStrat();
    return (strat?.legs || []).filter((l) => l.openQty !== 0).map((l) => {
      const q = getLegQuote(l);
      return {
        id: l.id, isBuilder: false, symbol: l.symbol, expiry: l.expiry, strike: Number(l.strike), type: l.type,
        side: l.openQty < 0 ? "SELL" : "BUY", openQty: l.openQty, absQty: Math.abs(l.openQty), avg: Number(l.avg || q.ltp || 0),
        ltp: Number(q.ltp || l.avg || 0), iv: Number(q.iv || l.iv || 14), spot: Number(q.spot || 0),
        premSl: l.premSl || null,
      };
    });
  }

  function classifyStrategyShape(legs) {
    if (!legs.length) return "Empty";
    const shorts = legs.filter((l) => l.side === "SELL");
    const longs = legs.filter((l) => l.side === "BUY");
    if (legs.length === 1) return shorts.length ? "Single Option Sell" : "Single Option Buy";
    if (shorts.length && longs.length) {
      const netCred = legs.reduce((s, l) => s + (l.side === "SELL" ? l.avg : -l.avg) * l.absQty, 0);
      return netCred >= 0 ? "Credit Spread / Defined-Risk Short" : "Debit Spread";
    }
    return shorts.length ? "Multi-Leg Short" : "Multi-Leg Long";
  }

  function computePremSlRows(legs) {
    const basis = $("pslMode")?.value || "spot";
    const invSpotInput = Number($("pslSpotInput")?.value || 0);
    const pctVal = Math.max(1, Number($("pslPctInput")?.value || 35));
    const riskBudget = Math.max(100, Number($("pslRiskInput")?.value || 2000));
    const ivShock = Number($("pslIvShock")?.value || 0);
    const hoursPassed = Math.max(0, Number($("pslHours")?.value || 0));
    const bufPct = Math.max(0.5, Number($("pslBufPct")?.value || 3));

    const totalAbsQty = legs.reduce((s, l) => s + l.absQty, 0) || 1;

    return legs.map((l) => {
      const S = l.spot > 0 ? l.spot : l.strike;
      const sigma = Math.max(0.03, (l.iv > 0 ? l.iv : 14) / 100);
      const T = yearsToExpiry(l.expiry, 0);
      const Tnew = Math.max(1 / (365 * 24 * 60), T - hoursPassed / (365 * 24));
      const g = bsGreeks(S, l.strike, T, sigma, l.type);
      const sigmaNew = Math.max(0.03, sigma + ivShock / 100);

      let estSl = l.ltp;
      if (basis === "spot" && invSpotInput > 0) {
        const curTheo = bsPrice(S, l.strike, T, sigma, l.type);
        const invTheo = bsPrice(invSpotInput, l.strike, Tnew, sigmaNew, l.type);
        estSl = Math.max(0.05, l.ltp + (invTheo - curTheo));
      } else if (basis === "pct") {
        estSl = l.side === "SELL"
          ? l.avg * (1 + pctVal / 100)
          : Math.max(0.05, l.avg * Math.max(0.02, 1 - pctVal / 100));
      } else if (basis === "risk") {
        const legBudget = riskBudget * (l.absQty / totalAbsQty);
        const deltaP = legBudget / Math.max(1, l.absQty);
        estSl = l.side === "SELL" ? l.avg + deltaP : Math.max(0.05, l.avg - deltaP);
      } else {
        estSl = l.side === "SELL" ? l.avg * 1.35 : Math.max(0.05, l.avg * 0.65);
      }

      const trig = roundTick(estSl);
      const rawBuf = Math.max(trig < 100 ? 3.0 : 1.0, trig * (bufPct / 100));
      const exitSide = l.side === "SELL" ? "BUY" : "SELL";
      const limit = exitSide === "BUY" ? roundTick(trig + rawBuf) : roundTick(Math.max(0.05, trig - rawBuf));
      const estLoss = (trig - l.avg) * l.absQty * (l.side === "BUY" ? 1 : -1);
      const armedTrig = l.premSl && l.premSl.triggerLtp > 0 ? roundTick(l.premSl.triggerLtp) : trig;

      return { ...l, g, exitSide, triggerLtp: trig, limitPrice: limit, estLoss, armedTrig, bufAbs: rawBuf };
    });
  }

  function renderPremSlModal() {
    const legs = getPremSlSourceLegs(premSlMode);
    const body = $("pslTableBody");
    const banner = $("pslBanner");
    const basis = $("pslMode")?.value || "spot";
    $("pslSpotWrap").hidden = basis !== "spot";
    $("pslPctWrap").hidden = basis !== "pct";
    $("pslRiskWrap").hidden = basis !== "risk";

    if (!legs.length) {
      $("pslSubTitle").textContent = premSlMode === "builder" ? "No checked legs in Strategy Builder" : "No open positions in active strategy";
      banner.className = "psl-banner ok";
      banner.innerHTML = "Add at least one leg to calculate premium stop-loss levels and Zerodha/Sensibull SL Limit orders.";
      body.innerHTML = `<tr><td colspan="7" class="empty-cell">No legs to calculate.</td></tr>`;
      premSlLastRows = [];
      return;
    }

    const sym = legs[0].symbol;
    const spotNow = legs[0].spot || 0;
    const shape = classifyStrategyShape(legs);
    $("pslSubTitle").textContent = `${premSlMode === "builder" ? "Builder Preview" : "Active Strategy"} • ${sym} Spot ₹${fmtNum(spotNow, 1)} • ${shape} (${legs.length} leg${legs.length > 1 ? "s" : ""})`;

    const rows = computePremSlRows(legs);
    premSlLastRows = rows;
    const netLoss = rows.reduce((s, r) => s + r.estLoss, 0);
    const shorts = rows.filter((r) => r.side === "SELL");
    const longs = rows.filter((r) => r.side === "BUY");
    const isHedgedSpread = shorts.length > 0 && longs.length > 0;

    if (isHedgedSpread) {
      const netCred = rows.reduce((s, r) => s + (r.side === "SELL" ? r.avg : -r.avg) * r.absQty, 0);
      banner.className = "psl-banner";
      banner.innerHTML = `<strong>⚠ Spread Margin Safeguard:</strong> Net ${netCred >= 0 ? "Credit" : "Debit"} <strong>₹${fmtNum(Math.abs(netCred), 0)}</strong> • Combined Est. P&amp;L at SL: <strong class="${netLoss < 0 ? "down" : "up"}">${fmtSigned(netLoss, 0)}</strong>. Only <strong>SHORT leg(s)</strong> will be armed — when triggered, Linked Exit closes <strong>SHORT → LONG</strong> automatically.`;
    } else {
      banner.className = "psl-banner ok";
      banner.innerHTML = `<strong>${shape}:</strong> Total Est. P&amp;L at SL: <strong class="${netLoss < 0 ? "down" : "up"}">${fmtSigned(netLoss, 0)}</strong> • Spot Invalidation moves both Δ and Γ with IV shock applied.`;
    }

    body.innerHTML = rows.map((r) => {
      const inst = r.type === "FUT" ? `${fmtShortExp(r.expiry)} FUT` : `${fmtShortExp(r.expiry)} ${r.strike} ${r.type}`;
      const sideCls = r.side === "SELL" ? "s" : "b";
      const ordCls = r.exitSide === "SELL" ? "sell" : "";
      const lossCls = r.estLoss < -0.5 ? "down" : r.estLoss > 0.5 ? "up" : "";
      const isHedgeOnly = isHedgedSpread && r.side === "BUY" && Boolean($("pslLinkedExit")?.checked);
      return `<tr>
        <td><span class="dp-bs ${sideCls}">${r.side === "SELL" ? "S" : "B"}</span><strong>${inst}</strong><div style="font-size:10px;color:var(--muted);">${r.absQty} qty${isHedgeOnly ? " • Hedge (linked)" : ""}</div></td>
        <td class="num">₹${fmtNum(r.avg, 2)}<div style="font-size:10px;color:var(--muted);">LTP ₹${fmtNum(r.ltp, 2)}</div></td>
        <td class="num" style="font-family:ui-monospace,monospace;font-size:10.5px;">${r.g.delta.toFixed(2)} / ${r.g.gamma.toFixed(4)} / ${r.g.vega.toFixed(1)}</td>
        <td class="num"><strong>₹${fmtNum(r.triggerLtp, 2)}</strong></td>
        <td><span class="psl-order-pill ${ordCls}">${isHedgeOnly ? "Auto-exit w/ Short" : `${r.exitSide} SL • Trig ₹${fmtNum(r.triggerLtp, 2)} • Lim ₹${fmtNum(r.limitPrice, 2)}`}</span></td>
        <td class="num ${lossCls}"><strong>${fmtSigned(r.estLoss, 0)}</strong></td>
        <td class="num">${isHedgeOnly ? `<span style="font-size:10.5px;color:var(--muted);">Linked</span>` : `<input type="number" class="dp-input psl-trig-input" data-id="${r.id}" step="0.05" min="0.05" value="${r.armedTrig.toFixed(2)}" />`}</td>
      </tr>`;
    }).join("");
  }

  function openPremSlModal(mode = "active") {
    premSlMode = mode;
    const legs = getPremSlSourceLegs(mode);
    const sym = legs[0]?.symbol || appState.activeSymbol;
    const spotInp = $("pslSpotInput");
    if (spotInp) delete spotInp.dataset.userTouched;

    apply925AnchorToModal(legs, null);
    if (!ref925Cache.has(sym) && sym) {
      fetchRef925(sym).then(() => {
        if (!$("premSlModal")?.hidden && !spotInp?.dataset.userTouched) {
          apply925AnchorToModal(getPremSlSourceLegs(premSlMode), null);
          renderPremSlModal();
        }
      });
    }

    const armBtn = $("pslArmBtn");
    const disarmBtn = $("pslDisarmBtn");
    if (armBtn) armBtn.style.display = mode === "active" ? "" : "none";
    if (disarmBtn) disarmBtn.style.display = mode === "active" ? "" : "none";
    renderPremSlModal();
    $("premSlModal").hidden = false;
  }

  function checkLegPremiumSL(strat) {
    if (autoExitLock || !strat) return;
    const open = (strat.legs || []).filter((l) => l.openQty !== 0);
    if (!open.length) return;
    const nowMs = Date.now();

    let triggeredLeg = null;
    let triggerLtpNow = 0;
    for (const l of open) {
      const rule = l.premSl;
      if (!rule || !rule.enabled || !(rule.triggerLtp > 0)) {
        premSlTickMap.delete(l.id);
        continue;
      }
      // Grace period immediately after arming so clicking Arm never burns a tick
      if (rule.armedAt && nowMs - rule.armedAt < 4000) continue;

      const q = getLegQuote(l);
      const ltp = Number(q.ltp || 0);
      if (ltp <= 0) continue;
      // Use explicit breachDir ("gte" = upper trigger, "lte" = lower trigger) captured at arm time!
      // Fallback for older saved rules without breachDir: short => gte, long => lte.
      const dir = rule.breachDir || (l.openQty < 0 ? "gte" : "lte");
      const breached = dir === "gte" ? ltp >= rule.triggerLtp : ltp <= rule.triggerLtp;

      // Two-stage early warning: SL NEAR (within nearPct%, default 5%) with +3% hysteresis reset
      if (!breached && isInMarketHours(l.symbol)) {
        const nearPct = Math.max(1, Math.min(25, Number(rule.nearPct || 5)));
        const resetPct = nearPct + 3;
        const nearLvl = dir === "gte" ? rule.triggerLtp * (1 - nearPct / 100) : rule.triggerLtp * (1 + nearPct / 100);
        const resetLvl = dir === "gte" ? rule.triggerLtp * (1 - resetPct / 100) : rule.triggerLtp * (1 + resetPct / 100);
        const inNear = dir === "gte" ? ltp >= nearLvl : ltp <= nearLvl;
        const farEnough = dir === "gte" ? ltp <= resetLvl : ltp >= resetLvl;

        if (farEnough) {
          premSlNearSentMap.delete(l.id);
        } else if (inNear && !premSlNearSentMap.get(l.id)) {
          premSlNearSentMap.set(l.id, true);
          const distPct = Math.abs((rule.triggerLtp - ltp) / rule.triggerLtp) * 100;
          const legPnlVal = (ltp - l.avg) * l.openQty;
          const instNear = `${fmtShortExp(l.expiry)} ${l.strike} ${l.type}`;
          const nearKey = `sl_near:${l.symbol}:${l.expiry}:${l.strike}:${l.type}:${rule.triggerLtp.toFixed(2)}`;
          showToast(`⚠ SL NEAR: ${instNear} LTP ₹${fmtNum(ltp, 2)} (${distPct.toFixed(1)}% from SL ₹${fmtNum(rule.triggerLtp, 2)})`);
          fetch("/api/telegram/send", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              force: true,
              priority: "warning",
              dedupeKey: nearKey,
              cooldownSec: 300,
              text: `⚠ <b>SL NEAR (${distPct.toFixed(1)}% away)</b>\nContract: <b>${l.symbol} ${instNear}</b>\nLTP: <b>₹${fmtNum(ltp, 2)}</b> • Armed SL: <b>₹${fmtNum(rule.triggerLtp, 2)}</b>\nSpot: ₹${fmtNum(q.spot || 0, 1)} • P&L: <b>${fmtSigned(legPnlVal, 0)}</b>\nStrategy: ${strat.name} • ${nowStr()} IST`,
            }),
          }).catch(() => {});
        }
      }

      if (breached) {
        const hits = (premSlTickMap.get(l.id) || 0) + 1;
        premSlTickMap.set(l.id, hits);
        if (hits >= Math.max(1, Number(rule.confirmTicks || 1))) {
          triggeredLeg = l;
          triggerLtpNow = ltp;
          premSlNearSentMap.delete(l.id);
          break;
        }
      } else {
        premSlTickMap.set(l.id, 0);
      }
    }
    if (!triggeredLeg) return;

    autoExitLock = true;
    const rule = triggeredLeg.premSl;
    const linkAll = Boolean(rule.linkedExitAll) && open.length > 1;
    // Always close SHORT legs first, then LONG hedges (prevents margin spikes)
    const toExit = linkAll
      ? [...open].sort((a, b) => (a.openQty < 0 ? -1 : 1) - (b.openQty < 0 ? -1 : 1))
      : [triggeredLeg];

    toExit.forEach((l) => {
      if (l.premSl) l.premSl.enabled = false;
      premSlTickMap.delete(l.id);
      exitLeg(l.id);
    });
    saveState();

    const inst = `${fmtShortExp(triggeredLeg.expiry)} ${triggeredLeg.strike} ${triggeredLeg.type}`;
    const msg = `Premium SL HIT: ${inst} (LTP ₹${fmtNum(triggerLtpNow, 2)} vs Trig ₹${fmtNum(rule.triggerLtp, 2)}) • Closed ${toExit.length} leg(s)${linkAll ? " (Short→Long)" : ""}`;
    showToast(`🎯 ${msg}`);
    const hitKey = `sl_hit:${triggeredLeg.symbol}:${triggeredLeg.expiry}:${triggeredLeg.strike}:${triggeredLeg.type}:${rule.triggerLtp.toFixed(2)}`;
    fetch("/api/telegram/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        force: true,
        priority: "critical",
        dedupeKey: hitKey,
        cooldownSec: 30,
        text: `🚨 <b>${msg}</b>\nStrategy: <b>${strat.name}</b>\nCheck Zerodha/Sensibull SL Limit execution • ${nowStr()} IST`,
      }),
    }).catch(() => {});
    setTimeout(() => { autoExitLock = false; }, 2000);
  }

  function bindPremSlEvents() {
    $("premSlBtn")?.addEventListener("click", () => openPremSlModal("active"));
    $("sbPremSlBtn")?.addEventListener("click", () => openPremSlModal("builder"));
    $("closePremSlModal")?.addEventListener("click", () => { $("premSlModal").hidden = true; });
    const slOnlyEl = $("tgSlOnlyChk");
    if (slOnlyEl) {
      slOnlyEl.checked = tgSlOnly;
      slOnlyEl.addEventListener("change", () => {
        tgSlOnly = slOnlyEl.checked;
        try { localStorage.setItem(TG_SL_ONLY_LS, tgSlOnly ? "1" : "0"); } catch {}
        showToast(tgSlOnly ? "Quiet Mode ON: SL / TGT Telegram alerts only" : "Quiet Mode OFF: All sniper alerts active");
      });
    }
    $("pslSpotInput")?.addEventListener("input", (e) => {
      e.target.dataset.userTouched = "1";
      $("pslRefRow")?.querySelectorAll(".psl-ref-btn").forEach((b) => b.classList.remove("active"));
      renderPremSlModal();
    });
    document.querySelectorAll("#pslRefRow .psl-ref-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const spotInp = $("pslSpotInput");
        if (spotInp) delete spotInp.dataset.userTouched;
        apply925AnchorToModal(getPremSlSourceLegs(premSlMode), btn.dataset.anchor);
        renderPremSlModal();
      });
    });
    ["pslMode", "pslPctInput", "pslRiskInput", "pslIvShock", "pslHours", "pslBufPct", "pslConfirmTicks", "pslLinkedExit"].forEach((id) => {
      $(id)?.addEventListener("input", renderPremSlModal);
      $(id)?.addEventListener("change", renderPremSlModal);
    });
    $("pslExpiryMode")?.addEventListener("change", (e) => {
      if (e.target.checked) {
        $("pslBufPct").value = "6";
        $("pslConfirmTicks").value = "2";
      } else {
        $("pslBufPct").value = "3";
        $("pslConfirmTicks").value = "1";
      }
      renderPremSlModal();
    });
    $("pslArmBtn")?.addEventListener("click", () => {
      const strat = getActiveStrat();
      if (!strat) return;
      const confirmTicks = Math.max(1, Number($("pslConfirmTicks")?.value || 1));
      const nearPct = Math.max(1, Math.min(25, Number($("pslNearPct")?.value || 5)));
      const linkedExitAll = Boolean($("pslLinkedExit")?.checked);
      const expiryMode = Boolean($("pslExpiryMode")?.checked);
      const open = (strat.legs || []).filter((l) => l.openQty !== 0);
      const isHedgedSpread = open.some((l) => l.openQty < 0) && open.some((l) => l.openQty > 0);

      // Clear previous arm states on legs not being explicitly armed (e.g. linked hedge)
      open.forEach((l) => {
        if (isHedgedSpread && linkedExitAll && l.openQty > 0 && l.premSl) {
          l.premSl.enabled = false;
          premSlTickMap.delete(l.id);
        }
      });

      const armedAt = Date.now();
      let count = 0;
      const skipped = [];
      document.querySelectorAll("#pslTableBody .psl-trig-input").forEach((inp) => {
        const leg = strat.legs.find((l) => l.id === inp.dataset.id && l.openQty !== 0);
        const trig = roundTick(Number(inp.value || 0));
        if (!leg || !(trig > 0)) return;

        const curLtp = Number(getLegQuote(leg).ltp || 0);
        if (curLtp > 0 && Math.abs(trig - curLtp) < 0.05) {
          skipped.push(`${leg.strike} ${leg.type}`);
          return;
        }
        // Explicitly capture breach direction relative to CURRENT live LTP at arm time!
        // Prevents a hedge leg whose SL is above LTP from ever firing immediately with `<=`.
        const breachDir = curLtp > 0
          ? (trig > curLtp ? "gte" : "lte")
          : (leg.openQty < 0 ? "gte" : "lte");

        leg.premSl = {
          enabled: true,
          triggerLtp: trig,
          breachDir,
          armedAt,
          confirmTicks,
          nearPct,
          linkedExitAll,
          expiryMode,
        };
        premSlTickMap.delete(leg.id);
        premSlNearSentMap.delete(leg.id);
        count++;
      });
      saveState();
      renderAll();
      $("premSlModal").hidden = true;
      if (count > 0) {
        showToast(`🎯 Armed Premium SL on ${count} leg(s) (${confirmTicks} ticks${isHedgedSpread && linkedExitAll ? ", Short→Long linked" : ""})${skipped.length ? ` • Skipped ${skipped.join(", ")} (== LTP)` : ""}`);
      } else {
        showToast("⚠ No legs armed — check trigger price vs live LTP.");
      }
    });
    $("pslDisarmBtn")?.addEventListener("click", () => {
      const strat = getActiveStrat();
      if (!strat) return;
      (strat.legs || []).forEach((l) => { if (l.premSl) l.premSl.enabled = false; premSlTickMap.delete(l.id); });
      saveState();
      renderAll();
      $("premSlModal").hidden = true;
      showToast("Disarmed all per-leg Premium SLs");
    });
    $("pslCopyBtn")?.addEventListener("click", () => {
      if (!premSlLastRows.length) return;
      const lines = premSlLastRows.map((r) =>
        `${r.side} ${r.symbol} ${fmtShortExp(r.expiry)} ${r.strike} ${r.type} (${r.absQty} qty) | Entry ₹${fmtNum(r.avg, 2)} | Broker Order: ${r.exitSide} SL Trigger ₹${fmtNum(r.triggerLtp, 2)} Limit ₹${fmtNum(r.limitPrice, 2)} | Est P&L ${fmtSigned(r.estLoss, 0)}`
      );
      if (premSlLastRows.length > 1) lines.push("Exit Order: Close SHORT leg(s) FIRST, then LONG hedge(s) to avoid margin spike.");
      navigator.clipboard?.writeText(lines.join("\n")).then(
        () => showToast("📋 Zerodha/Sensibull SL order plan copied!"),
        () => showToast("Could not access clipboard")
      );
    });
  }

  async function fetchSignal925AndVix() {
    const now = Date.now();
    if (now - lastSigFetchTs < 12000) return;
    lastSigFetchTs = now;
    try {
      const r = await fetch(`/api/draft/signal925?symbol=${encodeURIComponent(appState.activeSymbol)}`);
      if (!r.ok) return;
      const d = await r.json();
      if (d.allStates) lastSignalStates = d.allStates;
      if (d.vix && d.vix.value) lastVix = d.vix;
      updateExtraBadges();
    } catch {}
  }

  function getIstDateInfo() {
    const now = new Date();
    const istDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric", month: "2-digit", day: "2-digit",
    }).format(now);
    const istTime = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).format(now);
    return { istDate, istTime };
  }

  function tradingDaysToExpiry(expIso, todayIst) {
    if (!expIso || !todayIst) return 1;
    if (expIso <= todayIst) return 0;
    const [y1, m1, d1] = todayIst.split("-").map(Number);
    const [y2, m2, d2] = expIso.split("-").map(Number);
    const cur = new Date(Date.UTC(y1, m1 - 1, d1));
    const end = new Date(Date.UTC(y2, m2 - 1, d2));
    let count = 0;
    while (cur < end) {
      cur.setUTCDate(cur.getUTCDate() + 1);
      const dow = cur.getUTCDay();
      if (dow !== 0 && dow !== 6) count++;
    }
    return count;
  }

  function trackStraddleBaseline(sym, exp, strike, sum, todayIst, istTime) {
    const key = `dp_strad_base_${todayIst}_${sym}_${exp}`;
    try {
      const raw = localStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Number(parsed.basePrice) > 0) return parsed;
      }
      const entry = { strike: Number(strike), basePrice: Number(sum), timeStr: istTime };
      localStorage.setItem(key, JSON.stringify(entry));
      return entry;
    } catch {
      return { strike: Number(strike), basePrice: Number(sum), timeStr: istTime };
    }
  }

  function updateExtraBadges() {
    const sb = $("state925Badge");
    if (sb) {
      const st = lastSignalStates[appState.activeSymbol]?.state || "CHOP";
      const map = {
        CHOP: ["Strategy Level: CHOP", "", "Waiting for a decisive move (±0.20%+) away from Strategy Level.\n• No setup yet — avoid chop!\n• Updates live during market hours (09:30–15:30 IST)."],
        BULL_BREAK: ["Strategy Level: ▲ ARMED", "bull", "Price broke ≥ +0.20% ABOVE Strategy Level.\n• Bullish Retest is ARMED.\n• Next: Watch alert if price pulls back into ±0.12%."],
        BEAR_BREAK: ["Strategy Level: ▼ ARMED", "bear", "Price broke ≤ −0.20% BELOW Strategy Level.\n• Bearish Retest is ARMED.\n• Next: Watch alert if price pulls back into ±0.12%."],
        BULL_WATCH: ["Strategy Level: ⏳ WATCH", "retest", "Price touched ±0.12% of Strategy Level after a BULL break.\n• Do NOT enter on touch!\n• Wait for hold above Strategy Level (+0.13%) OR abort if it closes below (−0.12%)."],
        BEAR_WATCH: ["Strategy Level: ⏳ WATCH", "retest", "Price touched ±0.12% of Strategy Level after a BEAR break.\n• Do NOT enter on touch!\n• Wait for hold below Strategy Level (−0.13%) OR abort if it closes above (+0.12%)."],
        BULL_RETEST: ["Strategy Level: ✅ BULL CONFIRMED", "bull", "Bullish Retest CONFIRMED — price held & bounced above Strategy Level (+0.13%+)!\n• Tight Escape SL: −0.12% below Strategy Level.\n• Confirm Put OI writing + check Psych Wall overhead."],
        BEAR_RETEST: ["Strategy Level: ✅ BEAR CONFIRMED", "bear", "Bearish Retest CONFIRMED — price rejected & held below Strategy Level (−0.13%+)!\n• Tight Escape SL: +0.12% above Strategy Level.\n• Confirm Call OI writing + check Psych Wall below."],
        BULL_FAILED: ["Strategy Level: 🚨 BULL FAILED", "bear", "Bullish Retest FAILED — price sliced −0.12%+ BELOW Strategy Level!\n• EXIT bullish trade immediately.\n• Optional flip bearish if Call OI writing confirms."],
        BEAR_FAILED: ["Strategy Level: 🚨 BEAR FAILED", "bull", "Bearish Retest FAILED — price sliced +0.12%+ ABOVE Strategy Level!\n• EXIT bearish trade immediately.\n• Optional flip bullish if Put OI writing confirms."],
      };
      const [txt, cls, tip] = map[st] || ["Strategy Level: —", "", "Strategy Level Retest State Machine"];
      sb.textContent = txt;
      sb.className = `dp-mini-pill ${cls}`;
      sb.title = tip;
    }
    const vb = $("vixBadge");
    if (vb && lastVix?.value) {
      const v = lastVix.value;
      const sgn = lastVix.chgPct >= 0 ? "+" : "";
      const vix1dPct = v / Math.sqrt(252);
      const regime = v < 12 ? "Very Low / Calm Vol (strong theta decay, breakout watch)"
        : v < 16 ? "Normal / Calm Vol (ideal for option sellers)"
        : v < 20 ? "Elevated Vol (wider swings, hedge strictly)"
        : "High Fear / Panic Vol (option buying favored, cautious selling)";
      const moveNote = lastVix.chgPct >= 2 ? "Rising sharply → expect wider moves / risk for sellers."
        : lastVix.chgPct <= -2 ? "Cooling off → favorable for option sellers (IV crush)."
        : "Mild intraday change → steady volatility.";
      vb.textContent = `VIX ${v.toFixed(2)} (${sgn}${lastVix.chgPct.toFixed(1)}%)`;
      vb.className = `dp-mini-pill ${lastVix.chgPct >= 2 ? "bear" : lastVix.chgPct <= -2 ? "bull" : ""}`;
      vb.title = `India VIX: ${v.toFixed(2)} (${sgn}${lastVix.chgPct.toFixed(1)}%)\n• Regime: ${regime}\n• Implied 1-day 1σ move: ±${vix1dPct.toFixed(2)}% (VIX ÷ √252)\n• Today: ${moveNote}\n• Typical range: 11–18`;
    }
    const stradB = $("straddleBadge");
    if (stradB) {
      const ch = getChain(appState.activeSymbol, appState.activeExpiry);
      const atmRow = ch?.map?.get(Number(ch.atmStrike));
      if (atmRow && (atmRow.ceLtp > 0 || atmRow.peLtp > 0)) {
        const sum = Number(atmRow.ceLtp || 0) + Number(atmRow.peLtp || 0);
        const { istDate, istTime } = getIstDateInfo();
        const dte = tradingDaysToExpiry(ch.expiry, istDate);
        const isExpiry = dte === 0;
        const base = trackStraddleBaseline(appState.activeSymbol, ch.expiry, ch.atmStrike, sum, istDate, istTime);
        const diff = sum - base.basePrice;
        const diffPct = base.basePrice > 0 ? (diff / base.basePrice) * 100 : 0;
        const trendIcon = diffPct <= -2 ? "↓" : diffPct >= 2 ? "↑" : "→";
        const trendTag = Math.abs(diffPct) >= 0.5 ? ` ${trendIcon}${diffPct >= 0 ? "+" : ""}${diffPct.toFixed(1)}%` : "";
        const trendNote = diffPct <= -2
          ? `Falling (${diff.toFixed(1)} / ${diffPct.toFixed(1)}% vs ${base.timeStr}) → Theta decay / range-bound (favors sellers).`
          : diffPct >= 2
          ? `Rising (+${diff.toFixed(1)} / +${diffPct.toFixed(1)}% vs ${base.timeStr}) → Vol expansion / breakout building (favors buyers).`
          : `Steady (${diff >= 0 ? "+" : ""}${diff.toFixed(1)} vs ${base.timeStr}) → Balanced decay / controlled move.`;

        const expLo = Math.round(ch.spot - sum);
        const expHi = Math.round(ch.spot + sum);
        const vixLine = lastVix?.value
          ? `• VIX 1-day cross-check (1σ): ±${Math.round(ch.spot * (lastVix.value / Math.sqrt(252)) / 100)} pts (±${(lastVix.value / Math.sqrt(252)).toFixed(2)}%)\n`
          : "";

        if (isExpiry) {
          stradB.textContent = `EXPIRY ${ch.atmStrike} Strad: ₹${sum.toFixed(1)}${trendTag}`;
          stradB.className = `dp-mini-pill ${diffPct >= 2 ? "bear" : diffPct <= -2 ? "bull" : "retest"}`;
          stradB.title = [
            `🔥 EXPIRY DAY ATM Straddle (${fmtShortExp(ch.expiry)} ${ch.atmStrike} CE+PE): ₹${sum.toFixed(1)}`,
            `• TODAY's remaining expected move: ±${Math.round(sum)} pts`,
            `• Today's outer range: ${expLo.toLocaleString("en-IN")} – ${expHi.toLocaleString("en-IN")}`,
            vixLine.trimEnd(),
            `• Intraday trend: ${trendNote}`,
            `• Rule: Breaking morning Straddle high = gamma spike; falling fast after 1:30 PM = sideways pin.`,
          ].filter(Boolean).join("\n");
        } else {
          const dayMove = sum / Math.sqrt(dte);
          const dayLo = Math.round(ch.spot - dayMove);
          const dayHi = Math.round(ch.spot + dayMove);
          stradB.textContent = `${ch.atmStrike} Strad: ₹${sum.toFixed(1)} (~±${Math.round(dayMove)}/d)${trendTag}`;
          stradB.className = `dp-mini-pill ${diffPct >= 2 ? "bear" : diffPct <= -2 ? "bull" : ""}`;
          stradB.title = [
            `ATM Straddle (${fmtShortExp(ch.expiry)} ${ch.atmStrike} CE+PE): ₹${sum.toFixed(1)}`,
            `• TODAY's est. intraday move (÷√${dte} DTE): ±${Math.round(dayMove)} pts`,
            `• Intraday range: ${dayLo.toLocaleString("en-IN")} – ${dayHi.toLocaleString("en-IN")}`,
            vixLine.trimEnd(),
            `• Full move by expiry (${dte} trading ${dte === 1 ? "day" : "days"}): ±${Math.round(sum)} pts (${expLo.toLocaleString("en-IN")} – ${expHi.toLocaleString("en-IN")})`,
            `• Intraday trend: ${trendNote}`,
            `• Combo: Strategy Level Breakout + Rising Straddle = real trend; Falling Straddle = fakeout risk.`,
          ].filter(Boolean).join("\n");
        }
      } else {
        stradB.textContent = "Straddle: —";
        stradB.className = "dp-mini-pill";
        stradB.title = "Combined ATM Call + Put premium (shows today's est. intraday move & expiry range).";
      }
    }
  }

  function renderJournal() {
    let allOrders = [], wins = 0, losses = 0, sumWin = 0, sumLoss = 0, totReal = 0;
    const byDay = new Map();
    for (const s of appState.strategies) {
      for (const o of (s.orders || [])) {
        allOrders.push(o);
        if (o.realizedPnl != null && !isNaN(Number(o.realizedPnl))) {
          const p = Number(o.realizedPnl);
          totReal += p;
          if (p > 0.01) { wins++; sumWin += p; }
          else if (p < -0.01) { losses++; sumLoss += Math.abs(p); }
          const m = String(o.time || "").match(/^(\d{2}\s+[A-Za-z]{3})/);
          const dayKey = m ? m[1] : "Today";
          const cur = byDay.get(dayKey) || { pnl: 0, trades: 0 };
          cur.pnl += p; cur.trades++;
          byDay.set(dayKey, cur);
        }
      }
    }
    const charges = estimateCharges(allOrders);
    const net = totReal - charges;
    const setC = (id, v) => {
      const el = $(id);
      if (!el) return;
      el.textContent = fmtSigned(v, 0);
      el.className = v > 0.01 ? "up" : v < -0.01 ? "down" : "";
    };
    setC("jRealized", totReal);
    $("jCharges").textContent = fmtINR(charges, 0);
    setC("jNet", net);
    const totClosed = wins + losses;
    $("jWinRate").textContent = totClosed ? `${Math.round((wins / totClosed) * 100)}% (${wins}W/${losses}L)` : "—";
    $("jPF").textContent = sumLoss > 0 ? (sumWin / sumLoss).toFixed(2) : (sumWin > 0 ? "∞" : "—");
    $("jAvgWL").textContent = totClosed ? `₹${wins ? Math.round(sumWin / wins) : 0} / ₹${losses ? Math.round(sumLoss / losses) : 0}` : "—";
    const grid = $("jCalGrid");
    if (grid) {
      if (!byDay.size) {
        grid.innerHTML = `<div class="empty-cell" style="grid-column:1/-1;">No closed/realized trades yet. Exits from Draft Portfolios automatically populate your daily P&amp;L calendar here.</div>`;
      } else {
        grid.innerHTML = Array.from(byDay.entries()).map(([day, d]) => `
          <div class="j-day-card ${d.pnl > 0.01 ? "win" : d.pnl < -0.01 ? "loss" : ""}">
            <span class="j-day-date">${escapeHtml(day)}</span>
            <strong class="j-day-pnl ${d.pnl > 0.01 ? "up" : d.pnl < -0.01 ? "down" : ""}">${fmtSigned(d.pnl, 0)}</strong>
            <span class="j-day-meta">${d.trades} exit(s)</span>
          </div>
        `).join("");
      }
    }
  }

  let dcLoadedSym = "";
  let mcxChartData = null;
  let mcxChartHoverIdx = -1;
  let mcxChartBound = false;

  function drawMcxChart() {
    const canvas = $("mcxChartCanvas");
    const info = $("mcxChartInfo");
    if (!canvas || !mcxChartData?.bars?.length) return;
    const d = mcxChartData;
    const bars = d.bars;
    const rect = canvas.getBoundingClientRect();
    const W = Math.max(320, Math.round(rect.width));
    const H = Math.max(360, Math.round(rect.height || 480));
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== W * dpr || canvas.height !== H * dpr) {
      canvas.width = W * dpr;
      canvas.height = H * dpr;
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = "#0b1120";
    ctx.fillRect(0, 0, W, H);

    // Pull live OI S/R overlays from current MCX option chain
    const ch = getChain(d.symbol, appState.activeExpiry);
    const sr = ch?.rows?.length ? computeSmartSRLevels(ch, getActionableOiRows(ch, 10)) : {};
    const levels = [];
    if (d.prevClose > 0) levels.push({ p: d.prevClose, lbl: `Prev Close ₹${d.prevClose.toFixed(0)}`, col: "#64748b", dash: [4, 4] });
    if (sr.activeRes?.strike > 0) levels.push({ p: Number(sr.activeRes.strike), lbl: `CE Res ${sr.activeRes.strike}`, col: "#ef4444", dash: [6, 4] });
    if (sr.activeSup?.strike > 0) levels.push({ p: Number(sr.activeSup.strike), lbl: `PE Sup ${sr.activeSup.strike}`, col: "#22c55e", dash: [6, 4] });
    if (sr.maxPain > 0) levels.push({ p: Number(sr.maxPain), lbl: `Max Pain ${sr.maxPain}`, col: "#a855f7", dash: [3, 4] });

    const padL = 14, padR = 78, padT = 22, padB = 28;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    let lo = Math.min(...bars.map((b) => b.l));
    let hi = Math.max(...bars.map((b) => b.h));
    if (d.spot > 0) { lo = Math.min(lo, d.spot); hi = Math.max(hi, d.spot); }
    for (const lv of levels) {
      if (lv.p >= lo * 0.985 && lv.p <= hi * 1.015) {
        lo = Math.min(lo, lv.p);
        hi = Math.max(hi, lv.p);
      }
    }
    const span = Math.max(10, hi - lo);
    lo -= span * 0.08;
    hi += span * 0.08;
    const yOf = (p) => padT + plotH * (1 - (p - lo) / (hi - lo));

    // Horizontal grid
    ctx.strokeStyle = "rgba(148,163,184,0.12)";
    ctx.lineWidth = 1;
    ctx.font = "11px ui-monospace, SFMono-Regular, monospace";
    ctx.fillStyle = "#94a3b8";
    ctx.textAlign = "left";
    for (let i = 0; i <= 5; i++) {
      const p = lo + ((hi - lo) * i) / 5;
      const y = yOf(p);
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(W - padR, y);
      ctx.stroke();
      ctx.fillText(`₹${p.toFixed(0)}`, W - padR + 6, y + 4);
    }

    // OI S/R + Prev Close reference lines
    for (const lv of levels) {
      const y = yOf(lv.p);
      if (y < padT || y > H - padB) continue;
      ctx.save();
      ctx.strokeStyle = lv.col;
      ctx.setLineDash(lv.dash);
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(W - padR, y);
      ctx.stroke();
      ctx.setLineDash([]);
      const tw = ctx.measureText(lv.lbl).width + 10;
      ctx.fillStyle = lv.col;
      ctx.fillRect(padL + 6, y - 9, tw, 16);
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 10px system-ui, sans-serif";
      ctx.fillText(lv.lbl, padL + 11, y + 3);
      ctx.restore();
    }

    // Candles
    const step = plotW / Math.max(1, bars.length);
    const bodyW = Math.max(2, Math.min(10, step * 0.68));
    bars.forEach((b, i) => {
      const x = padL + i * step + step * 0.5;
      const up = b.c >= b.o;
      const col = up ? "#22c55e" : "#ef4444";
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(x, yOf(b.h));
      ctx.lineTo(x, yOf(b.l));
      ctx.stroke();
      const yO = yOf(b.o), yC = yOf(b.c);
      const top = Math.min(yO, yC);
      const bh = Math.max(1.5, Math.abs(yC - yO));
      ctx.fillRect(x - bodyW / 2, top, bodyW, bh);
    });

    // X-axis time labels
    ctx.fillStyle = "#64748b";
    ctx.font = "10px ui-monospace, monospace";
    ctx.textAlign = "center";
    const tickEvery = Math.max(1, Math.round(bars.length / 8));
    for (let i = 0; i < bars.length; i += tickEvery) {
      const x = padL + i * step + step * 0.5;
      ctx.fillText(bars[i].time, x, H - 8);
    }

    // Live spot pill on right axis
    if (d.spot > 0) {
      const yS = yOf(d.spot);
      ctx.fillStyle = "#3b82f6";
      ctx.fillRect(W - padR + 2, yS - 9, padR - 4, 18);
      ctx.fillStyle = "#fff";
      ctx.font = "bold 11px ui-monospace, monospace";
      ctx.textAlign = "left";
      ctx.fillText(`₹${d.spot.toFixed(0)}`, W - padR + 6, yS + 4);
    }

    // Hover crosshair
    if (mcxChartHoverIdx >= 0 && mcxChartHoverIdx < bars.length) {
      const b = bars[mcxChartHoverIdx];
      const x = padL + mcxChartHoverIdx * step + step * 0.5;
      ctx.save();
      ctx.strokeStyle = "rgba(226,232,240,0.45)";
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x, padT);
      ctx.lineTo(x, H - padB);
      ctx.stroke();
      ctx.restore();
      if (info) {
        const up = b.c >= b.o;
        info.innerHTML = `<strong>${escapeHtml(d.symbol)} • 5m</strong> <span>${escapeHtml(b.time)} IST</span> ` +
          `<span>O:<b>₹${b.o.toFixed(1)}</b> H:<b style="color:#4ade80">₹${b.h.toFixed(1)}</b> L:<b style="color:#f87171">₹${b.l.toFixed(1)}</b> C:<b style="color:${up ? "#4ade80" : "#f87171"}">₹${b.c.toFixed(1)}</b></span> ` +
          `<span style="margin-left:auto;color:#94a3b8;font-size:11px;">WTI $${d.wtiUsd} × USD/INR ₹${d.usdInr} (anchored to MCX ₹${d.spot})</span>`;
      }
    } else if (info) {
      const chgCol = d.dayChange >= 0 ? "#4ade80" : "#f87171";
      const sgn = d.dayChange >= 0 ? "+" : "";
      info.innerHTML = `<strong>${escapeHtml(d.symbol)} • MCX Live 5m (INR)</strong> ` +
        `<strong style="color:${chgCol}">₹${Number(d.spot).toFixed(1)} (${sgn}${Number(d.dayChange).toFixed(1)}, ${sgn}${Number(d.dayChangePct).toFixed(2)}%)</strong> ` +
        `<span>Day H:₹${Number(d.dayHigh).toFixed(0)} L:₹${Number(d.dayLow).toFixed(0)} Prev:₹${Number(d.prevClose).toFixed(0)}</span> ` +
        `<span style="margin-left:auto;color:#94a3b8;font-size:11px;">WTI $${d.wtiUsd} × USD/INR ₹${d.usdInr} • Updated ${d.timestamp}</span>`;
    }

    if (!mcxChartBound) {
      mcxChartBound = true;
      canvas.addEventListener("mousemove", (e) => {
        if (!mcxChartData?.bars?.length) return;
        const r = canvas.getBoundingClientRect();
        const relX = e.clientX - r.left - 14;
        const idx = Math.floor((relX / Math.max(1, r.width - 92)) * mcxChartData.bars.length);
        mcxChartHoverIdx = idx >= 0 && idx < mcxChartData.bars.length ? idx : -1;
        drawMcxChart();
      });
      canvas.addEventListener("mouseleave", () => {
        mcxChartHoverIdx = -1;
        drawMcxChart();
      });
    }
  }

  async function loadMcxChart(sym, force = false) {
    const info = $("mcxChartInfo");
    if (info && !mcxChartData) info.textContent = `Loading live ${sym} MCX 5m chart...`;
    try {
      const r = await fetch(`/api/draft/mcx-chart?symbol=${encodeURIComponent(sym)}${force ? "&force=1" : ""}`);
      const d = await r.json();
      if (d?.ok && d.bars?.length) {
        mcxChartData = d;
        drawMcxChart();
      } else if (info) {
        info.textContent = d?.error || `Could not load ${sym} chart`;
      }
    } catch {
      if (info) info.textContent = `Chart feed temporarily unavailable for ${sym}`;
    }
  }

  function loadDraftChart(force = false) {
    const frame = $("draftChartFrame");
    const mcxWrap = $("mcxChartWrap");
    const tvLink = $("dcTvLinkBtn");
    if (!frame) return;
    if (mcxWrap) mcxWrap.style.display = "none";
    frame.style.display = "";
    const sym = appState.activeSymbol || "NIFTY";
    const isMcx = sym === "CRUDEOIL" || sym === "CRUDEOILM";

    if (tvLink) {
      tvLink.style.display = isMcx ? "" : "none";
      const tvSym = sym === "CRUDEOILM" ? "MCX:CRUDEOILM1!" : "MCX:CRUDEOIL1!";
      tvLink.href = `https://in.tradingview.com/chart/?symbol=${encodeURIComponent(tvSym)}`;
      tvLink.textContent = `↗ TradingView ${sym}`;
    }

    const url = `index.html?symbol=${encodeURIComponent(sym)}&tf=5m`;
    if ($("dcEmbedTitle")) $("dcEmbedTitle").textContent = isMcx ? `${sym} • Interactive Chart (WTI×INR scaled to MCX)` : `${sym} • Full Interactive Chart`;
    if ($("dcOpenFullLink")) $("dcOpenFullLink").href = url;
    if (!force && dcLoadedSym === sym && frame.getAttribute("src")) return;
    dcLoadedSym = sym;
    frame.src = force ? `${url}&_r=${Date.now()}` : url;
  }
  function renderDraftChart() {}
  function mergeDraftLiveBars() { return Promise.resolve(); }
  function wireDraftChartInteractions() {
    $("dcReloadFrameBtn")?.addEventListener("click", () => loadDraftChart(true));
    // OI Analysis controls
    document.querySelectorAll(".oi-mode-btn").forEach((b) => {
      b.addEventListener("click", () => {
        oiMode = b.dataset.mode;
        document.querySelectorAll(".oi-mode-btn").forEach((x) => x.classList.toggle("active", x === b));
        renderOiAnalysis();
      });
    });
    $("oiRangeSel")?.addEventListener("change", () => renderOiAnalysis());
    document.querySelectorAll("#oiWinBtns .oi-win-btn").forEach((b) => {
      b.addEventListener("click", () => {
        oiWindowMin = Number(b.dataset.min || 0);
        document.querySelectorAll("#oiWinBtns .oi-win-btn").forEach((x) => x.classList.toggle("active", x === b));
        if (oiWindowMin > 0) {
          fetchOiWindow(appState.activeSymbol, appState.activeExpiry, oiWindowMin).then(renderOiAnalysis);
        } else {
          oiWindowData = null;
          renderOiAnalysis();
        }
      });
    });
    $("oiActionBtn")?.addEventListener("click", () => {
      const catTab = document.querySelector(`#sbCatTabs .sb-cat-tab[data-cat="${lastOiBiasCat}"]`);
      if (catTab) catTab.click();
      switchTab("builder");
    });
    const tgBtn = $("oiTgAlertToggleBtn");
    if (tgBtn) {
      const syncTgBtn = () => {
        tgBtn.textContent = tgAlertOn ? "🔔 TG Alert: ON" : "🔔 TG Alert: OFF";
        tgBtn.classList.toggle("active", tgAlertOn);
        tgBtn.style.borderColor = tgAlertOn ? "#22c55e" : "";
        tgBtn.style.color = tgAlertOn ? "#4ade80" : "";
      };
      syncTgBtn();
      tgBtn.addEventListener("click", () => {
        tgAlertOn = !tgAlertOn;
        try { localStorage.setItem(TG_ALERT_LS, tgAlertOn ? "1" : "0"); } catch {}
        syncTgBtn();
        showToast(tgAlertOn ? "Auto Telegram direction alerts ON" : "Auto Telegram direction alerts OFF");
      });
    }
    $("oiTgSendNowBtn")?.addEventListener("click", () => {
      const sym = appState.activeSymbol;
      const ch = getChain(sym, appState.activeExpiry);
      const sig = computeDirectionSignal(sym, ch);
      sendTgDirectionAlert(sym, ch, sig, true);
    });
    $("oiPlotChartBtn")?.addEventListener("click", () => {
      const sym = appState.activeSymbol || "NIFTY";
      const ch = getChain(sym, appState.activeExpiry);
      const sig = computeDirectionSignal(sym, ch);
      const srRows = getActionableOiRows(ch, Number($("oiRangeSel")?.value || 10) >= 999 ? 10 : Number($("oiRangeSel")?.value || 10));
      const sr = computeSmartSRLevels(ch, srRows);
      const qs = new URLSearchParams({ symbol: sym, tf: "5m" });
      if (sr.activeRes?.strike) qs.set("ceRes", String(sr.activeRes.strike));
      if (sr.activeSup?.strike) qs.set("peSup", String(sr.activeSup.strike));
      if (sr.brokenSup?.strike) qs.set("bSup", String(sr.brokenSup.strike));
      if (sr.brokenRes?.strike) qs.set("bRes", String(sr.brokenRes.strike));
      if (sr.maxPain > 0) qs.set("maxPain", String(sr.maxPain));
      if (sig.close925 > 0) qs.set("r925", String(sig.close925));
      const url = `index.html?${qs.toString()}`;
      const frame = $("draftChartFrame");
      if (frame) {
        dcLoadedSym = sym;
        frame.src = url;
      }
      if ($("dcEmbedTitle")) $("dcEmbedTitle").textContent = `${sym} • Live Chart + Smart OI & Strategy Level`;
      if ($("dcOpenFullLink")) $("dcOpenFullLink").href = url;
      switchTab("chart");
      showToast(`Plotted Active S/R${sr.brokenSup ? ` + Broken ${sr.brokenSup.strike}` : ""}${sr.brokenRes ? ` + Broken ${sr.brokenRes.strike}` : ""}, Max Pain & Strategy Level`);
    });
    const oic = $("oiChartCanvas");
    if (oic) {
      const handleOi = (x) => {
        const len = oic._oiRowsLen || 0;
        if (!len) return;
        const rect = oic.getBoundingClientRect();
        const frac = (x - rect.left - 58) / Math.max(1, rect.width - 74);
        const idx = Math.floor(frac * len);
        oiHoverIdx = idx >= 0 && idx < len ? idx : -1;
        renderOiAnalysis();
      };
      oic.addEventListener("mousemove", (e) => handleOi(e.clientX));
      oic.addEventListener("touchmove", (e) => { if (e.touches[0]) handleOi(e.touches[0].clientX); }, { passive: true });
      oic.addEventListener("mouseleave", () => { oiHoverIdx = -1; renderOiAnalysis(); });
    }
    window.addEventListener("resize", () => { if ($("tab-oi")?.classList.contains("active")) renderOiAnalysis(); });
    $("closeStrikeChartModal")?.addEventListener("click", () => { $("strikeChartModal").hidden = true; activeStrikeModal = null; });
    $("scOpenIdxBtn")?.addEventListener("click", () => {
      if (activeStrikeModal) {
        appState.activeSymbol = activeStrikeModal.symbol;
        $("strikeChartModal").hidden = true;
        activeStrikeModal = null;
        switchTab("chart");
      }
    });
    $("sc5mBtn")?.addEventListener("click", () => { scChartMode = "5m"; scResetView(); renderStrikeChart(); });
    $("sc1mBtn")?.addEventListener("click", () => { scChartMode = "1m"; scResetView(); renderStrikeChart(); });
    $("scLineBtn")?.addEventListener("click", () => { scChartMode = "line"; scResetView(); renderStrikeChart(); });
    $("scZoomInBtn")?.addEventListener("click", () => scZoom(0.75));
    $("scZoomOutBtn")?.addEventListener("click", () => scZoom(1.33));
    $("scResetBtn")?.addEventListener("click", () => { scResetView(); renderStrikeChart(); });
    const sc = $("strikeChartCanvas");
    if (sc) {
      const updateHover = (clientX, clientY) => {
        if (!activeStrikeModal) return;
        const rect = sc.getBoundingClientRect();
        const x = clientX - rect.left, y = clientY - rect.top;
        scMouse = { x, y, inside: true };
        const pW = Math.max(1, rect.width - 76);
        const visCount = scView.auto ? scLastCount : Math.max(1, Math.min(scLastCount, scView.count));
        if (visCount >= 1) {
          const frac = Math.max(0, Math.min(1, (x - 12) / pW));
          scHoverIdx = Math.round(frac * Math.max(0, visCount - 1));
        }
        renderStrikeChart();
      };
      sc.addEventListener("mousedown", (e) => {
        scDrag = { active: true, startX: e.clientX, startIdx: scView.auto ? 0 : scView.start };
        sc.style.cursor = "grabbing";
      });
      window.addEventListener("mouseup", () => {
        if (scDrag.active) { scDrag.active = false; sc.style.cursor = "crosshair"; }
      });
      sc.addEventListener("mousemove", (e) => {
        if (scDrag.active && !scView.auto && scLastCount > scView.count) {
          const rect = sc.getBoundingClientRect();
          const pxPerBar = Math.max(4, (rect.width - 76) / Math.max(1, scView.count));
          const deltaBars = Math.round((scDrag.startX - e.clientX) / pxPerBar);
          scView.start = Math.max(0, Math.min(scLastCount - scView.count, scDrag.startIdx + deltaBars));
          renderStrikeChart();
          return;
        }
        updateHover(e.clientX, e.clientY);
      });
      sc.addEventListener("wheel", (e) => {
        e.preventDefault();
        const rect = sc.getBoundingClientRect();
        const focus = Math.max(0, Math.min(1, (e.clientX - rect.left - 12) / Math.max(1, rect.width - 76)));
        scZoom(e.deltaY > 0 ? 1.2 : 0.82, focus);
      }, { passive: false });
      sc.addEventListener("dblclick", () => { scResetView(); renderStrikeChart(); });
      sc.addEventListener("touchmove", (e) => { if (e.touches[0]) updateHover(e.touches[0].clientX, e.touches[0].clientY); }, { passive: true });
      sc.addEventListener("mouseleave", () => { scMouse.inside = false; scHoverIdx = -1; renderStrikeChart(); });
    }
  }


  // ---------- #5 Replay in What-If Simulator & #6 Daily Max-Loss Guard ----------
  const DAILY_LOSS_CAP_KEY = "hnse_daily_max_loss_cap";
  const DAILY_LOSS_ALERT_KEY = "hnse_daily_max_loss_alerted_date";
  function getDailyLossCap() {
    try { return Math.max(0, Number(localStorage.getItem(DAILY_LOSS_CAP_KEY) || 0)); } catch { return 0; }
  }
  function editDailyLossCap() {
    const cur = getDailyLossCap();
    const raw = prompt("Set Daily Max-Loss Guard cap in ₹ (0 to disable):\nExample: 5000", cur > 0 ? String(cur) : "5000");
    if (raw === null) return;
    const val = Math.max(0, Math.round(Number(raw) || 0));
    try {
      localStorage.setItem(DAILY_LOSS_CAP_KEY, String(val));
      if (val === 0) localStorage.removeItem(DAILY_LOSS_ALERT_KEY);
    } catch {}
    showToast(val > 0 ? `Daily Max-Loss Guard set to −₹${val.toLocaleString("en-IN")}` : "Daily Max-Loss Guard disabled");
    checkDailyMaxLossGuard();
  }
  function checkDailyMaxLossGuard() {
    const cap = getDailyLossCap();
    const btn = $("dailyLossBtn");
    if (btn) {
      btn.textContent = cap > 0 ? `🛑 -₹${cap}` : "🛑 Max Loss";
      btn.style.borderColor = cap > 0 ? "rgba(248,113,113,0.5)" : "";
    }
    const banner = $("dailyLossGuardBanner");
    const txt = $("dailyLossGuardText");
    if (!banner || !txt) return;
    if (!(cap > 0)) { banner.style.display = "none"; return; }
    const todayIso = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    let todayTotal = 0;
    for (const s of (appState.strategies || [])) {
      const sd = (typeof stratPrimaryDate === "function" ? stratPrimaryDate(s) : "") || String(s.createdAt || "").slice(0, 10);
      if (sd === todayIso) {
        const sm = strategySummary(s);
        todayTotal += Number(sm.total || 0);
      }
    }
    const breached = todayTotal <= -cap;
    banner.style.display = breached ? "flex" : "none";
    if (breached) {
      txt.textContent = `🚨 Daily Max-Loss HIT: ${fmtSigned(todayTotal, 0)} (Cap −₹${cap.toLocaleString("en-IN")}). Pause new trades to protect capital!`;
      try {
        if (localStorage.getItem(DAILY_LOSS_ALERT_KEY) !== todayIso) {
          localStorage.setItem(DAILY_LOSS_ALERT_KEY, todayIso);
          fetch("/api/telegram/send", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              text: `🚨 DAILY MAX-LOSS HIT!\nToday's Draft P&L: ${fmtSigned(todayTotal, 0)}\nCap: −₹${cap.toLocaleString("en-IN")}\n🛑 Step away & avoid revenge/overtrading.`,
              silent: false,
            }),
          }).catch(() => {});
        }
      } catch {}
    }
  }
  $("dailyLossBtn")?.addEventListener("click", editDailyLossCap);
  $("dailyLossGuardEditBtn")?.addEventListener("click", editDailyLossCap);

  $("replayWhatIfBtn")?.addEventListener("click", () => {
    const strat = getActiveStrat();
    if (!strat || !(strat.legs || []).length) {
      showToast("No legs in this strategy to replay in What-If");
      return;
    }
    const optLegs = (strat.legs || []).filter((l) => l.type === "CE" || l.type === "PE");
    if (!optLegs.length) {
      showToast("What-If Simulator supports CE/PE option legs");
      return;
    }
    const firstLeg = optLegs[0];
    const sym = String(firstLeg.symbol || appState.activeSymbol || "SENSEX").toUpperCase();
    const rawEntry = String(firstLeg.entryTime || strat.createdAt || "").trim();
    const dateMatch = rawEntry.match(/\d{4}-\d{2}-\d{2}/);
    const timeMatch = rawEntry.match(/\b(\d{2}:\d{2})/);
    const rawExit = String(firstLeg.exitTime || "").trim();
    const exitTimeMatch = rawExit.match(/\b(\d{2}:\d{2})/);
    const payload = {
      symbol: sym,
      date: dateMatch ? dateMatch[0] : "",
      entryTime: timeMatch ? timeMatch[1] : "09:30",
      exitTime: exitTimeMatch ? exitTimeMatch[1] : "",
      expiry: firstLeg.expiry || "",
      legs: optLegs.map((l) => ({
        side: l.initialSide || (l.openQty >= 0 ? "BUY" : "SELL"),
        strike: Number(l.strike || 0),
        type: l.type,
        lots: Math.max(1, Math.round(Math.abs(l.openQty || l.lotSize || 1) / Math.max(1, l.lotSize || 1))),
        override: Number(l.avg || 0),
        enabled: true,
      })),
    };
    try { localStorage.setItem("hnse_whatif_import", JSON.stringify(payload)); } catch {}
    window.location.href = "whatif.html";
  });

  // Bind UI FIRST so clicks work instantaneously, then hydrate state & live chains
  ensureStrategy();
  bindEvents();
  bindPremSlEvents();
  renderAll();
  (async () => {
    await loadState();
    renderAll();
    fetchRef925(appState.activeSymbol);
    await refreshVisibleChains(false);
    startPolling();
    // Quietly warm cache for all 5 indices so switching pills feels instantaneous
    setTimeout(() => {
      ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX"].forEach((s) => {
        if (!chains.has(chainKey(s, ""))) fetchChain(s, "", false);
      });
    }, 800);
  })();
})();
