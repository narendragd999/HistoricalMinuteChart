/* Pro TradingView-style feature suite for HistoricalNSEData:
 * - Collapsible Watchlist Sidebar (starts collapsed for max chart space)
 * - Bar Replay Mode (rewind, play/pause, step, speed, scrubber)
 * - Save / Load Chart Layouts (localStorage)
 * - 1-Click PNG Screenshot Export
 * - Quick Strategy Backtester (EMA 9/21, 09:25 Breakout, RSI 30/70 + equity curve)
 * - Gap Up / Gap Down Scanner (/api/scanner)
 * - Local Price Alerts (checked during Live polling)
 */
(() => {
  "use strict";

  const api = () => window.HNSE_CHART;
  const lsGet = (k, d) => {
    try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; }
  };
  const lsSet = (k, v) => {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch {}
  };
  const fmt = (n, d = 2) => n == null || !Number.isFinite(n) ? "—" : n.toLocaleString("en-IN", { minimumFractionDigits: d, maximumFractionDigits: d });

  // ================= 1. Collapsible Watchlist Sidebar =================
  const wlDrawer = document.getElementById("watchlistDrawer");
  const wlToggleBtn = document.getElementById("watchlistBtn");
  const wlCloseBtn = document.getElementById("closeWatchlistBtn");
  const wlList = document.getElementById("watchlistBody");
  const wlSearchInput = document.getElementById("wlSearchInput");

  let favs = new Set(lsGet("hnse_favs", ["SENSEX", "NIFTY", "BANKNIFTY"]));
  let wlSymbolsCache = [];

  function renderWatchlistRows() {
    if (!wlList) return;
    const q = (wlSearchInput?.value || "").trim().toUpperCase();
    const filtered = q
      ? wlSymbolsCache.filter((s) => s.symbol.toUpperCase().includes(q) || s.label.toUpperCase().includes(q) || (s.name || "").toUpperCase().includes(q))
      : wlSymbolsCache;
    if (!filtered.length) {
      wlList.innerHTML = `<div class="muted-label" style="padding:10px">No match in watchlist.</div>`;
      return;
    }
    const curSym = api()?.state.symbol;
    wlList.innerHTML = filtered.map((s) => {
      const chg = s.latestClose && s.prevClose ? ((s.latestClose - s.prevClose) / s.prevClose) * 100 : null;
      const cls = chg != null ? (chg >= 0 ? "up" : "down") : "";
      const star = favs.has(s.symbol) ? "★" : "☆";
      return `
        <div class="wl-row${s.symbol === curSym ? " active" : ""}" data-sym="${s.symbol}">
          <button class="wl-star${favs.has(s.symbol) ? " fav" : ""}" data-star="${s.symbol}" title="Favorite">${star}</button>
          <div class="wl-main">
            <div class="wl-sym">${s.label}</div>
            <div class="wl-sub">${s.hasVolume ? "Stock" : "Index"} • ${s.maxDate || ""}</div>
          </div>
          <div class="wl-right">
            <div class="wl-price">${fmt(s.latestClose)}</div>
            <div class="wl-chg ${cls}">${chg != null ? (chg >= 0 ? "+" : "") + chg.toFixed(2) + "%" : "—"}</div>
          </div>
        </div>`;
    }).join("");
  }

  async function refreshWatchlist() {
    if (!wlList) return;
    wlList.innerHTML = `<div class="muted-label" style="padding:10px">Loading…</div>`;
    try {
      const res = await fetch("/api/symbols");
      const data = await res.json();
      const syms = data.symbols || [];
      syms.sort((a, b) => (favs.has(b.symbol) ? 1 : 0) - (favs.has(a.symbol) ? 1 : 0) || (a.hasVolume ? 1 : 0) - (b.hasVolume ? 1 : 0));
      wlSymbolsCache = syms;
      renderWatchlistRows();
    } catch {
      wlList.innerHTML = `<div class="muted-label" style="padding:10px">Failed to load watchlist.</div>`;
    }
  }

  if (wlSearchInput) {
    wlSearchInput.addEventListener("input", renderWatchlistRows);
  }

  if (wlToggleBtn && wlDrawer) {
    wlToggleBtn.addEventListener("click", () => {
      const open = wlDrawer.classList.toggle("open");
      wlToggleBtn.classList.toggle("active", open);
      if (open) refreshWatchlist();
      setTimeout(() => api()?.render(), 30);
    });
    if (wlCloseBtn) wlCloseBtn.addEventListener("click", () => {
      wlDrawer.classList.remove("open");
      wlToggleBtn.classList.remove("active");
      setTimeout(() => api()?.render(), 30);
    });
    wlList.addEventListener("click", (e) => {
      const starBtn = e.target.closest("[data-star]");
      if (starBtn) {
        e.stopPropagation();
        const s = starBtn.dataset.star;
        if (favs.has(s)) favs.delete(s); else favs.add(s);
        lsSet("hnse_favs", Array.from(favs));
        refreshWatchlist();
        return;
      }
      const row = e.target.closest(".wl-row");
      if (row && api()) {
        api().switchSymbol(row.dataset.sym);
        wlList.querySelectorAll(".wl-row").forEach((r) => r.classList.toggle("active", r === row));
      }
    });
  }

  // ================= 2. 1-Click Screenshot (PNG) =================
  const shotBtn = document.getElementById("screenshotBtn");
  if (shotBtn) {
    shotBtn.addEventListener("click", () => {
      const c = api();
      if (!c) return;
      const a = document.createElement("a");
      a.download = `${c.state.symbol}_${c.state.tf}_${c.state.sessionDate || "chart"}.png`;
      a.href = c.canvas.toDataURL("image/png");
      a.click();
      c.showToast("Screenshot saved as PNG");
    });
  }

  // ================= 3. Bar Replay Mode =================
  const replayBtn = document.getElementById("replayBtn");
  const replayBar = document.getElementById("replayBar");
  const rpPlayBtn = document.getElementById("rpPlayBtn");
  const rpStepBtn = document.getElementById("rpStepBtn");
  const rpBackBtn = document.getElementById("rpBackBtn");
  const rpSpeedSel = document.getElementById("rpSpeedSel");
  const rpSlider = document.getElementById("rpSlider");
  const rpLabel = document.getElementById("rpLabel");
  const rpExitBtn = document.getElementById("rpExitBtn");

  let replayFullCandles = null;
  let replayIdx = 0;
  let replayTimer = null;
  let replayPicking = false;

  function cancelReplayPick() {
    replayPicking = false;
    const c = api();
    if (c) {
      c.state.replayPicking = false;
      c.canvas.style.cursor = "crosshair";
      c.render();
    }
    if (!replayFullCandles) {
      if (replayBar) replayBar.hidden = true;
      if (replayBtn) replayBtn.classList.remove("active");
    }
  }

  function applyReplaySlice() {
    const c = api();
    if (!c || !replayFullCandles) return;
    const clamped = Math.max(20, Math.min(replayFullCandles.length, replayIdx));
    replayIdx = clamped;
    c.state.candles = replayFullCandles.slice(0, clamped);
    c.recomputeIndicators();
    const n = c.state.candles.length;
    if (c.state.viewEnd < n - 2 || c.state.viewStart > n - 10) {
      c.state.viewEnd = n + 3;
      c.state.viewStart = Math.max(-0.5, n - 120);
    } else if (n > c.state.viewEnd - 2) {
      const shift = (n + 3) - c.state.viewEnd;
      c.state.viewStart += shift;
      c.state.viewEnd += shift;
    }
    rpSlider.value = String(clamped);
    const last = c.state.candles[n - 1];
    rpLabel.textContent = `${last ? last.ts : "—"} (${clamped}/${replayFullCandles.length})`;
    c.render();
  }

  function stopReplayPlay() {
    if (replayTimer) { clearInterval(replayTimer); replayTimer = null; }
    if (rpPlayBtn) rpPlayBtn.textContent = "▶ Play";
  }

  function exitReplay() {
    stopReplayPlay();
    cancelReplayPick();
    if (replayFullCandles && api()) {
      api().state.candles = replayFullCandles;
      api().recomputeIndicators();
      api().resetView();
      api().render();
    }
    replayFullCandles = null;
    if (replayBar) replayBar.hidden = true;
    if (replayBtn) replayBtn.classList.remove("active");
  }

  function startReplayAtIndex(idx) {
    const c = api();
    if (!c || c.state.candles.length < 30) return;
    replayFullCandles = [...c.state.candles];
    replayPicking = false;
    c.state.replayPicking = false;
    c.canvas.style.cursor = "crosshair";
    replayIdx = Math.max(20, Math.min(replayFullCandles.length, idx + 1));
    rpSlider.min = "20";
    rpSlider.max = String(replayFullCandles.length);
    replayBar.hidden = false;
    replayBtn.classList.add("active");
    applyReplaySlice();
    const bar = replayFullCandles[replayIdx - 1];
    c.showToast(`Bar Replay started at ${bar ? bar.ts : ""}`);
  }

  if (replayBtn && replayBar) {
    replayBtn.addEventListener("click", () => {
      const c = api();
      if (!c || c.state.candles.length < 30) {
        c?.showToast("Need at least 30 candles for replay");
        return;
      }
      if (replayFullCandles || replayPicking) { exitReplay(); return; }
      replayPicking = true;
      c.state.replayPicking = true;
      c.canvas.style.cursor = "col-resize";
      replayBar.hidden = false;
      replayBtn.classList.add("active");
      rpLabel.textContent = "Move & click a vertical line on chart to start (Esc to cancel)";
      c.render();
      c.showToast("Click any candle to set Replay start date");
    });

    // Capture canvas click while picking Replay start bar
    document.addEventListener("mousedown", (e) => {
      const c = api();
      if (!replayPicking || !c || e.target !== c.canvas || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const idx = c.state.hoverIdx;
      if (idx >= 0 && idx < c.state.candles.length) {
        startReplayAtIndex(idx);
      }
    }, true);

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && replayPicking) {
        cancelReplayPick();
        api()?.showToast("Replay selection cancelled");
        return;
      }
      if ((e.code === "Space" || e.key === " ") && replayFullCandles && !replayBar.hidden) {
        const tag = (e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : "";
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (e.target && e.target.isContentEditable)) return;
        e.preventDefault();
        rpPlayBtn.click();
      }
    });

    rpPlayBtn.addEventListener("click", () => {
      if (replayPicking) { api()?.showToast("Click a candle on the chart first to start Replay"); return; }
      if (replayTimer) { stopReplayPlay(); return; }
      const speed = Number(rpSpeedSel.value || 2);
      const ms = Math.max(80, Math.floor(700 / speed));
      rpPlayBtn.textContent = "⏸ Pause";
      replayTimer = setInterval(() => {
        if (!replayFullCandles || replayIdx >= replayFullCandles.length) {
          stopReplayPlay();
          return;
        }
        replayIdx += 1;
        applyReplaySlice();
      }, ms);
    });
    rpStepBtn.addEventListener("click", () => { if (!replayPicking) { replayIdx += 1; applyReplaySlice(); } });
    rpBackBtn.addEventListener("click", () => { if (!replayPicking) { replayIdx -= 1; applyReplaySlice(); } });
    rpSlider.addEventListener("input", () => { if (!replayPicking) { replayIdx = Number(rpSlider.value); applyReplaySlice(); } });
    rpSpeedSel.addEventListener("change", () => { if (replayTimer) { stopReplayPlay(); rpPlayBtn.click(); } });
    rpExitBtn.addEventListener("click", exitReplay);
  }

  // ================= 4. Save / Load Chart Layouts =================
  const layoutsBtn = document.getElementById("layoutsBtn");
  const layoutsModal = document.getElementById("layoutsModal");
  const closeLayoutsBtn = document.getElementById("closeLayoutsBtn");
  const layoutNameInput = document.getElementById("layoutNameInput");
  const saveLayoutBtn = document.getElementById("saveLayoutBtn");
  const layoutsList = document.getElementById("layoutsList");

  const DEFAULT_LAYOUTS = [
    { name: "Intraday Scalping (5m)", tf: "5m", range: "3D", chartType: "candles", ov: { ema9: true, ema21: true, vwap: true, psych: true, orb: true, vol: true } },
    { name: "Swing Trend (1D)", tf: "1d", range: "1Y", chartType: "candles", ov: { ema21: true, sma50: true, bb: true, rsi: true, macd: true } },
    { name: "Supertrend + CPR", tf: "5m", range: "5D", chartType: "heikin", ov: { supertrend: true, cpr: true, vwap: true } },
  ];

  function getLayouts() {
    const saved = lsGet("hnse_layouts", null);
    return Array.isArray(saved) && saved.length ? saved : DEFAULT_LAYOUTS;
  }

  function renderLayouts() {
    if (!layoutsList) return;
    const list = getLayouts();
    layoutsList.innerHTML = list.map((l, idx) => `
      <div class="sym-row" data-lidx="${idx}">
        <div class="sym-row-main">
          <div class="sym-row-title">${l.name}</div>
          <div class="sym-row-sub">TF: ${l.tf} • Duration: ${l.range} • ${l.chartType}</div>
        </div>
        <button class="c-btn danger" data-ldel="${idx}" title="Delete">×</button>
      </div>
    `).join("");
  }

  if (layoutsBtn && layoutsModal) {
    layoutsBtn.addEventListener("click", () => { renderLayouts(); layoutsModal.hidden = false; });
    closeLayoutsBtn.addEventListener("click", () => { layoutsModal.hidden = true; });
    layoutsModal.addEventListener("click", (e) => { if (e.target === layoutsModal) layoutsModal.hidden = true; });

    saveLayoutBtn.addEventListener("click", () => {
      const c = api();
      const name = (layoutNameInput.value || "").trim();
      if (!name || !c) return;
      const list = getLayouts();
      list.unshift({
        name,
        tf: c.state.tf,
        range: c.state.range,
        chartType: c.state.chartType,
        ov: { ...c.state.ov },
      });
      lsSet("hnse_layouts", list);
      layoutNameInput.value = "";
      renderLayouts();
      c.showToast(`Saved layout "${name}"`);
    });

    layoutsList.addEventListener("click", (e) => {
      const del = e.target.closest("[data-ldel]");
      if (del) {
        e.stopPropagation();
        const list = getLayouts();
        list.splice(Number(del.dataset.ldel), 1);
        lsSet("hnse_layouts", list);
        renderLayouts();
        return;
      }
      const row = e.target.closest("[data-lidx]");
      if (!row || !api()) return;
      const l = getLayouts()[Number(row.dataset.lidx)];
      if (!l) return;
      const c = api();
      c.state.tf = l.tf;
      c.state.range = l.range;
      c.state.chartType = l.chartType;
      const ctSel = document.getElementById("chartTypeSelect");
      if (ctSel) ctSel.value = l.chartType;
      Object.keys(c.state.ov).forEach((k) => { c.state.ov[k] = Boolean(l.ov && l.ov[k]); });
      Object.entries(c.ovMap).forEach(([elId, key]) => {
        const el = document.getElementById(elId);
        if (el) el.checked = Boolean(c.state.ov[key]);
      });
      const psychBtn = document.getElementById("psychBtn");
      if (psychBtn) {
        psychBtn.classList.toggle("on", c.state.ov.psych);
        psychBtn.textContent = c.state.ov.psych ? "Psych Levels: ON" : "Psych Levels: OFF";
      }
      c.syncToolbarActive();
      c.loadData(true);
      layoutsModal.hidden = true;
      c.showToast(`Loaded "${l.name}"`);
    });
  }

  // ================= 5. Quick Strategy Backtester =================
  const btBtn = document.getElementById("backtestBtn");
  const btModal = document.getElementById("backtestModal");
  const closeBtBtn = document.getElementById("closeBtBtn");
  const btStrategySel = document.getElementById("btStrategySel");
  const btRunBtn = document.getElementById("btRunBtn");
  const btResults = document.getElementById("btResults");
  const btCanvas = document.getElementById("btEquityCanvas");

  function runBacktest() {
    const c = api();
    if (!c || c.state.candles.length < 30) {
      btResults.innerHTML = `<p class="muted-label">Need at least 30 candles loaded.</p>`;
      return;
    }
    const candles = c.state.candles;
    const strat = btStrategySel.value;
    let pos = 0; // 0 = flat, 1 = long
    let entry = 0;
    let equity = 100;
    let peak = 100;
    let maxDD = 0;
    const eqCurve = [100];
    const trades = [];

    for (let i = 22; i < candles.length; i++) {
      const px = candles[i].close;
      let buySig = false;
      let sellSig = false;

      if (strat === "ema921") {
        const a0 = c.state.ema9[i - 1], b0 = c.state.ema21[i - 1];
        const a1 = c.state.ema9[i], b1 = c.state.ema21[i];
        if (a0 != null && b0 != null && a1 != null && b1 != null) {
          buySig = a0 <= b0 && a1 > b1;
          sellSig = a0 >= b0 && a1 < b1;
        }
      } else if (strat === "rsi3070") {
        const r = c.state.rsi14[i];
        if (r != null) {
          buySig = r < 30;
          sellSig = r > 70;
        }
      } else if (strat === "orb925") {
        const cd = candles[i];
        if (cd.time === "09:25") {
          const ref = cd.high;
          if (i + 1 < candles.length && candles[i + 1].close > ref) buySig = true;
        }
        if (cd.time >= "15:15") sellSig = true;
      }

      if (pos === 0 && buySig) {
        pos = 1;
        entry = px;
      } else if (pos === 1 && sellSig) {
        const ret = ((px - entry) / entry) * 100;
        trades.push(ret);
        equity *= (1 + ret / 100);
        if (equity > peak) peak = equity;
        const dd = ((peak - equity) / peak) * 100;
        if (dd > maxDD) maxDD = dd;
        pos = 0;
      }
      eqCurve.push(equity);
    }

    const wins = trades.filter((t) => t > 0);
    const losses = trades.filter((t) => t <= 0);
    const grossWin = wins.reduce((s, v) => s + v, 0);
    const grossLoss = Math.abs(losses.reduce((s, v) => s + v, 0));
    const pf = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : 0;
    const totalRet = equity - 100;
    const winRate = trades.length ? (wins.length / trades.length) * 100 : 0;

    btResults.innerHTML = `
      <div class="stat-grid">
        <div class="stat-card"><div class="stat-label">Total Return</div><div class="stat-val ${totalRet >= 0 ? "up" : "down"}">${totalRet >= 0 ? "+" : ""}${totalRet.toFixed(2)}%</div></div>
        <div class="stat-card"><div class="stat-label">Win Rate</div><div class="stat-val">${winRate.toFixed(1)}%</div><div class="stat-sub">${wins.length}W / ${losses.length}L</div></div>
        <div class="stat-card"><div class="stat-label">Trades</div><div class="stat-val">${trades.length}</div><div class="stat-sub">${c.state.tf} • ${candles.length.toLocaleString()} bars</div></div>
        <div class="stat-card"><div class="stat-label">Profit Factor</div><div class="stat-val">${Number.isFinite(pf) ? pf.toFixed(2) : "∞"}</div></div>
        <div class="stat-card"><div class="stat-label">Max Drawdown</div><div class="stat-val down">-${maxDD.toFixed(2)}%</div></div>
        <div class="stat-card"><div class="stat-label">Symbol</div><div class="stat-val">${c.state.symbol}</div></div>
      </div>
    `;

    // Draw equity curve
    if (btCanvas) {
      const ctx = btCanvas.getContext("2d");
      const w = btCanvas.width, h = btCanvas.height;
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = "#090e17";
      ctx.fillRect(0, 0, w, h);
      let lo = Math.min(...eqCurve), hi = Math.max(...eqCurve);
      if (hi === lo) { lo -= 1; hi += 1; }
      const step = Math.max(1, Math.floor(eqCurve.length / w));
      ctx.strokeStyle = totalRet >= 0 ? "#4ade80" : "#f87171";
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      for (let i = 0; i < eqCurve.length; i += step) {
        const x = (i / (eqCurve.length - 1)) * (w - 16) + 8;
        const y = h - 10 - ((eqCurve[i] - lo) / (hi - lo)) * (h - 20);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
  }

  if (btBtn && btModal) {
    btBtn.addEventListener("click", () => { btModal.hidden = false; runBacktest(); });
    closeBtBtn.addEventListener("click", () => { btModal.hidden = true; });
    btModal.addEventListener("click", (e) => { if (e.target === btModal) btModal.hidden = true; });
    btRunBtn.addEventListener("click", runBacktest);
  }

  // ================= 6. Gap Up / Gap Down Scanner =================
  const scanBtn = document.getElementById("scannerBtn");
  const scanModal = document.getElementById("scannerModal");
  const closeScanBtn = document.getElementById("closeScannerBtn");
  const scanDateInput = document.getElementById("scannerDateInput");
  const runScanBtn = document.getElementById("runScannerBtn");
  const scanResults = document.getElementById("scannerResults");

  async function runScanner() {
    if (!scanResults) return;
    const d = scanDateInput.value || api()?.state.sessionDate || "";
    scanResults.innerHTML = `<div class="muted-label" style="padding:10px">Scanning all symbols…</div>`;
    try {
      const res = await fetch(`/api/scanner?date=${encodeURIComponent(d)}`);
      const data = await res.json();
      scanDateInput.value = data.date || d;
      const rows = data.results || [];
      scanResults.innerHTML = rows.map((r) => `
        <div class="sym-row" data-scan-sym="${r.symbol}">
          <div class="sym-row-main">
            <div class="sym-row-title">${r.label} <span style="color:#64748b;font-weight:500">${r.date}</span></div>
            <div class="sym-row-sub">O:${fmt(r.open)} H:${fmt(r.high)} L:${fmt(r.low)} C:${fmt(r.close)}</div>
          </div>
          <div style="text-align:right;font-family:ui-monospace,monospace;font-size:11px">
            <div class="${r.gapPct >= 0 ? "up" : "down"}" style="font-weight:700">Gap ${r.gapPct >= 0 ? "+" : ""}${r.gapPct.toFixed(2)}%</div>
            <div style="color:#94a3b8">Day ${r.dayPct >= 0 ? "+" : ""}${r.dayPct.toFixed(2)}%</div>
          </div>
        </div>
      `).join("");
    } catch {
      scanResults.innerHTML = `<div class="muted-label" style="padding:10px">Scan failed.</div>`;
    }
  }

  if (scanBtn && scanModal) {
    scanBtn.addEventListener("click", () => {
      if (!scanDateInput.value && api()?.state.sessionDate) scanDateInput.value = api().state.sessionDate;
      scanModal.hidden = false;
      runScanner();
    });
    closeScanBtn.addEventListener("click", () => { scanModal.hidden = true; });
    scanModal.addEventListener("click", (e) => { if (e.target === scanModal) scanModal.hidden = true; });
    runScanBtn.addEventListener("click", runScanner);
    scanResults.addEventListener("click", (e) => {
      const row = e.target.closest("[data-scan-sym]");
      if (row && api()) {
        api().switchSymbol(row.dataset.scanSym);
        scanModal.hidden = true;
      }
    });
  }

  // ================= 7. Local Price Alerts =================
  const alertBtn = document.getElementById("alertsBtn");
  const alertModal = document.getElementById("alertsModal");
  const closeAlertBtn = document.getElementById("closeAlertsBtn");
  const alertSymbolSel = document.getElementById("alertSymbolSel");
  const alertCondSel = document.getElementById("alertCondSel");
  const alertPriceInput = document.getElementById("alertPriceInput");
  const addAlertBtn = document.getElementById("addAlertBtn");
  const alertsList = document.getElementById("alertsList");
  let alSymbolsCache = {};

  async function refreshAlertSymbols() {
    try {
      const res = await fetch("/api/symbols");
      const data = await res.json();
      const syms = data.symbols || [];
      alSymbolsCache = {};
      syms.forEach((s) => { alSymbolsCache[s.symbol] = s; });
      const activeSym = api()?.state.symbol || (syms[0]?.symbol || "");
      if (alertSymbolSel) {
        alertSymbolSel.innerHTML = syms
          .map((s) => `<option value="${s.symbol}"${s.symbol === activeSym ? " selected" : ""}>${s.label}</option>`)
          .join("");
      }
      syncAlertPrice();
    } catch {}
  }

  function syncAlertPrice() {
    const c = api();
    const sym = alertSymbolSel?.value || c?.state.symbol || "";
    const px = c && c.state.symbol === sym && c.state.candles.length
      ? c.state.candles[c.state.candles.length - 1].close
      : (alSymbolsCache[sym]?.latestClose ?? null);
    if (px != null && alertPriceInput) alertPriceInput.value = px.toFixed(2);
  }

  function renderAlerts() {
    if (!alertsList) return;
    const list = lsGet("hnse_alerts", []);
    if (!list.length) {
      alertsList.innerHTML = `<div class="muted-label" style="padding:10px">No active alerts. Add one above and enable <strong>● Live</strong>.</div>`;
      return;
    }
    alertsList.innerHTML = list.map((a, i) => `
      <div class="sym-row" style="cursor:default">
        <div class="sym-row-main">
          <div class="sym-row-title">${a.symbol} ${a.cond === "above" ? "≥" : "≤"} ₹${fmt(a.price)}</div>
          <div class="sym-row-sub">${a.triggered ? "Triggered!" : "Watching while Live is ON"}</div>
        </div>
        <button class="c-btn danger" data-adel="${i}">×</button>
      </div>
    `).join("");
  }

  window.HNSE_CHECK_ALERTS = (sym, price) => {
    const list = lsGet("hnse_alerts", []);
    let changed = false;
    for (const a of list) {
      if (a.triggered || a.symbol !== sym) continue;
      if ((a.cond === "above" && price >= a.price) || (a.cond === "below" && price <= a.price)) {
        a.triggered = true;
        changed = true;
        api()?.showToast(`🔔 ALERT: ${sym} hit ₹${fmt(price)} (${a.cond} ${a.price})`);
        if ("Notification" in window && Notification.permission === "granted") {
          new Notification(`Price Alert: ${sym}`, { body: `Current: ₹${fmt(price)} (${a.cond} ₹${fmt(a.price)})` });
        }
        // Forward to Telegram if enabled in Settings
        fetch("/api/telegram/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            priority: "critical",
            dedupeKey: `price_alert:${sym}:${a.cond}:${a.price}`,
            cooldownSec: 60,
            text: `<b>🔔 Price Alert: ${sym}</b>\nCondition: ${a.cond.toUpperCase()} ₹${fmt(a.price)}\nCurrent: <b>₹${fmt(price)}</b>`,
          }),
        }).catch(() => {});
      }
    }
    if (changed) { lsSet("hnse_alerts", list); renderAlerts(); }
  };

  if (alertBtn && alertModal) {
    alertBtn.addEventListener("click", async () => {
      await refreshAlertSymbols();
      renderAlerts();
      alertModal.hidden = false;
      if ("Notification" in window && Notification.permission === "default") {
        Notification.requestPermission().catch(() => {});
      }
    });
    if (alertSymbolSel) alertSymbolSel.addEventListener("change", syncAlertPrice);
    closeAlertBtn.addEventListener("click", () => { alertModal.hidden = true; });
    alertModal.addEventListener("click", (e) => { if (e.target === alertModal) alertModal.hidden = true; });
    addAlertBtn.addEventListener("click", () => {
      const c = api();
      const sym = alertSymbolSel?.value || c?.state.symbol;
      const pr = Number(alertPriceInput.value);
      if (!sym || !Number.isFinite(pr) || pr <= 0) return;
      const list = lsGet("hnse_alerts", []);
      list.unshift({ symbol: sym, cond: alertCondSel.value, price: pr, triggered: false });
      lsSet("hnse_alerts", list);
      renderAlerts();
      c?.showToast(`Alert set: ${sym} ${alertCondSel.value} ₹${fmt(pr)}`);
    });
    alertsList.addEventListener("click", (e) => {
      const del = e.target.closest("[data-adel]");
      if (!del) return;
      const list = lsGet("hnse_alerts", []);
      list.splice(Number(del.dataset.adel), 1);
      lsSet("hnse_alerts", list);
      renderAlerts();
    });
  }
  // ================= 8. Settings & Telegram Alert Config =================
  const settingsBtn = document.getElementById("settingsBtn");
  const settingsModal = document.getElementById("settingsModal");
  const closeSettingsBtn = document.getElementById("closeSettingsBtn");
  const tgEnabledChk = document.getElementById("tgEnabledChk");
  const tgTokenInput = document.getElementById("tgTokenInput");
  const tgTokenState = document.getElementById("tgTokenState");
  const tgChatIdInput = document.getElementById("tgChatIdInput");
  const tgStatusMsg = document.getElementById("tgStatusMsg");
  const tgSaveBtn = document.getElementById("tgSaveBtn");
  const tgTestBtn = document.getElementById("tgTestBtn");

  async function loadSettingsUI() {
    try {
      const res = await fetch("/api/settings");
      const d = await res.json();
      tgEnabledChk.checked = Boolean(d.telegramEnabled);
      tgChatIdInput.value = d.telegramChatId || "";
      tgTokenInput.value = "";
      tgTokenState.textContent = d.hasBotToken ? `(Saved: ${d.botTokenMasked})` : "(Not set)";
      tgStatusMsg.textContent = "";
    } catch {
      tgStatusMsg.textContent = "Failed to load settings.";
    }
  }

  if (settingsBtn && settingsModal) {
    settingsBtn.addEventListener("click", () => {
      settingsModal.hidden = false;
      loadSettingsUI();
    });
    closeSettingsBtn.addEventListener("click", () => { settingsModal.hidden = true; });
    settingsModal.addEventListener("click", (e) => { if (e.target === settingsModal) settingsModal.hidden = true; });

    tgSaveBtn.addEventListener("click", async () => {
      tgStatusMsg.style.color = "#93c5fd";
      tgStatusMsg.textContent = "Saving…";
      try {
        const res = await fetch("/api/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            telegramEnabled: tgEnabledChk.checked,
            telegramChatId: tgChatIdInput.value.trim(),
            telegramBotToken: tgTokenInput.value.trim(),
          }),
        });
        const d = await res.json();
        if (!res.ok || !d.ok) throw new Error(d.error || "Save failed");
        await loadSettingsUI();
        tgStatusMsg.style.color = "#4ade80";
        tgStatusMsg.textContent = "Settings saved locally!";
        api()?.showToast("Telegram settings saved");
      } catch (e) {
        tgStatusMsg.style.color = "#f87171";
        tgStatusMsg.textContent = "Error: " + e.message;
      }
    });

    tgTestBtn.addEventListener("click", async () => {
      tgStatusMsg.style.color = "#93c5fd";
      tgStatusMsg.textContent = "Sending test message…";
      try {
        const res = await fetch("/api/telegram/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            force: true,
            botToken: tgTokenInput.value.trim(),
            chatId: tgChatIdInput.value.trim(),
            text: "✅ <b>MarketDesk</b> test alert connected successfully!",
          }),
        });
        const d = await res.json();
        if (!res.ok || !d.ok) throw new Error(d.message || d.error || "Failed");
        tgStatusMsg.style.color = "#4ade80";
        tgStatusMsg.textContent = "Test alert delivered to Telegram!";
      } catch (e) {
        tgStatusMsg.style.color = "#f87171";
        tgStatusMsg.textContent = "Failed: " + e.message;
      }
    });
  }
  // ================= 9. Help / Shortcuts & Hints Modal =================
  const helpBtn = document.getElementById("helpBtn");
  const helpModal = document.getElementById("helpModal");
  const closeHelpBtn = document.getElementById("closeHelpBtn");
  if (helpBtn && helpModal) {
    helpBtn.addEventListener("click", () => { helpModal.hidden = false; });
    closeHelpBtn.addEventListener("click", () => { helpModal.hidden = true; });
    helpModal.addEventListener("click", (e) => { if (e.target === helpModal) helpModal.hidden = true; });
    window.addEventListener("keydown", (e) => {
      if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
      if (e.key === "?") { helpModal.hidden = !helpModal.hidden; }
      else if (e.key === "Escape" && !helpModal.hidden) { helpModal.hidden = true; }
    });
  }
  // ================= 10. Indicators Popover Dropdown =================
  const indDdWrap = document.getElementById("indDdWrap");
  const indDdBtn = document.getElementById("indDdBtn");
  const indDdMenu = document.getElementById("indDdMenu");
  const indCountBadge = document.getElementById("indCountBadge");

  function syncIndBadge() {
    if (!indDdMenu || !indCountBadge) return;
    const cnt = indDdMenu.querySelectorAll('input[type="checkbox"]:checked').length;
    indCountBadge.textContent = String(cnt);
    indCountBadge.style.display = cnt > 0 ? "inline-block" : "none";
  }

  if (indDdBtn && indDdMenu && indDdWrap) {
    indDdBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      indDdMenu.hidden = !indDdMenu.hidden;
    });
    indDdMenu.addEventListener("change", syncIndBadge);
    document.addEventListener("click", (e) => {
      if (!indDdWrap.contains(e.target)) indDdMenu.hidden = true;
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") indDdMenu.hidden = true;
    });
    syncIndBadge();
  }
  // ================= 11. Light / Dark Theme Toggle =================
  // ================= 7. Light / Dark Theme (shared plain string "light"/"dark" across all pages) =================
  function readTheme() {
    try {
      const raw = localStorage.getItem("hnse_theme") || "dark";
      return raw.replace(/^"+|"+$/g, "") === "light" ? "light" : "dark";
    } catch { return "dark"; }
  }
  const themeToggleBtn = document.getElementById("themeToggleBtn");
  function applyTheme(theme) {
    const t = theme === "light" ? "light" : "dark";
    if (t === "light") {
      document.documentElement.dataset.theme = "light";
      if (themeToggleBtn) { themeToggleBtn.textContent = "☾ Dark Theme"; themeToggleBtn.title = "Switch to Dark Theme"; }
    } else {
      delete document.documentElement.dataset.theme;
      if (themeToggleBtn) { themeToggleBtn.textContent = "☀ Light Theme"; themeToggleBtn.title = "Switch to Light Theme"; }
    }
    try { localStorage.setItem("hnse_theme", t); } catch {}
    api()?.render();
  }
  applyTheme(readTheme());
  window.addEventListener("storage", (e) => {
    if (e.key === "hnse_theme") applyTheme(readTheme());
  });
  if (themeToggleBtn) {
    themeToggleBtn.addEventListener("click", () => {
      const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
      applyTheme(next);
    });
  }

  // ================= 12. Collapsible Top Header Menu Dropdown =================
  const headerMenuWrap = document.getElementById("headerMenuWrap");
  const headerMenuBtn = document.getElementById("headerMenuBtn");
  const headerMenu = document.getElementById("headerMenu");
  if (headerMenuBtn && headerMenu && headerMenuWrap) {
    const positionHeaderMenu = () => {
      const r = headerMenuBtn.getBoundingClientRect();
      headerMenu.style.position = "fixed";
      headerMenu.style.zIndex = "999";
      headerMenu.style.top = `${Math.round(r.bottom + 6)}px`;
      const rightGap = Math.max(8, Math.round(window.innerWidth - r.right));
      headerMenu.style.right = `${rightGap}px`;
      headerMenu.style.left = "auto";
      headerMenu.style.maxHeight = `${Math.max(180, Math.round(window.innerHeight - r.bottom - 18))}px`;
    };
    headerMenuBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = headerMenu.hidden;
      headerMenu.hidden = !willOpen;
      if (willOpen) positionHeaderMenu();
    });
    window.addEventListener("resize", () => {
      if (!headerMenu.hidden) positionHeaderMenu();
    });
    headerMenu.addEventListener("click", (e) => {
      if (e.target.closest(".hdr-dd-item")) headerMenu.hidden = true;
    });
    document.addEventListener("click", (e) => {
      if (!headerMenuWrap.contains(e.target)) headerMenu.hidden = true;
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") headerMenu.hidden = true;
    });
  }

  // ================= 13. Paper Trading & Trade Journal =================
  const journalBtn = document.getElementById("journalBtn");
  const journalModal = document.getElementById("journalModal");
  const closeJournalBtn = document.getElementById("closeJournalBtn");
  const jnSymbolSel = document.getElementById("jnSymbolSel");
  const jnFilterSel = document.getElementById("jnFilterSel");
  const jnSideSel = document.getElementById("jnSideSel");
  const jnQtyInput = document.getElementById("jnQtyInput");
  const jnPriceInput = document.getElementById("jnPriceInput");
  const jnNoteInput = document.getElementById("jnNoteInput");
  const jnLogBtn = document.getElementById("jnLogBtn");
  const jnSummary = document.getElementById("jnSummary");
  const jnList = document.getElementById("jnList");
  let jnSymbolsCache = {};

  function getJournal() { return lsGet("hnse_journal", []); }
  function setJournal(arr) { lsSet("hnse_journal", arr); }

  function currentCandlePrice(sym) {
    const c = api();
    if (c && c.state.symbol === sym && c.state.candles.length) {
      return c.state.candles[c.state.candles.length - 1].close;
    }
    if (jnSymbolsCache[sym]?.latestClose != null) {
      return jnSymbolsCache[sym].latestClose;
    }
    return null;
  }

  async function refreshJournalSymbols() {
    try {
      const res = await fetch("/api/symbols");
      const data = await res.json();
      const syms = data.symbols || [];
      jnSymbolsCache = {};
      syms.forEach((s) => { jnSymbolsCache[s.symbol] = s; });
      const activeSym = api()?.state.symbol || (syms[0]?.symbol || "");
      if (jnSymbolSel) {
        const prev = jnSymbolSel.value || activeSym;
        jnSymbolSel.innerHTML = syms
          .map((s) => `<option value="${s.symbol}"${s.symbol === activeSym ? " selected" : ""}>${s.label}</option>`)
          .join("");
        if (!jnSymbolSel.value && prev) jnSymbolSel.value = prev;
      }
      if (jnFilterSel) {
        const prevF = jnFilterSel.value || "ALL";
        jnFilterSel.innerHTML = `<option value="ALL">All Symbols</option>` +
          syms.map((s) => `<option value="${s.symbol}">${s.label}</option>`).join("");
        jnFilterSel.value = prevF;
      }
    } catch {}
  }

  function renderJournal() {
    if (!jnList || !jnSummary) return;
    const all = getJournal();
    const filterSym = jnFilterSel?.value || "ALL";
    const list = filterSym === "ALL" ? all : all.filter((t) => t.symbol === filterSym);
    let realized = 0, wins = 0, closed = 0, openCnt = 0;
    for (const t of list) {
      if (t.status === "CLOSED") {
        closed++;
        realized += t.pnl || 0;
        if ((t.pnl || 0) > 0) wins++;
      } else {
        openCnt++;
      }
    }
    const wr = closed ? (wins / closed) * 100 : 0;
    jnSummary.innerHTML = `
      <div class="stat-grid" style="grid-template-columns:repeat(4,1fr);">
        <div class="stat-card"><div class="stat-label">Realized P&amp;L</div><div class="stat-val ${realized >= 0 ? "up" : "down"}">${realized >= 0 ? "+" : ""}₹${fmt(realized)}</div></div>
        <div class="stat-card"><div class="stat-label">Win Rate</div><div class="stat-val">${wr.toFixed(1)}%</div><div class="stat-sub">${wins}W / ${closed - wins}L</div></div>
        <div class="stat-card"><div class="stat-label">Closed</div><div class="stat-val">${closed}</div></div>
        <div class="stat-card"><div class="stat-label">Open</div><div class="stat-val">${openCnt}</div></div>
      </div>
    `;
    if (!list.length) {
      jnList.innerHTML = `<div class="muted-label" style="padding:12px">No trades logged${filterSym !== "ALL" ? " for " + filterSym : " yet"}. Select any stock/index above to log!</div>`;
      return;
    }
    jnList.innerHTML = list.map((t) => {
      const realIdx = all.indexOf(t);
      const curPx = currentCandlePrice(t.symbol);
      const isOpen = t.status !== "CLOSED";
      const calcPnl = (exitPx) => t.side === "LONG" ? (exitPx - t.entry) * t.qty : (t.entry - exitPx) * t.qty;
      const pnlVal = isOpen ? (curPx != null ? calcPnl(curPx) : null) : t.pnl;
      const pnlCls = pnlVal != null ? (pnlVal >= 0 ? "up" : "down") : "";
      return `
        <div class="sym-row" style="cursor:default">
          <div class="sym-row-main">
            <div class="sym-row-title">
              <span class="${t.side === "LONG" ? "up" : "down"}">${t.side}</span>
              ${t.symbol} × ${t.qty} @ ₹${fmt(t.entry)}
              ${isOpen ? `<span class="sym-badge remote" style="margin-left:6px">OPEN</span>` : `<span class="sym-badge loaded" style="margin-left:6px">EXIT ₹${fmt(t.exit)}</span>`}
            </div>
            <div class="sym-row-sub">${t.entryTs || ""}${t.note ? " • " + t.note : ""}</div>
          </div>
          <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
            <span class="${pnlCls}" style="font-family:ui-monospace,monospace;font-size:11.5px;font-weight:700">
              ${pnlVal != null ? (pnlVal >= 0 ? "+" : "") + "₹" + fmt(pnlVal) : "—"}
            </span>
            ${isOpen ? `<button class="c-btn active-soft" data-jclose="${realIdx}">Close</button>` : ""}
            <button class="c-btn danger" data-jdel="${realIdx}">×</button>
          </div>
        </div>
      `;
    }).join("");
  }

  function syncJournalHeader() {
    const badge = document.getElementById("jnActiveBadge");
    const c = api();
    const sym = jnSymbolSel?.value || c?.state.symbol || "";
    const px = currentCandlePrice(sym);
    if (badge) badge.textContent = px != null ? `${sym} • ₹${fmt(px)}` : sym || "—";
    if (px != null && jnPriceInput) jnPriceInput.value = px.toFixed(2);
  }

  window.HNSE_ON_DATA_LOADED = () => {
    if (journalModal && !journalModal.hidden) {
      syncJournalHeader();
      renderJournal();
    }
  };

  if (journalBtn && journalModal) {
    journalBtn.addEventListener("click", async () => {
      await refreshJournalSymbols();
      syncJournalHeader();
      renderJournal();
      journalModal.hidden = false;
    });
    if (jnSymbolSel) jnSymbolSel.addEventListener("change", () => { syncJournalHeader(); });
    if (jnFilterSel) jnFilterSel.addEventListener("change", () => { renderJournal(); });
    closeJournalBtn.addEventListener("click", () => { journalModal.hidden = true; });
    journalModal.addEventListener("click", (e) => { if (e.target === journalModal) journalModal.hidden = true; });

    jnLogBtn.addEventListener("click", () => {
      const c = api();
      const sym = jnSymbolSel?.value || c?.state.symbol;
      if (!sym) return;
      const entry = Number(jnPriceInput.value);
      const qty = Math.max(1, Number(jnQtyInput.value || 1));
      if (!Number.isFinite(entry) || entry <= 0) return;
      const last = c && c.state.symbol === sym && c.state.candles.length
        ? c.state.candles[c.state.candles.length - 1]
        : null;
      const list = getJournal();
      list.unshift({
        symbol: sym,
        side: jnSideSel.value,
        qty,
        entry,
        entryTs: last ? last.ts : (jnSymbolsCache[sym]?.maxDate || ""),
        note: (jnNoteInput.value || "").trim(),
        status: "OPEN",
        exit: null,
        pnl: 0,
      });
      setJournal(list);
      jnNoteInput.value = "";
      renderJournal();
      c?.showToast(`Logged ${jnSideSel.value} ${sym} @ ₹${fmt(entry)}`);
    });

    jnList.addEventListener("click", (e) => {
      const cl = e.target.closest("[data-jclose]");
      if (cl) {
        const idx = Number(cl.dataset.jclose);
        const list = getJournal();
        const t = list[idx];
        if (!t) return;
        const autoPx = currentCandlePrice(t.symbol) ?? t.entry;
        const input = window.prompt(`Exit price for ${t.symbol} (${t.side}):`, autoPx.toFixed(2));
        if (input == null) return;
        const exitPx = Number(input);
        if (!Number.isFinite(exitPx) || exitPx <= 0) return;
        t.status = "CLOSED";
        t.exit = exitPx;
        t.pnl = t.side === "LONG" ? (exitPx - t.entry) * t.qty : (t.entry - exitPx) * t.qty;
        setJournal(list);
        renderJournal();
        return;
      }
      const del = e.target.closest("[data-jdel]");
      if (del) {
        const list = getJournal();
        list.splice(Number(del.dataset.jdel), 1);
        setJournal(list);
        renderJournal();
      }
    });
  }
  // ================= 14. NSE Option Chain (Manual refresh, 5m cached) =================
  const ocBtn = document.getElementById("optionChainBtn");
  const ocModal = document.getElementById("ocModal");
  const closeOcBtn = document.getElementById("closeOcBtn");
  const ocSymbolSel = document.getElementById("ocSymbolSel");
  const ocExpirySel = document.getElementById("ocExpirySel");
  const ocRefreshBtn = document.getElementById("ocRefreshBtn");
  const ocPlotBtn = document.getElementById("ocPlotBtn");
  const ocStatusBadge = document.getElementById("ocStatusBadge");
  const ocSummary = document.getElementById("ocSummary");
  const ocTableWrap = document.getElementById("ocTableWrap");
  let lastOcData = null;

  async function populateOcSymbols() {
    try {
      const res = await fetch("/api/symbols");
      const data = await res.json();
      const syms = data.symbols || [];
      const cur = api()?.state.symbol;
      if (ocSymbolSel) {
        ocSymbolSel.innerHTML = syms
          .map((s) => `<option value="${s.symbol}"${s.symbol === cur ? " selected" : ""}>${s.label}</option>`)
          .join("");
      }
    } catch {}
  }

  async function loadOptionChain(force = false) {
    const sym = ocSymbolSel?.value;
    if (!sym) return;
    const exp = ocExpirySel?.value || "";
    ocStatusBadge.textContent = sym === "SENSEX" ? "Fetching SENSEX chain…" : "Fetching from NSE…";
    ocRefreshBtn.disabled = true;
    try {
      const qs = new URLSearchParams({ symbol: sym });
      if (exp) qs.set("expiry", exp);
      if (force) qs.set("force", "1");
      const res = await fetch(`/api/option-chain?${qs.toString()}`);
      const d = await res.json();
      if (!res.ok || !d.ok) {
        lastOcData = null;
        ocSummary.innerHTML = "";
        ocTableWrap.innerHTML = `<div class="muted-label" style="padding:14px;color:#f87171;">${d.error || "Failed to load option chain."}</div>`;
        ocStatusBadge.textContent = "Unavailable";
        return;
      }
      lastOcData = d;
      if (d.expiries?.length) {
        ocExpirySel.innerHTML = d.expiries
          .map((e) => `<option value="${e}"${e === d.expiry ? " selected" : ""}>${e}</option>`)
          .join("");
      }
      ocStatusBadge.textContent = `${d.cached ? "Cached (5m)" : "Live snapshot"} • ${d.timestamp}`;
      const pcrCls = d.pcr != null ? (d.pcr >= 1 ? "up" : "down") : "";
      ocSummary.innerHTML = `
        <div class="stat-grid" style="grid-template-columns:repeat(5,1fr);">
          <div class="stat-card"><div class="stat-label">Spot</div><div class="stat-val">₹${fmt(d.underlying)}</div></div>
          <div class="stat-card"><div class="stat-label">PCR (OI)</div><div class="stat-val ${pcrCls}">${d.pcr != null ? d.pcr.toFixed(2) : "—"}</div></div>
          <div class="stat-card"><div class="stat-label">Max Pain</div><div class="stat-val">${fmt(d.maxPain, 0)}</div></div>
          <div class="stat-card"><div class="stat-label">Top CE OI (R)</div><div class="stat-val down">${fmt(d.topCeOiStrike, 0)}</div></div>
          <div class="stat-card"><div class="stat-label">Top PE OI (S)</div><div class="stat-val up">${fmt(d.topPeOiStrike, 0)}</div></div>
        </div>
      `;

      const maxOi = Math.max(1, ...d.rows.map((r) => Math.max(r.ceOi, r.peOi)));
      ocTableWrap.innerHTML = `
        <table class="oc-table">
          <thead>
            <tr>
              <th>CE OI</th><th>Chg</th><th>IV</th><th>LTP</th>
              <th class="oc-k">STRIKE</th>
              <th>LTP</th><th>IV</th><th>Chg</th><th>PE OI</th>
            </tr>
          </thead>
          <tbody>
            ${d.rows.map((r) => {
              const ceW = ((r.ceOi / maxOi) * 100).toFixed(1);
              const peW = ((r.peOi / maxOi) * 100).toFixed(1);
              const atmCls = r.strike === d.atmStrike ? "atm" : "";
              return `<tr class="${atmCls}">
                <td class="oc-oi-cell"><div class="oc-bar-ce" style="width:${ceW}%"></div>${r.ceOi.toLocaleString("en-IN")}</td>
                <td class="${r.ceChgOi >= 0 ? "up" : "down"}">${r.ceChgOi ? r.ceChgOi.toLocaleString("en-IN") : "0"}</td>
                <td>${r.ceIv ? r.ceIv.toFixed(1) : "—"}</td>
                <td>${r.ceLtp ? r.ceLtp.toFixed(2) : "—"}</td>
                <td class="oc-k">${r.strike.toLocaleString("en-IN")}</td>
                <td>${r.peLtp ? r.peLtp.toFixed(2) : "—"}</td>
                <td>${r.peIv ? r.peIv.toFixed(1) : "—"}</td>
                <td class="${r.peChgOi >= 0 ? "up" : "down"}">${r.peChgOi ? r.peChgOi.toLocaleString("en-IN") : "0"}</td>
                <td class="oc-oi-cell"><div class="oc-bar-pe" style="width:${peW}%"></div>${r.peOi.toLocaleString("en-IN")}</td>
              </tr>`;
            }).join("")}
          </tbody>
        </table>
      `;
    } catch (e) {
      ocTableWrap.innerHTML = `<div class="muted-label" style="padding:14px;color:#f87171;">Error: ${e.message}</div>`;
    } finally {
      ocRefreshBtn.disabled = false;
    }
  }

  if (ocBtn && ocModal) {
    ocBtn.addEventListener("click", async () => {
      await populateOcSymbols();
      ocModal.hidden = false;
    });
    closeOcBtn.addEventListener("click", () => { ocModal.hidden = true; });
    ocModal.addEventListener("click", (e) => { if (e.target === ocModal) ocModal.hidden = true; });
    ocRefreshBtn.addEventListener("click", () => loadOptionChain(false));
    ocSymbolSel.addEventListener("change", () => { ocExpirySel.innerHTML = `<option value="">Nearest Expiry</option>`; });
    ocExpirySel.addEventListener("change", () => loadOptionChain(false));
    ocPlotBtn.addEventListener("click", () => {
      const c = api();
      if (!c || !lastOcData) {
        c?.showToast("Load an option chain first");
        return;
      }
      const d = lastOcData;
      const arr = c.state.drawingsBySymbol[c.state.symbol] || (c.state.drawingsBySymbol[c.state.symbol] = []);
      if (d.topCeOiStrike) arr.push({ type: "hline", price: d.topCeOiStrike, color: "#f23645" });
      if (d.topPeOiStrike) arr.push({ type: "hline", price: d.topPeOiStrike, color: "#089981" });
      if (d.maxPain) arr.push({ type: "hline", price: d.maxPain, color: "#f59e0b" });
      ocModal.hidden = true;
      c.render();
      c.showToast(`Plotted CE OI (${d.topCeOiStrike}), PE OI (${d.topPeOiStrike}), Max Pain (${d.maxPain})`);
    });
  }
  // ================= 15. Pattern Scanner (1D patterns across all loaded symbols) =================
  const psBtn = document.getElementById("patternScannerBtn");
  const psModal = document.getElementById("patternScannerModal");
  const closePsBtn = document.getElementById("closePsBtn");
  const psRefreshBtn = document.getElementById("psRefreshBtn");
  const psStatusBadge = document.getElementById("psStatusBadge");
  const psBody = document.getElementById("psBody");

  async function runPatternScanner() {
    if (!psBody) return;
    if (psStatusBadge) psStatusBadge.textContent = "Scanning…";
    if (psRefreshBtn) psRefreshBtn.disabled = true;
    try {
      const res = await fetch("/api/pattern-scanner");
      const d = await res.json();
      if (!res.ok || !d.ok) throw new Error(d.error || "Scan failed");
      const rows = d.rows || [];
      if (psStatusBadge) psStatusBadge.textContent = `${rows.length} symbol(s)`;
      if (!rows.length) {
        psBody.innerHTML = `<div class="muted-label">No loaded symbols found.</div>`;
        return;
      }
      psBody.innerHTML = rows.map((r) => {
        const badges = (r.patterns || []).length
          ? r.patterns.map((pt) => {
              const bg = pt.dir === "bull" ? "rgba(34,197,94,0.18)" : pt.dir === "bear" ? "rgba(239,68,68,0.18)" : "rgba(148,163,184,0.2)";
              const fg = pt.dir === "bull" ? "#4ade80" : pt.dir === "bear" ? "#f87171" : "#cbd5e1";
              return `<span style="background:${bg};color:${fg};border:1px solid ${fg}44;border-radius:4px;padding:2px 6px;font-size:10.5px;font-weight:700;white-space:nowrap;">${pt.name}</span>`;
            }).join(" ")
          : `<span class="muted-label" style="font-size:11px;">No pattern today</span>`;
        const chgCls = r.changePct >= 0 ? "up" : "down";
        const sgn = r.changePct >= 0 ? "+" : "";
        return `
          <div class="sym-row ps-row" data-sym="${r.symbol}" style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;">
            <div style="min-width:140px;">
              <div class="sym-row-title">${r.label} <span class="${chgCls}" style="font-size:11px;margin-left:4px;">${sgn}${r.changePct.toFixed(2)}%</span></div>
              <div class="sym-row-sub">₹${fmt(r.close)} • ${r.date}</div>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:4px;justify-content:flex-end;">${badges}</div>
          </div>`;
      }).join("");
      psBody.querySelectorAll(".ps-row").forEach((el) => {
        el.addEventListener("click", async () => {
          const sym = el.dataset.sym;
          const c = api();
          if (!c || !sym) return;
          psModal.hidden = true;
          const tfSel = document.getElementById("tfSelect");
          if (tfSel) tfSel.value = "1d";
          c.state.tf = "1d";
          c.state.ov.patterns = true;
          const patChk = document.getElementById("ovPatterns");
          if (patChk) patChk.checked = true;
          await c.switchSymbol(sym);
          c.showToast(`Opened ${sym} on 1D with Chart Patterns ON`);
        });
      });
    } catch (e) {
      if (psStatusBadge) psStatusBadge.textContent = "Error";
      psBody.innerHTML = `<div class="muted-label" style="color:#f87171;">${e.message}</div>`;
    } finally {
      if (psRefreshBtn) psRefreshBtn.disabled = false;
    }
  }

  if (psBtn && psModal) {
    psBtn.addEventListener("click", () => {
      psModal.hidden = false;
      runPatternScanner();
    });
    closePsBtn?.addEventListener("click", () => { psModal.hidden = true; });
    psModal.addEventListener("click", (e) => { if (e.target === psModal) psModal.hidden = true; });
    psRefreshBtn?.addEventListener("click", runPatternScanner);
  }
})();
