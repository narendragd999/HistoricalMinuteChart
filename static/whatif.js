/* MarketDesk • Standalone Option What-If Simulator (zero impact on existing pages) */
(() => {
  "use strict";

  const LOT_SIZES = { NIFTY: 65, BANKNIFTY: 30, FINNIFTY: 65, MIDCPNIFTY: 120, SENSEX: 20 };
  const STRIKE_STEPS = { NIFTY: 50, BANKNIFTY: 100, FINNIFTY: 50, MIDCPNIFTY: 25, SENSEX: 100 };
  const $ = (id) => document.getElementById(id);

  let chain = null;
  let candles = [];
  let legs = [];
  let uidCounter = 1;
  const uid = () => `wi_${uidCounter++}_${Date.now()}`;

  const fmt = (n, d = 2) => Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: d, maximumFractionDigits: d });
  const fmtSigned = (n, d = 0) => `${Number(n || 0) >= 0 ? "+" : "−"}₹${Math.abs(Number(n || 0)).toLocaleString("en-IN", { minimumFractionDigits: d, maximumFractionDigits: d })}`;

  // ---------- Black-Scholes ----------
  function normCdf(x) {
    const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
    const sign = x < 0 ? -1 : 1;
    const ax = Math.abs(x) / Math.sqrt(2);
    const t = 1 / (1 + p * ax);
    const y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-ax * ax);
    return 0.5 * (1 + sign * y);
  }
  function bsPrice(S, K, T, sigma, type) {
    if (T <= 1e-6 || sigma <= 0.001 || S <= 0 || K <= 0) {
      return type === "CE" ? Math.max(0, S - K) : Math.max(0, K - S);
    }
    const r = 0.065, sqT = Math.sqrt(T);
    const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqT);
    const d2 = d1 - sigma * sqT;
    return type === "CE"
      ? S * normCdf(d1) - K * Math.exp(-r * T) * normCdf(d2)
      : K * Math.exp(-r * T) * normCdf(-d2) - S * normCdf(-d1);
  }
  function yearsBetween(fromMs, expIso) {
    if (!expIso) return 1 / 365;
    const expMs = Date.parse(`${expIso}T15:30:00+05:30`);
    if (isNaN(expMs)) return 1 / 365;
    return Math.max(1 / (365 * 24 * 60), (expMs - fromMs) / (365 * 86400 * 1000));
  }
  function todayIstIso() {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  }
  function isHistoricalMode() {
    const d = $("wiDate")?.value || todayIstIso();
    return d < todayIstIso();
  }
  function nextExpiryForDate(sym, dateIso) {
    // Weekly expiry weekdays: Thu(4)=NIFTY/BANKNIFTY/SENSEX, Tue(2)=FINNIFTY, Mon(1)=MIDCPNIFTY
    const targetDow = sym === "FINNIFTY" ? 2 : sym === "MIDCPNIFTY" ? 1 : 4;
    const base = new Date(`${dateIso || todayIstIso()}T12:00:00+05:30`);
    if (isNaN(base.getTime())) return dateIso || todayIstIso();
    const diff = (targetDow - base.getDay() + 7) % 7;
    base.setDate(base.getDate() + diff);
    return base.toISOString().slice(0, 10);
  }
  function estimateRealizedIv(bars, targetDate) {
    const filtered = (bars || []).filter((c) => !targetDate || c.date <= targetDate);
    if (filtered.length < 10) return 13.5;
    const rets = [];
    for (let i = 1; i < filtered.length; i++) {
      // Skip overnight gaps (different date) so intraday volatility stays realistic
      if (filtered[i].date !== filtered[i - 1].date) continue;
      const p0 = Number(filtered[i - 1].close || 0);
      const p1 = Number(filtered[i].close || 0);
      if (p0 > 0 && p1 > 0) rets.push(Math.log(p1 / p0));
    }
    if (rets.length < 8) return 13.5;
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
    // ~75 5-min bars/day * 252 trading days
    const annPct = Math.sqrt(variance) * Math.sqrt(75 * 252) * 100;
    return Math.round(Math.min(45, Math.max(8, annPct)) * 2) / 2;
  }
  function syncModeUi(histMode) {
    const badge = $("wiModeBadge");
    if (badge) {
      badge.textContent = histMode ? "HISTORICAL BS" : "LIVE";
      badge.style.color = histMode ? "#f59e0b" : "#38bdf8";
      badge.style.borderColor = histMode ? "rgba(245,158,11,.45)" : "rgba(56,189,248,.35)";
      badge.style.background = histMode ? "rgba(245,158,11,.14)" : "rgba(56,189,248,.14)";
    }
    const expSel = $("wiExpiry");
    const histExp = $("wiHistExpiry");
    const ivWrap = $("wiBaseIvWrap");
    if (expSel) expSel.style.display = histMode ? "none" : "";
    if (histExp) histExp.style.display = histMode ? "" : "none";
    if (ivWrap) ivWrap.style.display = histMode ? "" : "none";
    const refBtn = $("wiRefreshBtn");
    if (refBtn) refBtn.textContent = histMode ? "↻ Reload Candles" : "↻ Refresh Live";
  }

  let wiManualBaseIv = false;
  let vixByDate = {};
  let vixLoaded = false;

  async function ensureVixHistory() {
    if (vixLoaded) return vixByDate;
    vixLoaded = true;
    try {
      const r = await fetch("/api/draft/vix-history").then((x) => x.json());
      if (r?.ok && r.byDate) vixByDate = r.byDate;
    } catch {}
    return vixByDate;
  }

  function lookupHistoricalVix(dateIso) {
    if (!dateIso || !vixByDate) return null;
    if (vixByDate[dateIso] > 0) return { date: dateIso, vix: Number(vixByDate[dateIso]) };
    const keys = Object.keys(vixByDate).filter((k) => k <= dateIso).sort();
    if (!keys.length) return null;
    const lastK = keys[keys.length - 1];
    return { date: lastK, vix: Number(vixByDate[lastK]) };
  }

  // ---------- Theme ----------
  function syncThemeIcon() {
    $("wiThemeBtn").textContent = document.documentElement.dataset.theme === "light" ? "🌙" : "☀";
  }
  $("wiThemeBtn")?.addEventListener("click", () => {
    const isL = document.documentElement.dataset.theme === "light";
    document.documentElement.dataset.theme = isL ? "" : "light";
    try { localStorage.setItem("hnse_theme", isL ? "dark" : "light"); } catch {}
    syncThemeIcon();
    drawSpotChart(null, null, 0);
  });
  syncThemeIcon();

  // ---------- Data Loading ----------
  function setStatus(msg) { $("wiStatus").textContent = msg; }

  async function loadChainAndCandles(resetPreset = false) {
    const sym = $("wiSymbol").value;
    const exp = $("wiExpiry").value || "";
    const dateVal = $("wiDate").value || todayIstIso();
    const histMode = isHistoricalMode();
    syncModeUi(histMode);
    setStatus(histMode ? `Loading ${sym} historical candles (${dateVal})…` : `Loading ${sym}…`);
    try {
      let cRes = null;
      let bRes = null;
      if (histMode) {
        bRes = await fetch(`/api/candles?symbol=${encodeURIComponent(sym)}&tf=5m&range=5D&end=${encodeURIComponent(dateVal)}`).then((r) => r.json());
      } else {
        [cRes, bRes] = await Promise.all([
          fetch(`/api/draft/chain?symbol=${encodeURIComponent(sym)}${exp ? `&expiry=${encodeURIComponent(exp)}` : ""}`).then((r) => r.json()).catch(() => null),
          fetch(`/api/candles?symbol=${encodeURIComponent(sym)}&tf=5m&range=5D&end=${encodeURIComponent(dateVal)}`).then((r) => r.json()),
        ]);
      }
      if (!histMode && cRes?.ok) {
        chain = cRes;
        const expSel = $("wiExpiry");
        const exps = cRes.expiries || [];
        if (expSel.options.length !== exps.length || (exps.length && expSel.options[0].value !== exps[0])) {
          expSel.innerHTML = exps.map((e) => `<option value="${e}">${e}</option>`).join("");
        }
        if (cRes.expiry) expSel.value = cRes.expiry;
      } else if (histMode) {
        chain = null;
        const histExpEl = $("wiHistExpiry");
        if (histExpEl && (!histExpEl.value || histExpEl.value < dateVal)) {
          histExpEl.value = nextExpiryForDate(sym, dateVal);
        }
        if (!$("wiExitTime").value) {
          $("wiExitTime").value = "15:25";
        }
      }
      candles = Array.isArray(bRes?.candles) ? bRes.candles : [];
      let vixHit = null;
      if (histMode) {
        await ensureVixHistory();
        vixHit = lookupHistoricalVix(dateVal);
        if (!wiManualBaseIv) {
          if (vixHit?.vix > 0) {
            if ($("wiBaseIv")) $("wiBaseIv").value = vixHit.vix.toFixed(1);
          } else if (candles.length) {
            const estIv = estimateRealizedIv(candles, dateVal);
            if ($("wiBaseIv")) $("wiBaseIv").value = estIv.toFixed(1);
          }
        }
      }
      if (resetPreset || !legs.length) {
        applyPreset("bull_put");
      } else {
        recompute();
      }
      syncFullChartFrame();
      if (histMode) {
        const eBar = getEntryCandle();
        const sSpot = Number(eBar?.close || (candles.length ? candles[candles.length - 1].close : 0));
        const vixTag = vixHit?.vix > 0 ? ` • Real VIX ${vixHit.vix.toFixed(1)}%` : "";
        setStatus(`Historical BS • ${dateVal} • Spot ₹${fmt(sSpot, 1)}${vixTag} • ${candles.length} candles`);
      } else {
        setStatus(`${sym} Spot ₹${fmt(chain?.spot || 0, 1)} • ${candles.length} candles`);
      }
    } catch (e) {
      setStatus(histMode ? "Failed to load historical candles" : "Failed to load live data");
    }
  }

  function findQuote(strike, type) {
    const rows = chain?.rows || [];
    const r = rows.find((x) => Number(x.strike) === Number(strike));
    if (!r) return { ltp: 0, iv: 14 };
    if (type === "CE") return { ltp: Number(r.ceLtp || 0), iv: Number(r.ceIv || 14) };
    return { ltp: Number(r.peLtp || 0), iv: Number(r.peIv || 14) };
  }

  function getEntryCandle() {
    const dateVal = $("wiDate").value || todayIstIso();
    const timeVal = ($("wiTime").value || "09:30").slice(0, 5);
    const dayBars = candles.filter((c) => c.date === dateVal);
    const pool = dayBars.length ? dayBars : candles;
    if (!pool.length) return null;
    return pool.find((c) => c.time >= timeVal) || pool[pool.length - 1];
  }

  function getExitCandle() {
    const rawExit = ($("wiExitTime")?.value || "").trim().slice(0, 5);
    if (!rawExit) return null; // null => Live Now
    const dateVal = $("wiDate").value || todayIstIso();
    const dayBars = candles.filter((c) => c.date === dateVal);
    const pool = dayBars.length ? dayBars : candles;
    if (!pool.length) return null;
    return pool.find((c) => c.time >= rawExit) || pool[pool.length - 1];
  }

  // ---------- Presets ----------
  function atmStrike() {
    const sym = $("wiSymbol").value;
    const step = STRIKE_STEPS[sym] || 50;
    const entrySpot = Number(getEntryCandle()?.close || 0);
    const s = isHistoricalMode()
      ? entrySpot
      : Number(chain?.atmStrike || chain?.spot || entrySpot || 0);
    return s > 0 ? Math.round(s / step) * step : 0;
  }
  function applyPreset(name) {
    const sym = $("wiSymbol").value;
    const step = STRIKE_STEPS[sym] || 50;
    const atm = atmStrike() || (sym === "SENSEX" ? 82000 : 25000);
    if (name === "bull_put") {
      legs = [
        { id: uid(), side: "SELL", strike: atm, type: "PE", lots: 1, override: "" },
        { id: uid(), side: "BUY", strike: atm - step * 4, type: "PE", lots: 1, override: "" },
      ];
    } else if (name === "bear_call") {
      legs = [
        { id: uid(), side: "SELL", strike: atm, type: "CE", lots: 1, override: "" },
        { id: uid(), side: "BUY", strike: atm + step * 4, type: "CE", lots: 1, override: "" },
      ];
    } else {
      legs = [
        { id: uid(), side: "SELL", strike: atm, type: "CE", lots: 1, override: "" },
        { id: uid(), side: "SELL", strike: atm, type: "PE", lots: 1, override: "" },
      ];
    }
    recompute();
  }

  // ---------- Core What-If Attribution ----------
  function recompute() {
    const sym = $("wiSymbol").value;
    const lotSize = LOT_SIZES[sym] || 50;
    const histMode = isHistoricalMode();
    syncModeUi(histMode);
    const exp = histMode
      ? ($("wiHistExpiry")?.value || nextExpiryForDate(sym, $("wiDate").value || todayIstIso()))
      : ($("wiExpiry").value || "");
    const baseIvPct = Math.max(3, Number($("wiBaseIv")?.value || 13.5));
    const ivShock = Number($("wiIvShock").value || 0);
    const liveSpot = histMode ? 0 : Number(chain?.spot || 0);
    const entryBar = getEntryCandle();
    const exitBar = getExitCandle();
    const isCustomExit = Boolean(exitBar) || histMode;
    const entrySpot = Number(entryBar?.close || liveSpot || 0);
    const lastHistSpot = candles.length ? Number(candles[candles.length - 1].close || 0) : entrySpot;
    const exitSpot = exitBar ? Number(exitBar.close || lastHistSpot) : (histMode ? lastHistSpot : liveSpot);
    const entryDate = entryBar?.date || $("wiDate").value || todayIstIso();
    const entryTime = entryBar?.time || ($("wiTime").value || "09:30").slice(0, 5);
    const entryMs = Date.parse(`${entryDate}T${entryTime}:00+05:30`);
    const nowMs = Date.now();
    const exitDate = exitBar ? (exitBar.date || entryDate) : entryDate;
    const exitTime = exitBar ? exitBar.time : (histMode ? (candles[candles.length - 1]?.time || "15:25") : "Now");
    const exitMs = isCustomExit ? Date.parse(`${exitDate}T${exitTime}:00+05:30`) : nowMs;
    const elapsedHrs = (!isNaN(entryMs) && !isNaN(exitMs)) ? Math.max(0, (exitMs - entryMs) / 3600000) : 0;

    const T_entry = yearsBetween(!isNaN(entryMs) ? entryMs : nowMs, exp);
    const T_exit = yearsBetween(!isNaN(exitMs) ? exitMs : nowMs, exp);

    const exitHdr = $("wiExitColHdr");
    if (exitHdr) exitHdr.textContent = isCustomExit ? `Est. Exit @ ${exitTime}` : "Live LTP";

    // Spot KPI
    const dSpot = exitSpot - entrySpot;
    $("kpiSpotMove").textContent = `${fmt(entrySpot, 0)} → ${fmt(exitSpot, 0)}`;
    $("kpiSpotSub").textContent = `${dSpot >= 0 ? "+" : ""}${dSpot.toFixed(1)} pts • ${entryTime} → ${exitTime}`;
    $("kpiElapsed").textContent = `Held: ${elapsedHrs.toFixed(1)}h (θ included${histMode ? " • BS" : ""})`;

    let totDeltaPnl = 0, totThetaPnl = 0, totVegaPnl = 0, totNetPnl = 0;
    const payoffLegs = [];
    const tbody = $("wiLegsBody");

    tbody.innerHTML = legs.map((l) => {
      const enabled = l.enabled !== false;
      const q = histMode ? { ltp: 0, iv: baseIvPct } : findQuote(l.strike, l.type);
      const sigmaEntry = histMode
        ? Math.max(0.03, baseIvPct / 100)
        : Math.max(0.03, (q.iv > 0 ? q.iv : 14) / 100 - ivShock / 100);
      const sigmaNow = histMode
        ? Math.max(0.03, (baseIvPct + ivShock) / 100)
        : Math.max(0.03, (q.iv > 0 ? q.iv : 14) / 100);
      const qty = (l.side === "BUY" ? 1 : -1) * Math.max(1, Number(l.lots || 1)) * lotSize;

      // Morning BS premium at missed entry
      const bsEntry = Math.max(0.05, bsPrice(entrySpot, Number(l.strike), T_entry, sigmaEntry, l.type));
      // Pure spot move (holding time & IV constant at entry)
      const bsSpotOnly = Math.max(0.05, bsPrice(exitSpot, Number(l.strike), T_entry, sigmaEntry, l.type));
      // Spot + Theta decay (holding IV constant at entry)
      const bsSpotTheta = Math.max(0.05, bsPrice(exitSpot, Number(l.strike), T_exit, sigmaEntry, l.type));
      // Spot + Theta + IV shock
      const bsFullExit = Math.max(0.05, bsPrice(exitSpot, Number(l.strike), T_exit, sigmaNow, l.type));

      const hasOverride = l.override !== "" && Number(l.override) > 0;
      const entryPx = hasOverride ? Number(l.override) : bsEntry;
      const exitPx = isCustomExit ? bsFullExit : (q.ltp > 0 ? q.ltp : bsFullExit);

      const spotPnl = (bsSpotOnly - bsEntry) * qty;
      const thetaPnl = (bsSpotTheta - bsSpotOnly) * qty;
      const vegaPnl = (bsFullExit - bsSpotTheta) * qty;
      const netPnl = (exitPx - entryPx) * qty;

      if (enabled) {
        totDeltaPnl += spotPnl;
        totThetaPnl += thetaPnl;
        totVegaPnl += vegaPnl;
        totNetPnl += netPnl;
        payoffLegs.push({ strike: Number(l.strike), type: l.type, qty, entryPx, sigma: sigmaNow });
      }

      const sideCls = l.side === "SELL" ? "s" : "b";
      return `<tr data-id="${l.id}" class="${enabled ? "" : "wi-disabled"}">
        <td>
          <input type="checkbox" class="wi-chk" data-act="toggle" ${enabled ? "checked" : ""} title="${enabled ? "Disable leg (e.g. view unhedged)" : "Enable leg"}" />
          <span class="wi-bs ${sideCls}" data-act="side" title="Click to toggle BUY/SELL">${l.side === "SELL" ? "S" : "B"}</span>
          <input type="number" class="wi-inp wi-inp-sm" data-act="strike" step="${STRIKE_STEPS[sym] || 50}" value="${l.strike}" />
        </td>
        <td>
          <select class="wi-sel" style="width:66px;padding:4px 5px;font-size:12px;" data-act="type">
            <option value="CE" ${l.type === "CE" ? "selected" : ""}>CE</option>
            <option value="PE" ${l.type === "PE" ? "selected" : ""}>PE</option>
          </select>
        </td>
        <td class="num"><input type="number" class="wi-inp" style="width:54px;padding:4px 5px;font-size:12px;text-align:right;" min="1" data-act="lots" value="${l.lots}" /></td>
        <td class="num"><strong>₹${fmt(bsEntry, 2)}</strong><div class="wi-sub">IV ${(sigmaEntry * 100).toFixed(1)}%</div></td>
        <td class="num"><input type="number" class="wi-inp wi-inp-sm" style="text-align:right;" step="0.05" placeholder="auto" data-act="override" value="${l.override}" /></td>
        <td class="num"><strong>₹${fmt(exitPx, 2)}</strong><div class="wi-sub">${isCustomExit ? `BS @ ${exitTime}` : `IV ${(sigmaNow * 100).toFixed(1)}%`}</div></td>
        <td class="num ${spotPnl >= 0 ? "up" : "dn"}">${fmtSigned(spotPnl, 0)}</td>
        <td class="num ${thetaPnl >= 0 ? "up" : "dn"}">${fmtSigned(thetaPnl, 0)}</td>
        <td class="num ${netPnl >= 0 ? "up" : "dn"}"><strong>${fmtSigned(netPnl, 0)}</strong></td>
        <td class="num"><button class="wi-btn sm" data-act="del">×</button></td>
      </tr>`;
    }).join("");

    const setKpi = (id, val) => {
      const el = $(id);
      el.textContent = fmtSigned(val, 0);
      el.className = val > 0.5 ? "up" : val < -0.5 ? "dn" : "";
    };
    setKpi("kpiNetPnl", totNetPnl);
    setKpi("kpiDeltaPnl", totDeltaPnl);
    setKpi("kpiThetaPnl", totThetaPnl);
    setKpi("kpiVegaPnl", totVegaPnl);

    tbody.querySelectorAll("tr").forEach((tr) => {
      const leg = legs.find((x) => x.id === tr.dataset.id);
      if (!leg) return;
      tr.querySelector("[data-act=toggle]")?.addEventListener("change", (e) => { leg.enabled = e.target.checked; recompute(); });
      tr.querySelector("[data-act=side]")?.addEventListener("click", () => { leg.side = leg.side === "SELL" ? "BUY" : "SELL"; recompute(); });
      tr.querySelector("[data-act=strike]")?.addEventListener("change", (e) => { leg.strike = Number(e.target.value || leg.strike); recompute(); });
      tr.querySelector("[data-act=type]")?.addEventListener("change", (e) => { leg.type = e.target.value; recompute(); });
      tr.querySelector("[data-act=lots]")?.addEventListener("change", (e) => { leg.lots = Math.max(1, Number(e.target.value || 1)); recompute(); });
      tr.querySelector("[data-act=override]")?.addEventListener("change", (e) => { leg.override = e.target.value.trim(); recompute(); });
      tr.querySelector("[data-act=del]")?.addEventListener("click", () => { legs = legs.filter((x) => x.id !== leg.id); recompute(); });
    });

    drawPayoffChart(payoffLegs, entrySpot, exitSpot, T_exit);
    drawSpotChart(entryBar, exitBar, exitSpot);
    pushMarkersToChartFrame();
  }

  function drawPayoffChart(pLegs, entrySpot, exitSpot, T_exit) {
    const cv = $("wiPayoffCanvas");
    if (!cv) return;
    const rect = cv.parentElement?.getBoundingClientRect();
    const W = Math.max(260, Math.floor(rect?.width || 600));
    const H = Math.max(160, Math.floor(rect?.height || 210));
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== W * dpr || cv.height !== H * dpr) {
      cv.width = W * dpr;
      cv.height = H * dpr;
    }
    const ctx = cv.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const isLight = document.documentElement.dataset.theme === "light";
    ctx.fillStyle = isLight ? "#f8fafc" : "#0b1019";
    ctx.fillRect(0, 0, W, H);

    if (!pLegs.length || !(entrySpot > 0)) {
      $("wiMaxProfit").textContent = "—";
      $("wiMaxLoss").textContent = "—";
      $("wiBreakeven").textContent = "—";
      ctx.fillStyle = isLight ? "#64748b" : "#94a3b8";
      ctx.font = "12px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("Enable at least one leg to view Payoff Curve", W / 2, H / 2);
      return;
    }

    const strikes = pLegs.map((l) => l.strike).filter((s) => s > 0);
    const center = exitSpot > 0 ? exitSpot : entrySpot;
    const span = Math.max(center * 0.04, (Math.max(...strikes) - Math.min(...strikes)) * 1.4, 400);
    const sMin = Math.floor((Math.min(center, ...strikes) - span * 0.45) / 50) * 50;
    const sMax = Math.ceil((Math.max(center, ...strikes) + span * 0.45) / 50) * 50;
    const N = 120;
    const xs = [], expYs = [], curYs = [];
    for (let i = 0; i <= N; i++) {
      const s = sMin + ((sMax - sMin) * i) / N;
      xs.push(s);
      let ep = 0, cp = 0;
      for (const l of pLegs) {
        const intrinsic = l.type === "CE" ? Math.max(0, s - l.strike) : Math.max(0, l.strike - s);
        ep += (intrinsic - l.entryPx) * l.qty;
        const theo = Math.max(0.05, bsPrice(s, l.strike, T_exit, l.sigma, l.type));
        cp += (theo - l.entryPx) * l.qty;
      }
      expYs.push(ep);
      curYs.push(cp);
    }

    // Net slope at far tails detects unlimited risk/reward
    const netCallQty = pLegs.filter((l) => l.type === "CE").reduce((a, l) => a + l.qty, 0);
    const netPutQty = pLegs.filter((l) => l.type === "PE").reduce((a, l) => a + l.qty, 0);
    const rawMax = Math.max(...expYs);
    const rawMin = Math.min(...expYs);
    const unlimProfit = netCallQty > 0;
    const unlimLoss = netCallQty < 0 || netPutQty < 0;
    $("wiMaxProfit").textContent = unlimProfit ? "Unlimited" : fmtSigned(rawMax, 0);
    $("wiMaxLoss").textContent = unlimLoss ? "Unlimited" : fmtSigned(rawMin, 0);

    const bes = [];
    for (let i = 1; i <= N; i++) {
      if ((expYs[i - 1] <= 0 && expYs[i] > 0) || (expYs[i - 1] >= 0 && expYs[i] < 0)) {
        const t = Math.abs(expYs[i - 1]) / (Math.abs(expYs[i - 1]) + Math.abs(expYs[i]) || 1);
        bes.push(Math.round(xs[i - 1] + (xs[i] - xs[i - 1]) * t));
      }
    }
    $("wiBreakeven").textContent = bes.length ? bes.map((b) => b.toLocaleString("en-IN")).join(" / ") : "—";

    const yMax = Math.max(1000, ...expYs, ...curYs) * 1.12;
    const yMin = Math.min(-1000, ...expYs, ...curYs) * 1.12;
    const pad = { l: 58, r: 16, t: 14, b: 24 };
    const pW = W - pad.l - pad.r;
    const pH = H - pad.t - pad.b;
    const toX = (s) => pad.l + ((s - sMin) / (sMax - sMin || 1)) * pW;
    const toY = (v) => pad.t + (1 - (v - yMin) / (yMax - yMin || 1)) * pH;
    const y0 = toY(0);

    // Grid & zero line
    ctx.strokeStyle = isLight ? "rgba(100,116,139,0.2)" : "rgba(148,163,184,0.14)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.l, y0);
    ctx.lineTo(W - pad.r, y0);
    ctx.stroke();

    // Expiry curve filled profit/loss regions
    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.l, pad.t, pW, Math.max(0, y0 - pad.t));
    ctx.clip();
    ctx.beginPath();
    ctx.moveTo(toX(xs[0]), y0);
    xs.forEach((s, i) => ctx.lineTo(toX(s), toY(expYs[i])));
    ctx.lineTo(toX(xs[N]), y0);
    ctx.closePath();
    ctx.fillStyle = "rgba(34,197,94,0.18)";
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.l, y0, pW, Math.max(0, pad.t + pH - y0));
    ctx.clip();
    ctx.beginPath();
    ctx.moveTo(toX(xs[0]), y0);
    xs.forEach((s, i) => ctx.lineTo(toX(s), toY(expYs[i])));
    ctx.lineTo(toX(xs[N]), y0);
    ctx.closePath();
    ctx.fillStyle = "rgba(239,68,68,0.18)";
    ctx.fill();
    ctx.restore();

    // Expiry stroke
    ctx.beginPath();
    xs.forEach((s, i) => (i ? ctx.lineTo(toX(s), toY(expYs[i])) : ctx.moveTo(toX(s), toY(expYs[i]))));
    ctx.strokeStyle = isLight ? "#0f172a" : "#e2e8f0";
    ctx.lineWidth = 2;
    ctx.stroke();

    // Exit T+0 dashed stroke
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    xs.forEach((s, i) => (i ? ctx.lineTo(toX(s), toY(curYs[i])) : ctx.moveTo(toX(s), toY(curYs[i]))));
    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 1.6;
    ctx.stroke();
    ctx.restore();

    // Exit Spot vertical marker
    if (exitSpot >= sMin && exitSpot <= sMax) {
      const sx = toX(exitSpot);
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = "#f59e0b";
      ctx.beginPath();
      ctx.moveTo(sx, pad.t);
      ctx.lineTo(sx, pad.t + pH);
      ctx.stroke();
      ctx.restore();
      ctx.fillStyle = "#f59e0b";
      ctx.font = "bold 10px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.fillText(`Spot ${Math.round(exitSpot)}`, sx, pad.t + 10);
    }

    // Y labels
    ctx.fillStyle = isLight ? "#475569" : "#94a3b8";
    ctx.font = "10px ui-monospace, monospace";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    [yMax / 1.12, 0, yMin / 1.12].forEach((v) => {
      ctx.fillText(fmtSigned(v, 0).replace("₹", ""), pad.l - 6, toY(v));
    });

    // X labels
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    [sMin, Math.round((sMin + sMax) / 2), sMax].forEach((s) => {
      ctx.fillText(s.toLocaleString("en-IN"), toX(s), pad.t + pH + 6);
    });
  }

  let wiChartState = { pool: [], pad: { l: 10, r: 68, t: 22, b: 24 }, pW: 1, pH: 1, W: 1, H: 1, entryIdx: -1, exitIdx: -1 };
  let wiDragTarget = null; // "entry" | "exit" | null
  let wiClickStep = 0; // 0 => next click sets entry, 1 => next click sets exit
  let wiHoverIdx = -1;
  let wiChartMode = "candles"; // "candles" | "line"
  let wiViewTab = "full"; // "full" (complete index.html iframe) | "marker" (quick click/drag canvas)
  let wiLastFrameUrl = "";

  let wiPickTarget = "entry"; // "entry" | "exit"

  function pushMarkersToChartFrame() {
    const frame = $("wiFullChartFrame");
    if (!frame || !frame.contentWindow) return;
    const entryBar = getEntryCandle();
    const exitBar = getExitCandle();
    frame.contentWindow.postMessage({
      type: "hnse_whatif_markers",
      entry: entryBar ? { date: entryBar.date, time: entryBar.time, price: entryBar.close } : null,
      exit: exitBar ? { date: exitBar.date, time: exitBar.time, price: exitBar.close } : null,
    }, "*");
  }

  function syncPickBtns() {
    $("wiPickEntryBtn")?.classList.toggle("active", wiPickTarget === "entry");
    $("wiPickExitBtn")?.classList.toggle("active", wiPickTarget === "exit");
    const hint = $("wiPickHint");
    if (hint) {
      hint.innerHTML = wiPickTarget === "entry"
        ? `Next click on chart sets <strong style="color:#f59e0b;">ENTRY</strong> candle`
        : `Next click on chart sets <strong style="color:#38bdf8;">EXIT</strong> candle`;
    }
  }

  function syncFullChartFrame() {
    const sym = $("wiSymbol").value || "SENSEX";
    const dateVal = $("wiDate").value || todayIstIso();
    const url = `index.html?symbol=${encodeURIComponent(sym)}&tf=5m&date=${encodeURIComponent(dateVal)}&whatif=1`;
    const link = $("wiOpenFullTabBtn");
    if (link) link.href = `index.html?symbol=${encodeURIComponent(sym)}&tf=5m&date=${encodeURIComponent(dateVal)}`;
    const frame = $("wiFullChartFrame");
    if (frame && url !== wiLastFrameUrl) {
      wiLastFrameUrl = url;
      frame.src = url;
    } else {
      pushMarkersToChartFrame();
    }
  }

  function wiIdxFromClientX(clientX) {
    const canvas = $("wiChartCanvas");
    if (!canvas || wiChartState.pool.length < 2) return -1;
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const frac = Math.max(0, Math.min(1, (x - wiChartState.pad.l) / Math.max(1, wiChartState.pW)));
    return Math.round(frac * (wiChartState.pool.length - 1));
  }

  function applyChartMarker(which, idx) {
    const bar = wiChartState.pool[idx];
    if (!bar) return;
    if (which === "entry") {
      $("wiTime").value = bar.time;
      document.querySelectorAll(".wi-slot").forEach((b) => b.classList.toggle("active", b.dataset.t === bar.time));
    } else {
      $("wiExitTime").value = bar.time;
      syncExitSlots();
    }
    recompute();
  }

  function drawSpotChart(entryBar, exitBar, exitSpot) {
    const canvas = $("wiChartCanvas");
    if (!canvas) return;
    const dateVal = $("wiDate").value || todayIstIso();
    const dayBars = candles.filter((c) => c.date === dateVal);
    const pool = dayBars.length ? dayBars : candles.slice(-80);
    if (pool.length < 2) { $("wiChartMeta").textContent = "No intraday bars for selected date"; wiChartState.pool = []; return; }
    const rect = canvas.parentElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    const W = rect.width, H = rect.height;
    const isLight = document.documentElement.dataset.theme === "light";
    ctx.clearRect(0, 0, W, H);
    const pad = { l: 10, r: 68, t: 22, b: 24 };
    const pW = W - pad.l - pad.r, pH = H - pad.t - pad.b;
    let yMin = Infinity, yMax = -Infinity;
    for (const c of pool) { if (c.low < yMin) yMin = c.low; if (c.high > yMax) yMax = c.high; }
    const yPad = Math.max(1, (yMax - yMin) * 0.08);
    yMin -= yPad; yMax += yPad;
    const n = pool.length;
    const slotW = pW / Math.max(1, n);
    const xOf = (i) => wiChartMode === "candles" ? pad.l + slotW * i + slotW / 2 : pad.l + (i / Math.max(1, n - 1)) * pW;
    const yOf = (v) => pad.t + ((yMax - v) / Math.max(1e-6, yMax - yMin)) * pH;

    const entryIdx = entryBar ? pool.findIndex((c) => c.date === entryBar.date && c.time === entryBar.time) : -1;
    const exitIdx = exitBar ? pool.findIndex((c) => c.date === exitBar.date && c.time === exitBar.time) : -1;
    wiChartState = { pool, pad, pW, pH, W, H, entryIdx, exitIdx };

    // Grid
    ctx.strokeStyle = isLight ? "#e2e8f0" : "#1e293b";
    ctx.font = "10.5px ui-monospace, monospace";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (let i = 0; i <= 5; i++) {
      const yy = Math.round(pad.t + (pH * i) / 5) + 0.5;
      const val = yMax - ((yMax - yMin) * i) / 5;
      ctx.beginPath(); ctx.moveTo(pad.l, yy); ctx.lineTo(W - pad.r, yy); ctx.stroke();
      ctx.fillStyle = isLight ? "#64748b" : "#94a3b8";
      ctx.fillText(val.toFixed(1), W - pad.r + 6, yy);
    }

    // Highlight active window between Entry and Exit
    if (entryIdx >= 0) {
      const endI = exitIdx >= 0 ? exitIdx : n - 1;
      const x1 = xOf(Math.min(entryIdx, endI));
      const x2 = xOf(Math.max(entryIdx, endI));
      ctx.fillStyle = isLight ? "rgba(59,130,246,0.08)" : "rgba(56,189,248,0.07)";
      ctx.fillRect(x1, pad.t, Math.max(2, x2 - x1), pH);
    }

    // Candlesticks or Line
    if (wiChartMode === "candles") {
      const bodyW = Math.max(2, Math.min(12, slotW * 0.65));
      pool.forEach((c, i) => {
        const cx = xOf(i);
        const bull = c.close >= c.open;
        const col = bull ? "#22c55e" : "#ef4444";
        ctx.strokeStyle = col;
        ctx.lineWidth = 1.2;
        ctx.beginPath(); ctx.moveTo(cx, yOf(c.high)); ctx.lineTo(cx, yOf(c.low)); ctx.stroke();
        const yTop = yOf(Math.max(c.open, c.close));
        const yBot = yOf(Math.min(c.open, c.close));
        ctx.fillStyle = col;
        ctx.fillRect(cx - bodyW / 2, yTop, bodyW, Math.max(1.5, yBot - yTop));
      });
    } else {
      const up = pool[n - 1].close >= pool[0].open;
      ctx.beginPath();
      pool.forEach((c, i) => i ? ctx.lineTo(xOf(i), yOf(c.close)) : ctx.moveTo(xOf(i), yOf(c.close)));
      ctx.strokeStyle = up ? "#22c55e" : "#ef4444";
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    // Hover vertical guide + OHLC readout
    if (wiHoverIdx >= 0 && wiHoverIdx < n && !wiDragTarget) {
      const hb = pool[wiHoverIdx];
      const hx = xOf(wiHoverIdx);
      ctx.save();
      ctx.setLineDash([2, 3]);
      ctx.strokeStyle = isLight ? "rgba(15,23,42,0.3)" : "rgba(148,163,184,0.35)";
      ctx.beginPath(); ctx.moveTo(hx, pad.t); ctx.lineTo(hx, pad.t + pH); ctx.stroke();
      ctx.restore();
      ctx.fillStyle = isLight ? "#334155" : "#cbd5e1";
      ctx.font = "10.5px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.fillText(`${hb.time}  O:${hb.open.toFixed(0)} H:${hb.high.toFixed(0)} L:${hb.low.toFixed(0)} C:${hb.close.toFixed(0)}`, Math.max(pad.l + 120, Math.min(W - pad.r - 120, hx)), pad.t - 4);
    }

    // Entry marker (amber)
    if (entryIdx >= 0) {
      const ex = xOf(entryIdx), ey = yOf(pool[entryIdx].close);
      ctx.save();
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = "#f59e0b";
      ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.moveTo(ex, pad.t); ctx.lineTo(ex, pad.t + pH); ctx.stroke();
      ctx.restore();
      ctx.fillStyle = "#f59e0b";
      ctx.beginPath(); ctx.arc(ex, ey, 5.5, 0, Math.PI * 2); ctx.fill();
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillText(`Entry ${pool[entryIdx].time}`, Math.max(pad.l + 34, Math.min(W - pad.r - 34, ex)), pad.t + 3);
    }

    // Exit marker (cyan)
    if (exitIdx >= 0) {
      const xx = xOf(exitIdx), xy = yOf(pool[exitIdx].close);
      ctx.save();
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = "#38bdf8";
      ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.moveTo(xx, pad.t); ctx.lineTo(xx, pad.t + pH); ctx.stroke();
      ctx.restore();
      ctx.fillStyle = "#38bdf8";
      ctx.beginPath(); ctx.arc(xx, xy, 5.5, 0, Math.PI * 2); ctx.fill();
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillText(`Exit ${pool[exitIdx].time}`, Math.max(pad.l + 34, Math.min(W - pad.r - 34, xx)), pad.t + 16);
    }

    if (entryBar) {
      $("wiChartMeta").textContent = `${dateVal} • Entry ${entryBar.time} @ ₹${fmt(entryBar.close, 1)} → ${exitBar ? `Exit ${exitBar.time}` : "Live"} ₹${fmt(exitSpot, 1)}`;
    }

    ctx.fillStyle = isLight ? "#475569" : "#94a3b8";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.fillText(pool[0].time, pad.l + 20, pad.t + pH + 5);
    ctx.fillText(pool[pool.length - 1].time, W - pad.r - 20, pad.t + pH + 5);
  }

  // ---------- Wire Events ----------
  $("wiDate").value = todayIstIso();
  $("wiSymbol").addEventListener("change", () => { $("wiExpiry").innerHTML = ""; $("wiHistExpiry").value = ""; wiManualBaseIv = false; loadChainAndCandles(true); });
  $("wiExpiry").addEventListener("change", () => loadChainAndCandles(false));
  $("wiHistExpiry")?.addEventListener("change", recompute);
  $("wiDate").addEventListener("change", () => {
    wiManualBaseIv = false;
    const d = $("wiDate").value || todayIstIso();
    if (d < todayIstIso()) {
      $("wiHistExpiry").value = nextExpiryForDate($("wiSymbol").value, d);
      if (!$("wiExitTime").value) $("wiExitTime").value = "15:25";
    }
    loadChainAndCandles(true);
  });
  $("wiBaseIv")?.addEventListener("input", () => { wiManualBaseIv = true; recompute(); });
  $("wiAutoIvBtn")?.addEventListener("click", async () => {
    wiManualBaseIv = false;
    await ensureVixHistory();
    const d = $("wiDate").value;
    const hit = lookupHistoricalVix(d);
    const est = hit?.vix > 0 ? hit.vix : estimateRealizedIv(candles, d);
    if ($("wiBaseIv")) $("wiBaseIv").value = est.toFixed(1);
    setStatus(hit?.vix > 0 ? `Historical IV set to real India VIX (${hit.vix.toFixed(1)}% on ${hit.date})` : `Historical IV set to 5m realized vol (${est.toFixed(1)}%)`);
    recompute();
  });
  $("wiTime").addEventListener("change", () => {
    const t = ($("wiTime").value || "").slice(0, 5);
    document.querySelectorAll(".wi-slot").forEach((b) => b.classList.toggle("active", b.dataset.t === t));
    recompute();
  });
  function syncExitSlots() {
    const et = ($("wiExitTime")?.value || "").trim().slice(0, 5);
    document.querySelectorAll(".wi-exit-slot").forEach((b) => {
      b.classList.toggle("active", (b.dataset.et || "") === et);
    });
  }
  $("wiExitTime").addEventListener("change", () => { syncExitSlots(); recompute(); });
  $("wiExitLiveBtn").addEventListener("click", () => { $("wiExitTime").value = ""; syncExitSlots(); recompute(); });
  document.querySelectorAll(".wi-exit-slot").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("wiExitTime").value = btn.dataset.et || "";
      syncExitSlots();
      recompute();
    });
  });
  syncExitSlots();
  $("wiIvShock").addEventListener("input", recompute);
  document.querySelectorAll(".wi-slot").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("wiTime").value = btn.dataset.t;
      document.querySelectorAll(".wi-slot").forEach((b) => b.classList.toggle("active", b === btn));
      recompute();
    });
  });
  $("wiPresetShortPe").addEventListener("click", () => applyPreset("bull_put"));
  $("wiPresetShortCe").addEventListener("click", () => applyPreset("bear_call"));
  $("wiPresetStraddle").addEventListener("click", () => applyPreset("straddle"));
  $("wiAddLegBtn").addEventListener("click", () => {
    legs.push({ id: uid(), side: "SELL", strike: atmStrike() || 82000, type: "PE", lots: 1, override: "" });
    recompute();
  });
  $("wiRefreshBtn").addEventListener("click", () => loadChainAndCandles(false));
  $("wiTabFullBtn")?.addEventListener("click", () => {
    wiViewTab = "full";
    $("wiTabFullBtn").classList.add("active");
    $("wiTabMarkerBtn")?.classList.remove("active");
    $("wiFullWrap").style.display = "block";
    $("wiCanvasBox").style.display = "none";
    $("wiMarkerControls").style.display = "none";
    syncFullChartFrame();
  });
  $("wiTabMarkerBtn")?.addEventListener("click", () => {
    wiViewTab = "marker";
    $("wiTabMarkerBtn").classList.add("active");
    $("wiTabFullBtn")?.classList.remove("active");
    $("wiFullWrap").style.display = "none";
    $("wiCanvasBox").style.display = "block";
    $("wiMarkerControls").style.display = "inline-flex";
    drawSpotChart(getEntryCandle(), getExitCandle(), Number(chain?.spot || 0));
  });
  $("wiModeCandlesBtn")?.addEventListener("click", () => {
    wiChartMode = "candles";
    $("wiModeCandlesBtn").classList.add("active");
    $("wiModeLineBtn")?.classList.remove("active");
    drawSpotChart(getEntryCandle(), getExitCandle(), Number(chain?.spot || 0));
  });
  $("wiModeLineBtn")?.addEventListener("click", () => {
    wiChartMode = "line";
    $("wiModeLineBtn").classList.add("active");
    $("wiModeCandlesBtn")?.classList.remove("active");
    drawSpotChart(getEntryCandle(), getExitCandle(), Number(chain?.spot || 0));
  });
  $("wiPickEntryBtn")?.addEventListener("click", () => { wiPickTarget = "entry"; syncPickBtns(); });
  $("wiPickExitBtn")?.addEventListener("click", () => { wiPickTarget = "exit"; syncPickBtns(); });
  syncPickBtns();

  window.addEventListener("message", (ev) => {
    const d = ev.data;
    if (!d) return;
    if (d.type === "hnse_whatif_ready") {
      pushMarkersToChartFrame();
      return;
    }
    if (d.type === "hnse_whatif_pick" && d.time) {
      if (d.date && d.date !== $("wiDate").value) {
        $("wiDate").value = d.date;
      }
      if (wiPickTarget === "entry") {
        $("wiTime").value = d.time.slice(0, 5);
        document.querySelectorAll(".wi-slot").forEach((b) => b.classList.toggle("active", b.dataset.t === d.time.slice(0, 5)));
        wiPickTarget = "exit";
      } else {
        $("wiExitTime").value = d.time.slice(0, 5);
        syncExitSlots();
        wiPickTarget = "entry";
      }
      syncPickBtns();
      recompute();
    }
  });

  $("wiExpandBtn")?.addEventListener("click", () => {
    const target = $("wiFullWrap");
    if (!target) return;
    const isBig = target.style.height === "92vh";
    target.style.height = isBig ? "78vh" : "92vh";
    $("wiExpandBtn").textContent = isBig ? "⛶ Expand" : "🗗 Normal";
    target.scrollIntoView({ behavior: "smooth", block: "start" });
  });
  window.addEventListener("resize", () => {
    recompute();
  });

  // Interactive chart marking: click 1=Entry, click 2=Exit; drag either marker smoothly
  const wiCanvas = $("wiChartCanvas");
  if (wiCanvas) {
    let didDrag = false;
    const hitMarker = (clientX) => {
      const idx = wiIdxFromClientX(clientX);
      if (idx < 0) return null;
      const distE = wiChartState.entryIdx >= 0 ? Math.abs(idx - wiChartState.entryIdx) : 999;
      const distX = wiChartState.exitIdx >= 0 ? Math.abs(idx - wiChartState.exitIdx) : 999;
      if (distE <= 2 && distE <= distX) return "entry";
      if (distX <= 2) return "exit";
      return null;
    };
    wiCanvas.addEventListener("mousedown", (e) => {
      didDrag = false;
      wiDragTarget = hitMarker(e.clientX);
      if (wiDragTarget) wiCanvas.style.cursor = "ew-resize";
    });
    window.addEventListener("mouseup", () => {
      if (wiDragTarget) { wiDragTarget = null; wiCanvas.style.cursor = "crosshair"; }
    });
    wiCanvas.addEventListener("mousemove", (e) => {
      const idx = wiIdxFromClientX(e.clientX);
      if (wiDragTarget && idx >= 0) {
        didDrag = true;
        applyChartMarker(wiDragTarget, idx);
        return;
      }
      wiCanvas.style.cursor = hitMarker(e.clientX) ? "ew-resize" : "crosshair";
      if (idx !== wiHoverIdx) {
        wiHoverIdx = idx;
        drawSpotChart(getEntryCandle(), getExitCandle(), Number(chain?.spot || 0));
      }
    });
    wiCanvas.addEventListener("mouseleave", () => {
      wiHoverIdx = -1;
      drawSpotChart(getEntryCandle(), getExitCandle(), Number(chain?.spot || 0));
    });
    wiCanvas.addEventListener("click", (e) => {
      if (didDrag) { didDrag = false; return; }
      const idx = wiIdxFromClientX(e.clientX);
      if (idx < 0) return;
      if (wiClickStep === 0) {
        applyChartMarker("entry", idx);
        wiClickStep = 1;
      } else {
        applyChartMarker("exit", idx);
        wiClickStep = 0;
      }
    });
    wiCanvas.addEventListener("touchstart", (e) => {
      if (!e.touches[0]) return;
      didDrag = false;
      wiDragTarget = hitMarker(e.touches[0].clientX);
    }, { passive: true });
    wiCanvas.addEventListener("touchmove", (e) => {
      if (!wiDragTarget || !e.touches[0]) return;
      const idx = wiIdxFromClientX(e.touches[0].clientX);
      if (idx >= 0) { didDrag = true; applyChartMarker(wiDragTarget, idx); }
    }, { passive: true });
    wiCanvas.addEventListener("touchend", () => { wiDragTarget = null; });
  }

  // Optional Draft Portfolio import (#5 "Replay in What-If") or URL query params
  let importedFromDraft = false;
  try {
    const rawImp = localStorage.getItem("hnse_whatif_import");
    if (rawImp) {
      localStorage.removeItem("hnse_whatif_import");
      const imp = JSON.parse(rawImp);
      if (imp?.symbol) $("wiSymbol").value = String(imp.symbol).toUpperCase();
      if (imp?.date) $("wiDate").value = String(imp.date);
      if (imp?.entryTime) $("wiTime").value = String(imp.entryTime).slice(0, 5);
      if (imp?.exitTime) $("wiExitTime").value = String(imp.exitTime).slice(0, 5);
      if (Array.isArray(imp?.legs) && imp.legs.length) {
        legs = imp.legs.map((l) => ({
          id: uid(),
          side: l.side === "BUY" ? "BUY" : "SELL",
          strike: Number(l.strike || 0),
          type: l.type === "CE" ? "CE" : "PE",
          lots: Math.max(1, Number(l.lots || 1)),
          override: l.override != null && Number(l.override) > 0 ? String(l.override) : "",
          enabled: l.enabled !== false,
        }));
        importedFromDraft = true;
      }
      if (imp?.expiry) {
        if (isHistoricalMode() && $("wiHistExpiry")) $("wiHistExpiry").value = imp.expiry;
      }
    }
  } catch {}
  const qp = new URLSearchParams(window.location.search);
  if (qp.get("symbol")) $("wiSymbol").value = qp.get("symbol").toUpperCase();
  if (qp.get("date")) $("wiDate").value = qp.get("date");
  if (qp.get("entry")) $("wiTime").value = qp.get("entry").slice(0, 5);
  if (qp.get("exit")) $("wiExitTime").value = qp.get("exit").slice(0, 5);

  loadChainAndCandles(!importedFromDraft);
  setInterval(() => {
    if (!isHistoricalMode()) loadChainAndCandles(false);
  }, 15000);
})();
