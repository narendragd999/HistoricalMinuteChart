(() => {
  const LOT_SIZES = { NIFTY: 65, BANKNIFTY: 30, FINNIFTY: 65, MIDCPNIFTY: 120, SENSEX: 20 };
  const STRIKE_STEPS = { NIFTY: 50, BANKNIFTY: 100, FINNIFTY: 50, MIDCPNIFTY: 25, SENSEX: 100 };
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
  const escapeHtml = (s) => String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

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
      const r = await fetch("/api/draft/state");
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
    if (q.ltp > 0) leg.lastLtp = q.ltp;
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
    if (tabName === "payoff") requestAnimationFrame(renderPayoffChart);
    if (tabName === "builder") requestAnimationFrame(renderBuilder);
    if (tabName === "chart") { loadDraftChart(); requestAnimationFrame(renderDraftChart); }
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
    const atm = ch?.atmStrike || (sym === "SENSEX" ? 82000 : sym === "BANKNIFTY" ? 62700 : 25200);
    const exp = ch?.expiry || appState.activeExpiry || "";
    const mk = (side, off, type) => {
      const k = atm + off * step;
      const q = getStrikeQuote(sym, exp, k, type);
      return { id: uid(), checked: true, symbol: sym, expiry: exp, strike: k, type, side, lots: 1, lotSize, price: q.ltp > 0 ? q.ltp : 10, iv: q.iv || 14 };
    };
    const presets = {
      bull_put: [mk("SELL", 0, "PE"), mk("BUY", -4, "PE")],
      bear_call: [mk("SELL", 0, "CE"), mk("BUY", 4, "CE")],
      bull_call: [mk("BUY", 0, "CE"), mk("SELL", 4, "CE")],
      bear_put: [mk("BUY", 0, "PE"), mk("SELL", -4, "PE")],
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

    // Net Premium
    let netPrem = 0, timeVal = 0, intrVal = 0, marginEst = 0;
    for (const l of calcLegs) {
      netPrem += -l.price * l.signedQty; // positive = Credit (Get), negative = Debit (Pay)
      const iv0 = l.type === "FUT" ? 0 : (l.type === "CE" ? Math.max(0, spot - l.strike) : Math.max(0, l.strike - spot));
      intrVal += iv0 * l.signedQty;
      timeVal += (l.price - iv0) * l.signedQty;
      if (l.signedQty < 0) marginEst += Math.abs(l.signedQty) * spot * 0.085;
      else marginEst += Math.abs(l.signedQty) * l.price;
    }
    $("sbPremLabel").textContent = netPrem >= 0 ? "Net Credit (Get):" : "Net Debit (Pay):";
    $("sbPremVal").textContent = fmtINR(Math.abs(netPrem), 0);
    $("sbPremVal").className = `dp-mono ${netPrem >= 0 ? "up" : "down"}`;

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
      $("sbMargin").textContent = fmtINR(Math.min(marginEst, stats.maxL != null ? Math.max(Math.abs(stats.maxL), marginEst * 0.4) : marginEst), 0);
    } else {
      ["sbMaxP","sbMaxL","sbBE","sbRR","sbPOP","sbTimeVal","sbIntrVal","sbMargin"].forEach((id) => { $(id).textContent = "—"; });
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

  // ---------- Render Draft Workspace ----------
  function renderSidebar() {
    ensureStrategy();
    const selSet = new Set(appState.selectedStrategyIds);
    let gTot = 0, gUnb = 0, gBk = 0, gTheta = 0;
    for (const s of appState.strategies) {
      if (selSet.has(s.id)) {
        const sm = strategySummary(s);
        gTot += sm.total; gUnb += sm.unbooked; gBk += sm.booked; gTheta += sm.netTheta;
      }
    }
    $("selCountLabel").textContent = `${selSet.size} of ${appState.strategies.length} Strateg${appState.strategies.length === 1 ? "y" : "ies"}`;
    const setC = (el, val) => { el.textContent = fmtSigned(val, 0); el.classList.toggle("up", val > 0.01); el.classList.toggle("down", val < -0.01); };
    setC($("sideTotalPnl"), gTot); setC($("sideUnbookedPnl"), gUnb); setC($("sideBookedPnl"), gBk);
    $("sideDecay").textContent = fmtSigned(gTheta, 0);
    $("selectAllStratChk").checked = selSet.size === appState.strategies.length && appState.strategies.length > 0;
    $("stratList").innerHTML = appState.strategies.map((s) => {
      const sm = strategySummary(s);
      return `<div class="dp-strat-item ${s.id === appState.activeStrategyId ? "active" : ""}" data-id="${s.id}">
        <input type="checkbox" class="si-chk" data-id="${s.id}" ${selSet.has(s.id) ? "checked" : ""} />
        <div class="dp-si-info"><div class="dp-si-name">${escapeHtml(s.name)}</div><div class="dp-si-meta">${sm.openCount} of ${sm.totalLegs} positions</div></div>
        <div class="dp-si-pnl ${sm.total > 0.01 ? "up" : sm.total < -0.01 ? "down" : ""}">${fmtSigned(sm.total, 0)}</div>
      </div>`;
    }).join("");
    document.querySelectorAll(".dp-strat-item").forEach((el) => {
      el.addEventListener("click", (e) => {
        if (e.target.classList.contains("si-chk")) return;
        appState.activeStrategyId = el.dataset.id;
        const st = getActiveStrat();
        if (st?.symbol) appState.activeSymbol = st.symbol;
        $("dpSidebar").classList.remove("open");
        saveState(); renderAll(); refreshVisibleChains(false);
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
      return `<tr class="${isClosed ? "closed-row" : ""}">
        <td><input type="checkbox" class="leg-chk" data-id="${l.id}" checked /></td>
        <td><span class="dp-bs ${sideCls}">${sideCls.toUpperCase()}</span><strong>${inst}</strong> <span style="color:var(--muted);font-size:11px;">${l.symbol}</span></td>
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
    body.innerHTML = [...orders].reverse().map((o) => `<tr>
      <td class="dp-mono">${escapeHtml(o.time)}</td>
      <td><span class="dp-bs ${o.side === "BUY" ? "b" : "s"}">${o.side[0]}</span>${o.side}</td>
      <td><strong>${escapeHtml(o.instrument)}</strong></td>
      <td class="num">${o.qty}</td>
      <td class="num">${fmtNum(o.price, 2)}</td>
      <td class="num ${o.realizedPnl > 0.01 ? "up" : o.realizedPnl < -0.01 ? "down" : ""}">${o.realizedPnl != null ? fmtSigned(o.realizedPnl, 0) : "—"}</td>
      <td style="color:var(--muted);">${escapeHtml(o.note || "")}</td>
    </tr>`).join("");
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
    renderSidebar();
    renderMetricsBar(strat, sm);
    renderPositions(strat);
    renderChain();
    renderOrderbook(strat);
    if ($("tab-payoff").classList.contains("active")) renderPayoffChart();
    if ($("tab-builder").classList.contains("active")) renderBuilderAnalytics();
    if ($("tab-chart")?.classList.contains("active")) renderDraftChart();
  }

  // ---------- Order Ops ----------
  function placeOrder({ symbol, expiry, strike, type, side, lots, lotSize, price, iv }, silent = false) {
    ensureStrategy();
    const strat = getActiveStrat();
    const signedQty = (side === "BUY" ? 1 : -1) * Math.round(lots * lotSize);
    const inst = type === "FUT" ? `${fmtShortExp(expiry)} ${symbol} FUT` : `${fmtShortExp(expiry)} ${strike} ${type}`;
    const existing = strat.legs.find((l) => l.symbol === symbol && l.expiry === expiry && l.type === type && Number(l.strike) === Number(strike) && l.openQty !== 0);
    let realized = null;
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
        if (rem !== 0 && (rem > 0) !== (existing.initialSide === "BUY")) {
          existing.avg = price;
          existing.initialSide = rem > 0 ? "BUY" : "SELL";
        }
      }
    } else {
      strat.legs.push({ id: uid(), symbol, expiry, strike: Number(strike), type, initialSide: side, openQty: signedQty, lotSize, avg: price, lastLtp: price, lastIv: iv || 14, booked: 0 });
    }
    strat.orders.push({ time: nowStr(), side, instrument: `${symbol} ${inst}`, qty: Math.abs(signedQty), price, realizedPnl: realized, note: `${lots}L × ${lotSize}` });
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
    $("refreshNowBtn").addEventListener("click", () => refreshVisibleChains(true));
    $("themeBtn").addEventListener("click", () => {
      const isL = document.documentElement.dataset.theme === "light";
      document.documentElement.dataset.theme = isL ? "" : "light";
      try { localStorage.setItem("hnse_theme", isL ? "dark" : "light"); } catch {}
      $("themeBtn").textContent = isL ? "☀" : "🌙";
      renderAll();
    });
    $("themeBtn").textContent = document.documentElement.dataset.theme === "light" ? "🌙" : "☀";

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
    $("deleteStratBtn").addEventListener("click", () => {
      if (appState.strategies.length <= 1) { showToast("Keep at least 1 strategy"); return; }
      const st = getActiveStrat(); if (!st || !confirm(`Delete "${st.name}"?`)) return;
      appState.strategies = appState.strategies.filter((s) => s.id !== st.id);
      appState.selectedStrategyIds = appState.selectedStrategyIds.filter((id) => id !== st.id);
      appState.activeStrategyId = appState.strategies[0].id;
      saveState(); renderAll();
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

  async function mergeDraftLiveBars(sym, tf) {
    try {
      const r = await fetch(`/api/live?symbol=${encodeURIComponent(sym)}`);
      if (!r.ok) return;
      const d = await r.json();
      if (!d.ok || dcState.symbol !== sym || dcState.tf !== tf) return;
      const cs = dcState.candles;
      if (!cs.length) return;
      const stepMap = { "1m": 1, "5m": 5, "15m": 15, "30m": 30, "1h": 60 };
      const step = stepMap[tf];
      if (!step) {
        if (tf === "1d" && d.date) {
          const last = cs[cs.length - 1];
          if (last.date === d.date) {
            last.close = d.close;
            if (d.high > last.high) last.high = d.high;
            if (d.low < last.low) last.low = d.low;
          } else if (d.date > last.date) {
            cs.push({ ts: d.date, date: d.date, time: "15:30", open: d.open, high: d.high, low: d.low, close: d.close, volume: d.volume || 0 });
          }
        }
        return;
      }
      const rawBars = Array.isArray(d.recentBars) && d.recentBars.length
        ? d.recentBars
        : [{ ts: d.ts, date: d.date, time: d.time, open: d.open, high: d.high, low: d.low, close: d.close, volume: d.volume || 0 }];
      const aggMap = new Map();
      for (const b of rawBars) {
        if (!b || !b.date || !b.time) continue;
        const hr = Number(b.time.slice(0, 2));
        const mn = Number(b.time.slice(3, 5));
        const bTime = step === 60
          ? `${String(hr).padStart(2, "0")}:00`
          : `${String(hr).padStart(2, "0")}:${String(Math.floor(mn / step) * step).padStart(2, "0")}`;
        const bTs = `${b.date} ${bTime}`;
        const cur = aggMap.get(bTs);
        if (!cur) {
          aggMap.set(bTs, { ts: bTs, date: b.date, time: bTime, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume || 0 });
        } else {
          if (b.high > cur.high) cur.high = b.high;
          if (b.low < cur.low) cur.low = b.low;
          cur.close = b.close;
          cur.volume += b.volume || 0;
        }
      }
      const aggBars = Array.from(aggMap.values()).sort((a, b) => a.ts.localeCompare(b.ts));
      const idxMap = new Map(cs.map((c, i) => [c.ts, i]));
      let added = 0;
      for (const ab of aggBars) {
        const ex = idxMap.get(ab.ts);
        if (ex != null) cs[ex] = ab;
        else if (ab.ts > cs[cs.length - 1].ts) {
          idxMap.set(ab.ts, cs.length);
          cs.push(ab);
          added++;
        }
      }
      if (added > 0) dcState.viewEnd += added;
      computeDraftRefLine();
    } catch {}
  }

  async function loadDraftChart(force = false) {
    const sym = appState.activeSymbol;
    const tf = $("dcTfSel")?.value || "5m";
    const range = $("dcRangeSel")?.value || "2D";
    if (!force && dcState.symbol === sym && dcState.tf === tf && dcState.range === range && dcState.candles.length) {
      await mergeDraftLiveBars(sym, tf);
      renderDraftChart();
      return;
    }
    dcState.symbol = sym;
    dcState.tf = tf;
    dcState.range = range;
    if ($("dcOhlcBar")) $("dcOhlcBar").textContent = `Loading ${sym} ${tf} (${range})…`;
    try {
      const r = await fetch(`/api/candles?symbol=${encodeURIComponent(sym)}&tf=${encodeURIComponent(tf)}&range=${encodeURIComponent(range)}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      if (dcState.symbol !== sym || dcState.tf !== tf || dcState.range !== range) return;
      dcState.candles = d.candles || [];
      dcState.prevClose = d.prevClose ?? null;
      await mergeDraftLiveBars(sym, tf);
      dcState.viewEnd = dcState.candles.length + 3;
      dcState.viewStart = Math.max(-0.5, dcState.candles.length - Math.min(140, dcState.candles.length));
      computeDraftRefLine();
      if ($("dcPsychBtn")) {
        $("dcPsychBtn").classList.toggle("on", dcState.psych);
        $("dcPsychBtn").textContent = dcState.psych ? "Psych Levels: ON" : "Psych Levels: OFF";
      }
      renderDraftChart();
    } catch {
      if ($("dcOhlcBar")) $("dcOhlcBar").textContent = `Could not load ${sym} chart right now.`;
    }
  }

  function renderDraftChart() {
    const canvas = $("draftChartCanvas");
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

    ctx.fillStyle = isLight ? "#ffffff" : "#0b1019";
    ctx.fillRect(0, 0, W, H);

    const cs = dcState.candles;
    if (!cs.length) {
      ctx.fillStyle = isLight ? "#64748b" : "#8b9bb4";
      ctx.font = "13px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("Loading chart candles…", W / 2, H / 2);
      return;
    }

    // Update last candle close with live spot from active chain if available
    const ch = getChain(dcState.symbol, appState.activeExpiry);
    if (ch?.spot && cs.length) {
      const last = cs[cs.length - 1];
      if (ch.spot > 0 && last.close !== ch.spot) {
        const todayIso = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
        if (last.date === todayIso) {
          last.close = ch.spot;
          if (ch.spot > last.high) last.high = ch.spot;
          if (ch.spot < last.low) last.low = ch.spot;
        }
      }
    }

    const pad = { l: 8, r: 72, t: 16, b: 26 };
    const pW = W - pad.l - pad.r, pH = H - pad.t - pad.b;
    const vCount = Math.max(10, dcState.viewEnd - dcState.viewStart);
    const i0 = Math.max(0, Math.floor(dcState.viewStart));
    const i1 = Math.min(cs.length - 1, Math.ceil(dcState.viewEnd));
    let yMin = Infinity, yMax = -Infinity;
    for (let i = i0; i <= i1; i++) {
      if (cs[i].low < yMin) yMin = cs[i].low;
      if (cs[i].high > yMax) yMax = cs[i].high;
    }
    if (dcState.refLevel != null && dcState.refLevel >= yMin * 0.99 && dcState.refLevel <= yMax * 1.01) {
      yMin = Math.min(yMin, dcState.refLevel);
      yMax = Math.max(yMax, dcState.refLevel);
    }
    if (!isFinite(yMin) || !isFinite(yMax) || yMax <= yMin) { yMin = 0; yMax = 1; }
    const yPad = (yMax - yMin) * 0.08;
    yMin -= yPad; yMax += yPad;
    const xOf = (idx) => pad.l + ((idx - dcState.viewStart) / vCount) * pW;
    const yOf = (p) => pad.t + ((yMax - p) / (yMax - yMin)) * pH;

    // Price grid
    ctx.strokeStyle = isLight ? "#eef1f6" : "#151f30";
    ctx.lineWidth = 1;
    ctx.font = "10.5px ui-monospace, monospace";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (let i = 0; i <= 5; i++) {
      const yy = Math.round(pad.t + (pH * i) / 5) + 0.5;
      const pv = yMax - ((yMax - yMin) * i) / 5;
      ctx.beginPath(); ctx.moveTo(pad.l, yy); ctx.lineTo(pad.l + pW, yy); ctx.stroke();
      ctx.fillStyle = isLight ? "#64748b" : "#8b9bb4";
      ctx.fillText(pv.toFixed(1), pad.l + pW + 6, yy);
    }

    // Psychological levels (bold & theme-aware)
    if (dcState.psych) {
      const span = yMax - yMin;
      const isLarge = dcState.symbol === "BANKNIFTY" || dcState.symbol === "SENSEX";
      let step = isLarge ? 500 : 100;
      let major = isLarge ? 1000 : 500;
      if (!isLarge) {
        if (span > 3500) { step = 1000; major = 2000; }
        else if (span > 1800) { step = 500; major = 1000; }
        else if (span < 180) { step = 50; major = 100; }
      } else {
        if (span > 12000) { step = 2000; major = 5000; }
        else if (span > 6000) { step = 1000; major = 2000; }
        else if (span < 450) { step = 100; major = 500; }
      }
      ctx.save();
      ctx.font = "bold 10px ui-monospace, monospace";
      ctx.textAlign = "left";
      ctx.textBaseline = "bottom";
      for (let lv = Math.ceil(yMin / step) * step; lv <= yMax; lv += step) {
        const y = Math.round(yOf(lv)) + 0.5;
        const isMaj = lv % major === 0;
        ctx.setLineDash(isMaj ? [7, 4] : [3, 4]);
        ctx.strokeStyle = isMaj
          ? (isLight ? "rgba(180, 83, 9, 0.90)" : "rgba(251, 191, 36, 0.88)")
          : (isLight ? "rgba(180, 83, 9, 0.48)" : "rgba(245, 158, 11, 0.50)");
        ctx.lineWidth = isMaj ? 1.7 : 1.1;
        ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(pad.l + pW, y); ctx.stroke();
        ctx.fillStyle = isMaj ? (isLight ? "#92400e" : "#fde047") : (isLight ? "rgba(146, 64, 14, 0.8)" : "rgba(252, 211, 77, 0.8)");
        ctx.fillText(lv.toLocaleString("en-IN"), pad.l + 6, y - 2);
      }
      ctx.restore();
    }

    // Day separators & X-axis labels
    let lastX = -999;
    ctx.save();
    ctx.font = "10px ui-monospace, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (let i = i0; i <= i1; i++) {
      const x = xOf(i);
      const isNewDay = i > 0 && cs[i].date !== cs[i - 1].date;
      if (isNewDay) {
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = isLight ? "#cbd5e1" : "#25334a";
        ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, pad.t + pH); ctx.stroke();
        ctx.setLineDash([]);
      }
      if ((isNewDay || x - lastX > 90) && x > pad.l + 24 && x < pad.l + pW - 24) {
        ctx.fillStyle = isLight ? "#475569" : "#94a3b8";
        ctx.fillText(isNewDay ? fmtShortExp(cs[i].date) : cs[i].time, x, pad.t + pH + 6);
        lastX = x;
      }
    }
    ctx.restore();

    // Candlesticks
    const bw = Math.max(1.5, Math.min(11, (pW / vCount) * 0.68));
    for (let i = i0; i <= i1; i++) {
      const c = cs[i], x = xOf(i);
      const up = c.close >= c.open;
      const col = up ? (isLight ? "#089981" : "#22c55e") : (isLight ? "#f23645" : "#ef4444");
      ctx.strokeStyle = col;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, yOf(c.high));
      ctx.lineTo(x, yOf(c.low));
      ctx.stroke();
      const yO = yOf(c.open), yC = yOf(c.close);
      ctx.fillStyle = col;
      ctx.fillRect(x - bw / 2, Math.min(yO, yC), bw, Math.max(1.5, Math.abs(yC - yO)));
    }

    // 09:25 reference line
    if (dcState.refEnabled && dcState.refLevel != null && dcState.refLevel >= yMin && dcState.refLevel <= yMax) {
      const ry = Math.round(yOf(dcState.refLevel)) + 0.5;
      ctx.save();
      ctx.strokeStyle = "#38bdf8";
      ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.moveTo(pad.l, ry); ctx.lineTo(pad.l + pW, ry); ctx.stroke();
      ctx.fillStyle = "#0284c7";
      ctx.fillRect(pad.l + pW + 2, ry - 9, pad.r - 4, 18);
      ctx.fillStyle = "#fff";
      ctx.font = "bold 9.5px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(`${dcState.refTime} ${dcState.refLevel.toFixed(0)}`, pad.l + pW + pad.r / 2, ry);
      ctx.restore();
    }

    // Last price pill
    const lc = cs[cs.length - 1];
    if (lc && lc.close >= yMin && lc.close <= yMax) {
      const ly = Math.round(yOf(lc.close)) + 0.5;
      const isUp = lc.close >= lc.open;
      ctx.fillStyle = isUp ? (isLight ? "#089981" : "#16a34a") : (isLight ? "#f23645" : "#ef4444");
      ctx.fillRect(pad.l + pW + 2, ly - 9, pad.r - 4, 18);
      ctx.fillStyle = "#fff";
      ctx.font = "bold 10px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(lc.close.toFixed(1), pad.l + pW + pad.r / 2, ly);
    }

    // Crosshair + OHLC readout
    const hIdx = dcState.hoverIdx >= 0 && dcState.hoverIdx < cs.length ? dcState.hoverIdx : cs.length - 1;
    const hc = cs[hIdx];
    if (hc) {
      if (dcState.hoverIdx >= 0) {
        const hx = Math.round(xOf(dcState.hoverIdx)) + 0.5;
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = isLight ? "#64748b" : "#94a3b8";
        ctx.beginPath(); ctx.moveTo(hx, pad.t); ctx.lineTo(hx, pad.t + pH); ctx.stroke();
        ctx.restore();
      }
      const chg = hc.close - hc.open;
      const pct = hc.open ? (chg / hc.open) * 100 : 0;
      const cls = chg >= 0 ? "up" : "down";
      const bar = $("dcOhlcBar");
      if (bar) {
        bar.innerHTML = `<strong>${dcState.symbol}</strong> (${dcState.tf}) • ${hc.date} ${hc.time} • O:${hc.open.toFixed(2)} H:${hc.high.toFixed(2)} L:${hc.low.toFixed(2)} C:${hc.close.toFixed(2)} <span class="${cls}">${chg >= 0 ? "+" : ""}${chg.toFixed(2)} (${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%)</span>`;
      }
    }
  }

  function wireDraftChartInteractions() {
    const c = $("draftChartCanvas");
    if (!c) return;
    let dragging = false, startX = 0, startVS = 0, startVE = 0, pinchD = null, pinchCnt = 0;
    const toIdx = (clientX) => {
      const rect = c.getBoundingClientRect();
      const pW = rect.width - 80;
      const frac = (clientX - rect.left - 8) / Math.max(1, pW);
      return Math.round(dcState.viewStart + frac * (dcState.viewEnd - dcState.viewStart));
    };
    c.addEventListener("wheel", (e) => {
      if (!dcState.candles.length) return;
      e.preventDefault();
      const cnt = dcState.viewEnd - dcState.viewStart;
      const next = Math.max(15, Math.min(dcState.candles.length + 10, cnt * (e.deltaY > 0 ? 1.15 : 0.87)));
      const mid = (dcState.viewStart + dcState.viewEnd) / 2;
      dcState.viewStart = mid - next / 2;
      dcState.viewEnd = mid + next / 2;
      renderDraftChart();
    }, { passive: false });
    c.addEventListener("mousedown", (e) => { dragging = true; startX = e.clientX; startVS = dcState.viewStart; startVE = dcState.viewEnd; });
    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const rect = c.getBoundingClientRect();
      const shift = ((e.clientX - startX) / Math.max(1, rect.width - 80)) * (startVE - startVS);
      dcState.viewStart = startVS - shift;
      dcState.viewEnd = startVE - shift;
      renderDraftChart();
    });
    window.addEventListener("mouseup", () => { dragging = false; });
    c.addEventListener("mousemove", (e) => { if (!dragging) { dcState.hoverIdx = toIdx(e.clientX); renderDraftChart(); } });
    c.addEventListener("mouseleave", () => { dcState.hoverIdx = -1; renderDraftChart(); });
    c.addEventListener("touchstart", (e) => {
      if (e.touches.length === 2) {
        pinchD = Math.hypot(e.touches[1].clientX - e.touches[0].clientX, e.touches[1].clientY - e.touches[0].clientY) || 1;
        pinchCnt = dcState.viewEnd - dcState.viewStart;
      } else if (e.touches.length === 1) {
        dragging = true; startX = e.touches[0].clientX; startVS = dcState.viewStart; startVE = dcState.viewEnd;
      }
    }, { passive: true });
    c.addEventListener("touchmove", (e) => {
      if (e.touches.length === 2 && pinchD) {
        e.preventDefault();
        const d = Math.hypot(e.touches[1].clientX - e.touches[0].clientX, e.touches[1].clientY - e.touches[0].clientY) || 1;
        const next = Math.max(15, Math.min(dcState.candles.length + 10, pinchCnt * (pinchD / d)));
        const mid = (dcState.viewStart + dcState.viewEnd) / 2;
        dcState.viewStart = mid - next / 2;
        dcState.viewEnd = mid + next / 2;
        renderDraftChart();
      } else if (e.touches.length === 1 && dragging) {
        e.preventDefault();
        const rect = c.getBoundingClientRect();
        const shift = ((e.touches[0].clientX - startX) / Math.max(1, rect.width - 80)) * (startVE - startVS);
        dcState.viewStart = startVS - shift;
        dcState.viewEnd = startVE - shift;
        dcState.hoverIdx = toIdx(e.touches[0].clientX);
        renderDraftChart();
      }
    }, { passive: false });
    c.addEventListener("touchend", () => { dragging = false; pinchD = null; });
  }

  // Bind UI FIRST so clicks work instantaneously, then hydrate state & live chains
  ensureStrategy();
  bindEvents();
  renderAll();
  (async () => {
    await loadState();
    renderAll();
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
