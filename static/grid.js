/* Synchronized 2-Row Multi-Index Chart Grid (SENSEX, NIFTY 50, BANKNIFTY) */
(() => {
  "use strict";

  let INDICES = [];

  const MARGIN = { top: 8, right: 72, bottom: 20, left: 6 };

  const shared = {
    endDate: "",
    commonLatest: "",
    syncedTs: null,
    refLine: null, // { time: "09:25", field: "close" }
    psychLevels: false,
    activePanel: null,
  };

  function setActivePanel(p) {
    if (!p || shared.activePanel === p) return;
    shared.activePanel = p;
    panels.forEach((x) => x.card.classList.toggle("focused", x === p));
  }

  function setPanelTool(p, tool) {
    if (!p) return;
    p.tool = tool;
    p.card.querySelectorAll(".ct-btn[data-tool]").forEach((b) =>
      b.classList.toggle("active", b.dataset.tool === tool)
    );
    p.canvas.style.cursor = tool === "crosshair" ? "crosshair" : "cell";
  }

  const panels = [];

  // DOM refs
  const gridEl = document.getElementById("chartsGrid");
  const sharedDateInput = document.getElementById("sharedDateInput");
  const globalTf = document.getElementById("globalTf");
  const globalRange = document.getElementById("globalRange");
  const globalType = document.getElementById("globalType");
  const refTimeInput = document.getElementById("refTimeInput");
  const refPriceSelect = document.getElementById("refPriceSelect");
  const refStatus = document.getElementById("refStatus");

  const fmtNum = (v) =>
    v == null || !Number.isFinite(v)
      ? "—"
      : v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const fmtShortDate = (iso) => {
    if (!iso) return "";
    const p = iso.split("-");
    if (p.length !== 3) return iso;
    const m = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return `${parseInt(p[2], 10)} ${m[parseInt(p[1], 10) - 1] || ""} ${p[0]}`;
  };

  function calcEMA(closes, period) {
    const out = new Array(closes.length).fill(null);
    if (closes.length < period) return out;
    let sum = 0;
    for (let i = 0; i < period; i++) sum += closes[i];
    let prev = sum / period;
    out[period - 1] = prev;
    const k = 2 / (period + 1);
    for (let i = period; i < closes.length; i++) {
      prev = closes[i] * k + prev * (1 - k);
      out[i] = prev;
    }
    return out;
  }

  function calcSessionVwap(candles) {
    const out = new Array(candles.length).fill(null);
    let cur = null, sum = 0, cnt = 0;
    for (let i = 0; i < candles.length; i++) {
      if (candles[i].date !== cur) { cur = candles[i].date; sum = 0; cnt = 0; }
      sum += (candles[i].high + candles[i].low + candles[i].close) / 3;
      out[i] = sum / ++cnt;
    }
    return out;
  }

  function calcSR(candles) {
    if (candles.length < 20) return [];
    const slice = candles.length > 1500 ? candles.slice(candles.length - 1500) : candles;
    const win = Math.max(3, Math.min(7, Math.floor(slice.length / 40)));
    const pivots = [];
    for (let i = win; i < slice.length - win; i++) {
      let isH = true, isL = true;
      for (let j = i - win; j <= i + win; j++) {
        if (j === i) continue;
        if (slice[j].high >= slice[i].high) isH = false;
        if (slice[j].low <= slice[i].low) isL = false;
      }
      if (isH) pivots.push({ price: slice[i].high, type: "R" });
      if (isL) pivots.push({ price: slice[i].low, type: "S" });
    }
    if (!pivots.length) return [];
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < slice.length; i++) {
      if (slice[i].low < lo) lo = slice[i].low;
      if (slice[i].high > hi) hi = slice[i].high;
    }
    const tol = Math.max((hi - lo) * 0.03, 1);
    pivots.sort((a, b) => a.price - b.price);
    const clusters = [];
    for (const p of pivots) {
      const last = clusters[clusters.length - 1];
      if (last && Math.abs(p.price - last.price) <= tol) {
        last.sum += p.price; last.count++; last.price = last.sum / last.count;
      } else {
        clusters.push({ price: p.price, sum: p.price, count: 1, type: p.type });
      }
    }
    clusters.sort((a, b) => b.count - a.count);
    return clusters.slice(0, 4);
  }

  function createPanel(cfg, isSpan2) {
    const card = document.createElement("section");
    card.className = "chart-card" + (isSpan2 ? " span-2" : "");
    card.innerHTML = `
      <div class="card-head">
        <div class="card-title-wrap">
          <span class="card-idx">${cfg.num}</span>
          <select class="c-select" data-role="sympick" title="Switch symbol for this chart card"></select>
          <span class="card-chg" data-role="chg">—</span>
          <span class="card-price" data-role="price">₹—</span>
          <button type="button" class="c-btn card-fold-btn" data-act="fold" title="Hide / Show this chart's toolbar" style="padding:1px 5px;font-size:9.5px;margin-left:auto;">▲</button>
        </div>
        <div class="card-controls">
          <button class="c-btn active-soft" data-tf="5m">5m</button>
          <button class="c-btn" data-tf="15m">15m</button>
          <select class="c-select" data-role="type">
            <option value="candles" selected>Candles</option>
            <option value="hollow">Hollow</option>
            <option value="line">Line</option>
            <option value="area">Area</option>
          </select>
          <button class="c-btn" data-act="save" title="Save drawings for this symbol">Save</button>
          <button class="c-btn danger" data-act="cleard" title="Clear drawings for this symbol">Del</button>
          <button class="c-btn active-soft" data-act="auto" title="Auto Y-Scale">Auto</button>
          <button class="c-btn tools-toggle-btn" data-act="tools" title="Show / Hide Drawing Tools">✎</button>
          <button class="c-btn" data-act="reset" title="Reset chart zoom, pan &amp; Y-scale">↺ Reset</button>
        </div>
      </div>
      <div class="card-sub">
        <div class="card-ohlc" data-role="ohlc">Loading…</div>
        <div class="card-ov">
          <label class="gov-chk"><input type="checkbox" data-ov="ema9" /><span class="sw sw-ema9"></span>EMA 9</label>
          <label class="gov-chk"><input type="checkbox" data-ov="ema21" /><span class="sw sw-ema21"></span>EMA 21</label>
          <label class="gov-chk"><input type="checkbox" data-ov="vwap" /><span class="sw sw-vwap"></span>VWAP*</label>
          <label class="gov-chk"><input type="checkbox" data-ov="sr" /><span class="sw sw-sr"></span>S/R</label>
        </div>
      </div>
      <div class="card-body tools-hidden">
        <div class="card-tools">
          <button class="ct-btn active" data-tool="crosshair" title="Crosshair">
            <svg viewBox="0 0 24 24" width="13" height="13" stroke="currentColor" stroke-width="2" fill="none"><line x1="12" y1="3" x2="12" y2="21"/><line x1="3" y1="12" x2="21" y2="12"/></svg>
          </button>
          <button class="ct-btn" data-tool="range" title="Range Measure">
            <svg viewBox="0 0 24 24" width="13" height="13" stroke="currentColor" stroke-width="1.8" fill="none"><path d="M16 3l5 5-13 13-5-5L16 3z"/></svg>
          </button>
          <button class="ct-btn" data-tool="trend" title="Trendline">
            <svg viewBox="0 0 24 24" width="13" height="13" stroke="currentColor" stroke-width="2" fill="none"><line x1="5" y1="19" x2="19" y2="5"/><circle cx="5" cy="19" r="2"/><circle cx="19" cy="5" r="2"/></svg>
          </button>
          <button class="ct-btn" data-tool="hline" title="Horizontal Line">
            <svg viewBox="0 0 24 24" width="13" height="13" stroke="currentColor" stroke-width="2" fill="none"><line x1="3" y1="12" x2="21" y2="12"/><circle cx="12" cy="12" r="2"/></svg>
          </button>
          <button class="ct-btn" data-tool="rect" title="Rectangle">
            <svg viewBox="0 0 24 24" width="13" height="13" stroke="currentColor" stroke-width="1.8" fill="none"><rect x="4" y="6" width="16" height="12" rx="1"/></svg>
          </button>
          <button class="ct-btn" data-tool="fib" title="Fibonacci Retracement (F / 6)">
            <svg viewBox="0 0 24 24" width="13" height="13" stroke="currentColor" stroke-width="1.8" fill="none"><line x1="3" y1="5" x2="21" y2="5"/><line x1="3" y1="10" x2="21" y2="10"/><line x1="3" y1="15" x2="21" y2="15"/><line x1="3" y1="19" x2="21" y2="19"/></svg>
          </button>
          <button class="ct-btn" data-tool="vline" title="Vertical Line (V / 7)">
            <svg viewBox="0 0 24 24" width="13" height="13" stroke="currentColor" stroke-width="1.8" fill="none"><line x1="12" y1="3" x2="12" y2="21" stroke-dasharray="3 2"/></svg>
          </button>
          <button class="ct-btn" data-tool="ray" title="Extended Ray (E / 8)">
            <svg viewBox="0 0 24 24" width="13" height="13" stroke="currentColor" stroke-width="1.8" fill="none"><line x1="4" y1="18" x2="20" y2="6"/><polyline points="15 6 20 6 20 11"/></svg>
          </button>
          <button class="ct-btn" data-tool="position" title="Long/Short R:R 1:2 (L / 9)">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none"><rect x="4" y="4" width="16" height="8" fill="rgba(34,197,94,0.25)" stroke="#4ade80"/><rect x="4" y="12" width="16" height="8" fill="rgba(239,68,68,0.25)" stroke="#f87171"/></svg>
          </button>
          <button class="ct-btn" data-tool="text" title="Text Note (N / 0)">
            <svg viewBox="0 0 24 24" width="13" height="13" stroke="currentColor" stroke-width="2" fill="none"><polyline points="5 7 5 5 19 5 19 7"/><line x1="12" y1="5" x2="12" y2="19"/><line x1="8" y1="19" x2="16" y2="19"/></svg>
          </button>
          <div class="ct-spacer"></div>
          <button class="ct-btn" data-act="undo" title="Undo Last Drawing">
            <svg viewBox="0 0 24 24" width="13" height="13" stroke="currentColor" stroke-width="2" fill="none"><path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>
          </button>
          <button class="ct-btn" data-act="dellast" title="Delete Last Drawing">
            <svg viewBox="0 0 24 24" width="13" height="13" stroke="currentColor" stroke-width="1.9" fill="none"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>
          </button>
        </div>
        <div class="canvas-wrap"><canvas></canvas><button type="button" class="g-step-btn prev" data-step="-1" title="Step 1 candle back (hold to repeat)">◀</button><button type="button" class="g-step-btn next" data-step="1" title="Step 1 candle forward (hold to repeat)">▶</button></div>
      </div>
    `;
    gridEl.appendChild(card);

    const panel = {
      cfg,
      card,
      canvas: card.querySelector("canvas"),
      ctx: card.querySelector("canvas").getContext("2d"),
      wrap: card.querySelector(".canvas-wrap"),
      chgEl: card.querySelector('[data-role="chg"]'),
      priceEl: card.querySelector('[data-role="price"]'),
      ohlcEl: card.querySelector('[data-role="ohlc"]'),
      typeSel: card.querySelector('[data-role="type"]'),
      symPick: card.querySelector('[data-role="sympick"]'),
      autoBtn: card.querySelector('[data-act="auto"]'),
      tf: "5m",
      range: "2D",
      chartType: "candles",
      autoScale: true,
      candles: [],
      tsIndex: new Map(),
      prevClose: null,
      ema9: [],
      ema21: [],
      vwap: [],
      sr: [],
      ov: { ema9: false, ema21: false, vwap: false, sr: false },
      viewStart: 0,
      viewEnd: 50,
      yZoom: 1,
      yPan: 0,
      yMin: 0,
      yMax: 100,
      hoverX: -1,
      hoverY: -1,
      dragging: false,
      dragMode: null,
      dragStartX: 0,
      dragStartY: 0,
      origStart: 0,
      origEnd: 0,
      origYZoom: 1,
      origYPan: 0,
      tool: "crosshair",
      drawings: [],
      activeDrawing: null,
    };

    wirePanel(panel);
    return panel;
  }

  function resetPanelView(p) {
    const n = p.candles.length;
    const intraday = ["1m", "5m", "15m", "30m", "1h"].includes(p.tf);
    const padR = Math.max(2, Math.min(6, n * 0.02));
    if (intraday && n > 260) {
      p.viewStart = n - 220;
      p.viewEnd = n - 0.5 + padR;
    } else {
      p.viewStart = -0.5;
      p.viewEnd = Math.max(10, n - 0.5 + padR);
    }
    p.yZoom = 1;
    p.yPan = 0;
    p.autoScale = true;
    p.autoBtn.classList.add("active-soft");
  }

  function distToSegment(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-6) return Math.hypot(px - x1, py - y1);
    const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  }

  function hitTestPanelDrawing(p, x, y, plotW, plotH) {
    const left = MARGIN.left, right = MARGIN.left + plotW;
    const top = MARGIN.top, bottom = MARGIN.top + plotH;
    const span = (p.viewEnd - p.viewStart) || 1;
    const ySpan = (p.yMax - p.yMin) || 1;
    const toX = (i) => MARGIN.left + ((i - p.viewStart) / span) * plotW;
    const toY = (pr) => MARGIN.top + (1 - (pr - p.yMin) / ySpan) * plotH;
    for (let i = p.drawings.length - 1; i >= 0; i--) {
      const d = p.drawings[i];
      if (!d) continue;
      if (d.type === "hline") {
        if (Math.abs(y - toY(d.price)) <= 7 && x >= left && x <= right) return { index: i, mode: "move", cursor: "ns-resize" };
      } else if (d.type === "vline") {
        if (Math.abs(x - toX(d.idx)) <= 7 && y >= top && y <= bottom) return { index: i, mode: "move", cursor: "ew-resize" };
      } else if (d.type === "text") {
        const tx = toX(d.idx), ty = toY(d.price);
        const tw = Math.max(48, (d.text || "Note").length * 7 + 14);
        if (x >= tx - 8 && x <= tx + tw && y >= ty - 14 && y <= ty + 14) return { index: i, mode: "move", cursor: "move" };
      } else if (d.i1 != null && d.p1 != null && d.i2 != null && d.p2 != null) {
        const x1 = toX(d.i1), y1 = toY(d.p1), x2 = toX(d.i2), y2 = toY(d.p2);
        if (Math.hypot(x - x1, y - y1) <= 10) return { index: i, mode: "p1", cursor: "grab" };
        if (Math.hypot(x - x2, y - y2) <= 10) return { index: i, mode: "p2", cursor: "grab" };
        if (d.type === "trend") {
          if (distToSegment(x, y, x1, y1, x2, y2) <= 7) return { index: i, mode: "move", cursor: "move" };
        } else if (d.type === "ray") {
          const dx = x2 - x1, dy = y2 - y1;
          const len = Math.hypot(dx, dy);
          if (len > 1) {
            const ex = x1 + (dx / len) * (plotW * 2);
            const ey = y1 + (dy / len) * (plotW * 2);
            if (distToSegment(x, y, x1, y1, ex, ey) <= 7) return { index: i, mode: "move", cursor: "move" };
          }
        } else {
          const minX = Math.min(x1, x2) - 4, maxX = Math.max(x1, x2) + 4;
          const minY = Math.min(y1, y2) - 4, maxY = Math.max(y1, y2) + 4;
          if (x >= minX && x <= maxX && y >= minY && y <= maxY) return { index: i, mode: "move", cursor: "move" };
        }
      }
    }
    return null;
  }

  let _rafDrawAll = 0;
  function scheduleDrawAll() {
    if (_rafDrawAll) return;
    _rafDrawAll = requestAnimationFrame(() => {
      _rafDrawAll = 0;
      panels.forEach(drawPanel);
    });
  }

  function recomputePanel(p) {
    const closes = p.candles.map((c) => c.close);
    p.ema9 = calcEMA(closes, 9);
    p.ema21 = calcEMA(closes, 21);
    p.vwap = calcSessionVwap(p.candles);
    p.sr = calcSR(p.candles);
  }

  async function loadPanel(p) {
    const qs = new URLSearchParams({
      symbol: p.cfg.id,
      tf: p.tf,
      range: p.range,
    });
    if (shared.endDate) qs.set("end", shared.endDate);
    try {
      const res = await fetch(`/api/candles?${qs.toString()}`);
      const d = await res.json();
      p.candles = d.candles || [];
      p.prevClose = d.prevClose;
      p.tsIndex = new Map();
      p.candles.forEach((c, i) => p.tsIndex.set(c.ts, i));
      recomputePanel(p);
      try {
        const dr = await fetch(`/api/drawings?symbol=${encodeURIComponent(p.cfg.id)}`);
        const dj = await dr.json();
        p.drawings = Array.isArray(dj.drawings) ? dj.drawings : [];
      } catch {
        p.drawings = [];
      }
      resetPanelView(p);
      updatePanelHeader(p);
      drawPanel(p);
    } catch (e) {
      p.ohlcEl.textContent = "Failed to load";
      console.error(e);
    }
  }

  function updatePanelHeader(p) {
    if (!p.candles.length) {
      p.priceEl.textContent = "₹—";
      p.chgEl.textContent = "—";
      return;
    }
    const last = p.candles[p.candles.length - 1].close;
    p.priceEl.textContent = "₹" + fmtNum(last);
    if (p.prevClose) {
      const pct = ((last - p.prevClose) / p.prevClose) * 100;
      p.chgEl.textContent = `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`;
      p.chgEl.className = `card-chg ${pct >= 0 ? "up" : "down"}`;
    }
  }

  function drawPanel(p) {
    const rect = p.wrap.getBoundingClientRect();
    const w = Math.max(180, Math.floor(rect.width));
    const h = Math.max(120, Math.floor(rect.height));
    const dpr = window.devicePixelRatio || 1;
    if (p.canvas.width !== w * dpr || p.canvas.height !== h * dpr) {
      p.canvas.width = w * dpr;
      p.canvas.height = h * dpr;
      p.canvas.style.width = w + "px";
      p.canvas.style.height = h + "px";
    }
    const ctx = p.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const isLight = document.documentElement.dataset.theme === "light";
    ctx.fillStyle = isLight ? "#f7f9fc" : "#0b1019";
    ctx.fillRect(0, 0, w, h);

    if (!p.candles.length) {
      ctx.fillStyle = isLight ? "#64748b" : "#64748b";
      ctx.font = "12px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(`No ${p.tf} data for ${shared.endDate || "this date"} (try 1D or click Latest)`, w / 2, h / 2);
      return;
    }

    const plotW = w - MARGIN.left - MARGIN.right;
    const plotH = h - MARGIN.top - MARGIN.bottom;
    const i0 = Math.max(0, Math.floor(p.viewStart));
    const i1 = Math.min(p.candles.length - 1, Math.ceil(p.viewEnd));
    const span = p.viewEnd - p.viewStart;

    let lo = Infinity, hi = -Infinity;
    for (let i = i0; i <= i1; i++) {
      const c = p.candles[i];
      if (c.low < lo) lo = c.low;
      if (c.high > hi) hi = c.high;
    }
    if (!Number.isFinite(lo) || hi === lo) { lo = lo || 0; hi = lo + 50; }
    const pad = (hi - lo) * 0.08;
    lo -= pad; hi += pad;
    const mid = (lo + hi) / 2;
    const half = ((hi - lo) / 2) * p.yZoom;
    const yMin = mid - half + p.yPan;
    const yMax = mid + half + p.yPan;
    p.yMin = yMin;
    p.yMax = yMax;

    const idxToX = (idx) => MARGIN.left + ((idx - p.viewStart) / span) * plotW;
    const pToY = (val) => MARGIN.top + (1 - (val - yMin) / (yMax - yMin)) * plotH;

    // Grid & Y labels
    ctx.font = "10px ui-monospace, monospace";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (let k = 0; k <= 4; k++) {
      const v = yMin + (k / 4) * (yMax - yMin);
      const y = Math.round(pToY(v)) + 0.5;
      ctx.strokeStyle = isLight ? "#e2e8f0" : "#141d2c";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(MARGIN.left, y);
      ctx.lineTo(MARGIN.left + plotW, y);
      ctx.stroke();
      ctx.fillStyle = isLight ? "#475569" : "#7b8ca6";
      ctx.fillText(v.toFixed(1), MARGIN.left + plotW + 6, y);
    }

    ctx.save();
    ctx.beginPath();
    ctx.rect(MARGIN.left, MARGIN.top, plotW, plotH);
    ctx.clip();

    // Day separators
    const intraday = ["1m", "5m", "15m", "30m", "1h"].includes(p.tf);
    const visCount = i1 - i0 + 1;
    const dayMarks = [];
    if (intraday && visCount <= 1200) {
      for (let i = i0; i <= i1; i++) {
        if (i > 0 && p.candles[i].date !== p.candles[i - 1].date) {
          const x = Math.round(idxToX(i)) + 0.5;
          ctx.save();
          ctx.setLineDash([3, 3]);
          ctx.strokeStyle = isLight ? "#cbd5e1" : "#223047";
          ctx.beginPath();
          ctx.moveTo(x, MARGIN.top);
          ctx.lineTo(x, MARGIN.top + plotH);
          ctx.stroke();
          ctx.restore();
          dayMarks.push({ x, date: p.candles[i].date });
        }
      }
    }

    // Psychological round-number levels
    if (shared.psychLevels) {
      const ySpan = yMax - yMin;
      const isLarge = p.cfg.id === "BANKNIFTY" || p.cfg.id === "SENSEX";
      let step = isLarge ? 500 : 100;
      let major = isLarge ? 1000 : 500;
      if (!isLarge) {
        if (ySpan > 3500) { step = 1000; major = 2000; }
        else if (ySpan > 1800) { step = 500; major = 1000; }
        else if (ySpan < 180) { step = 50; major = 100; }
      } else {
        if (ySpan > 12000) { step = 2000; major = 5000; }
        else if (ySpan > 6000) { step = 1000; major = 2000; }
        else if (ySpan < 450) { step = 100; major = 500; }
      }
      const firstLv = Math.ceil(yMin / step) * step;
      const isLightTheme = document.documentElement.dataset.theme === "light";
      ctx.save();
      ctx.font = "bold 9.5px ui-monospace, monospace";
      ctx.textAlign = "left";
      ctx.textBaseline = "bottom";
      for (let lv = firstLv; lv <= yMax; lv += step) {
        const y = Math.round(pToY(lv)) + 0.5;
        const isMajor = lv % major === 0;
        ctx.setLineDash(isMajor ? [7, 4] : [3, 4]);
        ctx.strokeStyle = isMajor
          ? (isLightTheme ? "rgba(180, 83, 9, 0.90)" : "rgba(251, 191, 36, 0.88)")
          : (isLightTheme ? "rgba(180, 83, 9, 0.50)" : "rgba(245, 158, 11, 0.52)");
        ctx.lineWidth = isMajor ? 1.7 : 1.1;
        ctx.beginPath();
        ctx.moveTo(MARGIN.left, y);
        ctx.lineTo(MARGIN.left + plotW, y);
        ctx.stroke();
        ctx.fillStyle = isMajor
          ? (isLightTheme ? "#92400e" : "#fde047")
          : (isLightTheme ? "rgba(146, 64, 14, 0.82)" : "rgba(252, 211, 77, 0.80)");
        ctx.fillText(lv.toLocaleString("en-IN"), MARGIN.left + 6, y - 2);
      }
      ctx.restore();
    }

    // S/R levels
    if (p.ov.sr) {
      ctx.save();
      ctx.setLineDash([4, 4]);
      for (const lv of p.sr) {
        const y = pToY(lv.price);
        ctx.strokeStyle = lv.type === "R" ? "rgba(248,113,113,0.45)" : "rgba(56,189,248,0.45)";
        ctx.beginPath();
        ctx.moveTo(MARGIN.left, y);
        ctx.lineTo(MARGIN.left + plotW, y);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Series
    if (p.chartType === "line" || p.chartType === "area") {
      ctx.beginPath();
      let started = false, fx = 0, lx = 0;
      const step = Math.max(1, Math.floor(visCount / Math.max(300, plotW)));
      for (let i = i0; i <= i1; i += step) {
        const x = idxToX(i), y = pToY(p.candles[i].close);
        if (!started) { ctx.moveTo(x, y); fx = x; started = true; } else ctx.lineTo(x, y);
        lx = x;
      }
      ctx.strokeStyle = p.cfg.color;
      ctx.lineWidth = 1.6;
      ctx.stroke();
      if (p.chartType === "area" && started) {
        ctx.lineTo(lx, MARGIN.top + plotH);
        ctx.lineTo(fx, MARGIN.top + plotH);
        ctx.closePath();
        const g = ctx.createLinearGradient(0, MARGIN.top, 0, MARGIN.top + plotH);
        g.addColorStop(0, "rgba(56,189,248,0.22)");
        g.addColorStop(1, "rgba(56,189,248,0.0)");
        ctx.fillStyle = g;
        ctx.fill();
      }
    } else if (visCount > plotW * 1.5) {
      const buckets = Math.max(1, Math.floor(plotW));
      const perPx = visCount / buckets;
      for (let b = 0; b < buckets; b++) {
        const s = i0 + Math.floor(b * perPx);
        const e = Math.min(i1, i0 + Math.floor((b + 1) * perPx));
        if (s > i1) break;
        let bhi = -Infinity, blo = Infinity;
        for (let i = s; i <= e; i++) {
          if (p.candles[i].high > bhi) bhi = p.candles[i].high;
          if (p.candles[i].low < blo) blo = p.candles[i].low;
        }
        const x = MARGIN.left + b + 0.5;
        ctx.strokeStyle = p.candles[e].close >= p.candles[s].open ? "#22c55e" : "#ef4444";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, pToY(bhi));
        ctx.lineTo(x, pToY(blo));
        ctx.stroke();
      }
    } else {
      const bw = Math.max(1.5, Math.min(12, (plotW / span) * 0.66));
      for (let i = i0; i <= i1; i++) {
        const c = p.candles[i];
        const x = idxToX(i);
        const yO = pToY(c.open), yC = pToY(c.close), yH = pToY(c.high), yL = pToY(c.low);
        const up = c.close >= c.open;
        const col = up ? "#22c55e" : "#ef4444";
        ctx.strokeStyle = col;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.round(x) + 0.5, yH);
        ctx.lineTo(Math.round(x) + 0.5, yL);
        ctx.stroke();
        const top = Math.min(yO, yC);
        const bh = Math.max(1.2, Math.abs(yC - yO));
        if (p.chartType === "hollow" && up) {
          ctx.fillStyle = isLight ? "#f7f9fc" : "#0b1019";
          ctx.fillRect(x - bw / 2, top, bw, bh);
          ctx.strokeRect(x - bw / 2, top, bw, bh);
        } else {
          ctx.fillStyle = col;
          ctx.fillRect(x - bw / 2, top, bw, bh);
        }
      }
    }

    // Overlays
    const drawOv = (arr, col, dashed = false) => {
      ctx.save();
      if (dashed) ctx.setLineDash([4, 3]);
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      let st = false;
      for (let i = i0; i <= i1; i++) {
        const v = arr[i];
        if (v == null) { st = false; continue; }
        const x = idxToX(i), y = pToY(v);
        if (!st) { ctx.moveTo(x, y); st = true; } else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.restore();
    };
    if (p.ov.ema9) drawOv(p.ema9, "#f59e0b");
    if (p.ov.ema21) drawOv(p.ema21, "#a855f7");
    if (p.ov.vwap) drawOv(p.vwap, "#ec4899", true);

    // User drawings on this card
    const dList = p.activeDrawing ? [...p.drawings, p.activeDrawing] : p.drawings;
    for (const d of dList) {
      if (d.type === "hline") {
        const y = pToY(d.price);
        ctx.strokeStyle = d.color || "#38bdf8";
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(MARGIN.left, y);
        ctx.lineTo(MARGIN.left + plotW, y);
        ctx.stroke();
      } else if (d.type === "trend") {
        const x1 = idxToX(d.i1), y1 = pToY(d.p1);
        const x2 = idxToX(d.i2), y2 = pToY(d.p2);
        const isSel = p.drawings.indexOf(d) === p.selectedDrawIdx;
        ctx.strokeStyle = isSel ? "#fde047" : (d.color || "#38bdf8");
        ctx.lineWidth = isSel ? 2.2 : 1.7;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        if (isSel || d === p.activeDrawing) {
          for (const [ax, ay] of [[x1, y1], [x2, y2]]) {
            ctx.fillStyle = "#0f172a";
            ctx.strokeStyle = isSel ? "#fde047" : "#38bdf8";
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.arc(ax, ay, 4, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
          }
        }
      } else if (d.type === "rect" || d.type === "range") {
        const x1 = idxToX(d.i1), y1 = pToY(d.p1);
        const x2 = idxToX(d.i2), y2 = pToY(d.p2);
        const isUp = d.p2 >= d.p1;
        ctx.fillStyle = d.type === "range"
          ? isUp ? "rgba(34,197,94,0.14)" : "rgba(239,68,68,0.14)"
          : "rgba(56,189,248,0.12)";
        ctx.strokeStyle = d.type === "range"
          ? isUp ? "#4ade80" : "#f87171"
          : "#38bdf8";
        ctx.lineWidth = 1.1;
        ctx.fillRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
        ctx.strokeRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
        if (d.type === "range") {
          const diff = d.p2 - d.p1;
          const pct = d.p1 ? (diff / d.p1) * 100 : 0;
          const idxA = Math.max(0, Math.min(p.candles.length - 1, Math.round(Math.min(d.i1, d.i2))));
          const idxB = Math.max(0, Math.min(p.candles.length - 1, Math.round(Math.max(d.i1, d.i2))));
          const bars = Math.abs(idxB - idxA);
          const cA = p.candles[idxA];
          const cB = p.candles[idxB];
          const isIntra = ["1m", "5m", "15m", "30m", "1h"].includes(p.tf);
          const fmtS = (c) => (!c ? "" : isIntra ? `${fmtShortDate(c.date)} ${c.time}` : fmtShortDate(c.date));
          const lbl1 = `${diff >= 0 ? "+" : ""}${diff.toFixed(1)} (${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%) • ${bars} bars`;
          const lbl2 = cA && cB ? `${fmtS(cA)} → ${fmtS(cB)}` : "";
          ctx.font = "bold 9.5px ui-monospace, monospace";
          const w1 = ctx.measureText(lbl1).width;
          ctx.font = "9px ui-monospace, monospace";
          const w2 = lbl2 ? ctx.measureText(lbl2).width : 0;
          const bw = Math.max(w1, w2) + 12;
          const bh = lbl2 ? 30 : 18;
          const lx = Math.max(MARGIN.left + bw / 2 + 2, Math.min(MARGIN.left + plotW - bw / 2 - 2, (x1 + x2) / 2));
          const boxTop = Math.min(y1, y2);
          const boxBot = Math.max(y1, y2);
          let ly = boxBot + bh / 2 + 8;
          if (ly + bh / 2 > MARGIN.top + plotH - 2) {
            ly = boxTop - bh / 2 - 8;
          }
          ly = Math.max(MARGIN.top + bh / 2 + 2, Math.min(MARGIN.top + plotH - bh / 2 - 2, ly));
          ctx.fillStyle = "rgba(15, 23, 42, 0.94)";
          ctx.strokeStyle = isUp ? "#4ade80" : "#f87171";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.roundRect(lx - bw / 2, ly - bh / 2, bw, bh, 4);
          ctx.fill();
          ctx.stroke();
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.font = "bold 9.5px ui-monospace, monospace";
          ctx.fillStyle = isUp ? "#4ade80" : "#f87171";
          ctx.fillText(lbl1, lx, lbl2 ? ly - 6 : ly);
          if (lbl2) {
            ctx.font = "9px ui-monospace, monospace";
            ctx.fillStyle = "#cbd5e1";
            ctx.fillText(lbl2, lx, ly + 7);
          }
        }
      } else if (d.type === "fib") {
        const x1 = idxToX(Math.min(d.i1, d.i2));
        const x2 = Math.max(idxToX(Math.max(d.i1, d.i2)), x1 + 78);
        const diff = d.p2 - d.p1;
        // Subtle TradingView golden zone fill (0.382 – 0.618)
        const y382 = pToY(d.p2 - diff * 0.382);
        const y618 = pToY(d.p2 - diff * 0.618);
        ctx.fillStyle = "rgba(245, 158, 11, 0.08)";
        ctx.fillRect(x1, Math.min(y382, y618), x2 - x1, Math.abs(y618 - y382));
        ctx.font = "9px ui-monospace, monospace";
        ctx.textAlign = "left";
        ctx.textBaseline = "bottom";
        const fibCols = { 0: "#94a3b8", 0.236: "#f87171", 0.382: "#fb923c", 0.5: "#facc15", 0.618: "#4ade80", 0.786: "#38bdf8", 1: "#94a3b8" };
        for (const lv of [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1]) {
          const pr = d.p2 - diff * lv;
          const y = pToY(pr);
          ctx.strokeStyle = fibCols[lv] || "rgba(148,163,184,0.55)";
          ctx.lineWidth = lv === 0.618 || lv === 0.5 ? 1.3 : 1;
          ctx.beginPath();
          ctx.moveTo(x1, y);
          ctx.lineTo(x2, y);
          ctx.stroke();
          ctx.fillStyle = fibCols[lv] || "#cbd5e1";
          ctx.fillText(`${(lv * 100).toFixed(1)}% (${pr.toFixed(1)})`, x1 + 3, y - 1);
        }
      } else if (d.type === "vline") {
        const x = Math.round(idxToX(d.idx)) + 0.5;
        ctx.save();
        ctx.setLineDash([4, 3]);
        ctx.strokeStyle = d.color || "#c084fc";
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(x, MARGIN.top);
        ctx.lineTo(x, MARGIN.top + plotH);
        ctx.stroke();
        ctx.restore();
      } else if (d.type === "ray") {
        const x1 = idxToX(d.i1), y1 = pToY(d.p1);
        const x2 = idxToX(d.i2), y2 = pToY(d.p2);
        let ex = x2, ey = y2;
        const dx = x2 - x1;
        if (Math.abs(dx) > 1) {
          ex = dx > 0 ? MARGIN.left + plotW : MARGIN.left;
          ey = y1 + ((y2 - y1) / dx) * (ex - x1);
        }
        ctx.strokeStyle = d.color || "#38bdf8";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(ex, ey);
        ctx.stroke();
      } else if (d.type === "position") {
        const x1 = idxToX(Math.min(d.i1, d.i2));
        const x2 = Math.max(idxToX(Math.max(d.i1, d.i2)), x1 + 75);
        const entry = d.p1, target = d.p2, reward = target - entry, isLong = reward >= 0;
        const risk = Math.abs(reward) * 0.5;
        const stop = isLong ? entry - risk : entry + risk;
        const yE = pToY(entry), yT = pToY(target), yS = pToY(stop);
        ctx.fillStyle = "rgba(34,197,94,0.16)";
        ctx.fillRect(x1, Math.min(yE, yT), x2 - x1, Math.abs(yT - yE));
        ctx.strokeStyle = "#4ade80";
        ctx.strokeRect(x1, Math.min(yE, yT), x2 - x1, Math.abs(yT - yE));
        ctx.fillStyle = "rgba(239,68,68,0.16)";
        ctx.fillRect(x1, Math.min(yE, yS), x2 - x1, Math.abs(yS - yE));
        ctx.strokeStyle = "#f87171";
        ctx.strokeRect(x1, Math.min(yE, yS), x2 - x1, Math.abs(yS - yE));
        ctx.font = "bold 9px ui-monospace, monospace";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillStyle = "#4ade80";
        ctx.fillText(`${isLong ? "LONG" : "SHORT"} TGT ${target.toFixed(0)} (${reward >= 0 ? "+" : ""}${reward.toFixed(0)})`, x1 + 4, (yE + yT) / 2);
        ctx.fillStyle = "#f87171";
        ctx.fillText(`SL ${stop.toFixed(0)} (R:R 1:2)`, x1 + 4, (yE + yS) / 2);
      } else if (d.type === "text") {
        const x = idxToX(d.idx), y = pToY(d.price);
        const txt = d.text || "Note";
        ctx.font = "bold 10px -apple-system, Segoe UI, sans-serif";
        const tw = ctx.measureText(txt).width + 10;
        ctx.fillStyle = "rgba(15,23,42,0.92)";
        ctx.strokeStyle = "#38bdf8";
        ctx.beginPath();
        ctx.roundRect(x - 3, y - 9, tw, 18, 4);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "#f1f5f9";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(txt, x + 2, y);
      }
    }

    // OI Analysis, Strategy Level, Red ±0.12% SL & Yesterday (PDH/PDL/PDC) levels
    // Drawn with clear visual hierarchy + non-overlapping pill stacking
    const oiLines = Array.isArray(p.oiPlotLevels) ? p.oiPlotLevels : [];
    const shortTag = (lbl) => {
      const s = String(lbl || "");
      if (/^Strategy Level|^09:25/.test(s)) return "Strat";
      if (/SL \+/.test(s)) { const m = s.match(/\(([+-]?[\d.]+)/); return m ? `SL+ ${m[1]}` : "SL+"; }
      if (/SL -/.test(s)) { const m = s.match(/\(([+-]?[\d.]+)/); return m ? `SL- ${m[1]}` : "SL-"; }
      if (/Broken Sup/.test(s)) return "B-Sup";
      if (/Broken Res/.test(s)) return "B-Res";
      if (/CE Res/.test(s)) return "Res";
      if (/PE Sup/.test(s)) return "Sup";
      if (/Max Pain/.test(s)) return "MP";
      if (/^PDH/.test(s)) return "PDH";
      if (/^PDL/.test(s)) return "PDL";
      if (/^PDC/.test(s)) return "PDC";
      return s.slice(0, 6);
    };
    const oiVisible = oiLines
      .filter((lv) => lv.price != null && lv.price >= yMin && lv.price <= yMax)
      .map((lv) => ({ lv, ly: Math.round(pToY(lv.price)) + 0.5 }));
    const oiOrdered = [
      ...oiVisible.filter((x) => x.lv.group === "pd"),
      ...oiVisible.filter((x) => x.lv.group !== "pd"),
    ];
    const stackGridPills = (items, minGap, minY, maxY) => {
      const sorted = items.map((x) => ({ ...x, py: x.ly })).sort((a, b) => a.py - b.py);
      for (let i = 1; i < sorted.length; i++) {
        if (sorted[i].py - sorted[i - 1].py < minGap) sorted[i].py = sorted[i - 1].py + minGap;
      }
      for (let i = sorted.length - 1; i >= 0; i--) {
        if (sorted[i].py > maxY) sorted[i].py = maxY;
        if (i < sorted.length - 1 && sorted[i + 1].py - sorted[i].py < minGap) sorted[i].py = sorted[i + 1].py - minGap;
      }
      for (const it of sorted) if (it.py < minY) it.py = minY;
      return sorted;
    };
    const oiStacked = oiOrdered.length
      ? stackGridPills(oiOrdered, 15, MARGIN.top + 8, MARGIN.top + plotH - 8)
      : [];
    if (oiOrdered.length) {
      ctx.save();
      for (const item of oiOrdered) {
        const { lv, ly } = item;
        let x1 = MARGIN.left;
        let x2 = MARGIN.left + plotW;
        let showDot = false;
        if (lv.group === "pd") {
          if (lv.startTs && p.tsIndex && p.tsIndex.has(lv.startTs)) {
            const rawX = idxToX(p.tsIndex.get(lv.startTs));
            if (rawX > MARGIN.left + plotW) { item.skipLine = true; continue; }
            if (rawX >= MARGIN.left) { x1 = rawX; showDot = true; }
          }
          if (lv.endDate) {
            let eIdx = -1;
            for (let k = p.candles.length - 1; k >= 0; k--) {
              if (p.candles[k].date <= lv.endDate) { eIdx = k; break; }
            }
            if (eIdx >= 0) {
              const rawE = idxToX(eIdx);
              x2 = Math.min(MARGIN.left + plotW, Math.max(x1, rawE));
            }
          }
        }
        item.x1 = x1;
        item.x2 = x2;
        ctx.setLineDash(lv.dash || [6, 4]);
        ctx.strokeStyle = lv.color;
        ctx.lineWidth = lv.width || 1.6;
        ctx.beginPath();
        ctx.moveTo(x1, ly);
        ctx.lineTo(x2, ly);
        ctx.stroke();
        ctx.setLineDash([]);
        if (showDot) {
          ctx.fillStyle = lv.bg || lv.color;
          ctx.beginPath();
          ctx.arc(x1, ly, 2.2, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      for (const st of oiStacked) {
        const { lv, py } = st;
        const orig = oiOrdered.find((o) => o.lv === lv);
        if (orig?.skipLine) continue;
        const lbl = shortTag(lv.label);
        ctx.font = "bold 8.5px system-ui, -apple-system, sans-serif";
        const lw = ctx.measureText(lbl).width + 6;
        const lx = (lv.group === "pd" && orig?.x1 > MARGIN.left + 2 && orig.x1 + lw + 6 < MARGIN.left + plotW)
          ? orig.x1 + 3
          : MARGIN.left + 2;
        ctx.globalAlpha = lv.group === "pd" ? 0.82 : 0.88;
        ctx.fillStyle = lv.bg || lv.color;
        ctx.beginPath();
        ctx.roundRect(lx, py - 6.5, lw, 13, 3);
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.fillStyle = "#fff";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(lbl, lx + 3, py + 0.5);
      }
      ctx.restore();
    }

    // Synced reference horizontal line (e.g. 09:25 Close)
    let refPrice = null;
    if (shared.refLine) {
      const latestDate = p.candles[p.candles.length - 1].date;
      const targetDate = (shared.endDate && shared.endDate < latestDate) ? latestDate : (shared.endDate || latestDate);
      let match = null;
      for (let i = p.candles.length - 1; i >= 0; i--) {
        if (p.candles[i].date === targetDate && p.candles[i].time === shared.refLine.time) {
          match = p.candles[i];
          break;
        }
      }
      if (!match) {
        for (let i = p.candles.length - 1; i >= 0; i--) {
          if (p.candles[i].time === shared.refLine.time) {
            match = p.candles[i];
            break;
          }
        }
      }
      if (match) {
        refPrice = match[shared.refLine.field];
        const ry = pToY(refPrice);
        ctx.strokeStyle = "#38bdf8";
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(MARGIN.left, ry);
        ctx.lineTo(MARGIN.left + plotW, ry);
        ctx.stroke();
      }
    }

    // Synced crosshair
    let activeIdx = p.candles.length - 1;
    if (shared.syncedTs && p.tsIndex.has(shared.syncedTs)) {
      activeIdx = p.tsIndex.get(shared.syncedTs);
      const sx = Math.round(idxToX(activeIdx)) + 0.5;
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = "rgba(148,163,184,0.5)";
      ctx.beginPath();
      ctx.moveTo(sx, MARGIN.top);
      ctx.lineTo(sx, MARGIN.top + plotH);
      ctx.stroke();
      ctx.restore();
    }
    if (p.hoverY >= MARGIN.top && p.hoverY <= MARGIN.top + plotH) {
      const hy = Math.round(p.hoverY) + 0.5;
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = "rgba(148,163,184,0.4)";
      ctx.beginPath();
      ctx.moveTo(MARGIN.left, hy);
      ctx.lineTo(MARGIN.left + plotW, hy);
      ctx.stroke();
      ctx.restore();
    }

    ctx.restore(); // end clip

    // Ref-line right axis tag
    if (refPrice != null) {
      const ry = pToY(refPrice);
      if (ry >= MARGIN.top && ry <= MARGIN.top + plotH) {
        const refTag = shared.refLine.time === "09:25" ? "Strat" : shared.refLine.time;
        const tag = `${refTag} ${refPrice.toFixed(0)}`;
        ctx.fillStyle = "#0ea5e9";
        ctx.beginPath();
        ctx.roundRect(MARGIN.left + plotW + 2, ry - 8, MARGIN.right - 5, 16, 3);
        ctx.fill();
        ctx.fillStyle = "#04131c";
        ctx.font = "bold 9.5px ui-monospace, monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(tag, MARGIN.left + plotW + 2 + (MARGIN.right - 5) / 2, ry);
      }
    }

    // OI, Strategy SL & PDH/PDL/PDC right axis price pills (de-overlapped, 0% candle overlap!)
    if (oiStacked.length) {
      ctx.save();
      ctx.font = "bold 9.5px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (const { lv, py } of oiStacked) {
        ctx.globalAlpha = lv.alpha != null ? lv.alpha : 0.94;
        ctx.fillStyle = lv.bg || lv.color;
        ctx.beginPath();
        ctx.roundRect(MARGIN.left + plotW + 2, py - 7.5, MARGIN.right - 5, 15, 3);
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.fillStyle = "#fff";
        ctx.fillText(Number(lv.price).toFixed(0), MARGIN.left + plotW + 2 + (MARGIN.right - 5) / 2, py + 0.5);
      }
      ctx.restore();
    }

    // Precision crosshair live price pill on right axis (hover or drag)
    if (p.hoverY >= MARGIN.top && p.hoverY <= MARGIN.top + plotH) {
      const hPrice = yMin + (1 - (p.hoverY - MARGIN.top) / plotH) * (yMax - yMin);
      const hy = Math.round(p.hoverY) + 0.5;
      ctx.save();
      ctx.fillStyle = "#334155";
      ctx.beginPath();
      ctx.roundRect(MARGIN.left + plotW + 2, hy - 8, MARGIN.right - 5, 16, 3);
      ctx.fill();
      ctx.fillStyle = "#f8fafc";
      ctx.font = "bold 9.5px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(hPrice.toFixed(1), MARGIN.left + plotW + 2 + (MARGIN.right - 5) / 2, hy);
      ctx.restore();
    }

    // Latest candle price tag on right Y-axis
    const lastBar = p.candles[p.candles.length - 1];
    if (lastBar) {
      const ly = pToY(lastBar.close);
      if (ly >= MARGIN.top && ly <= MARGIN.top + plotH) {
        ctx.fillStyle = lastBar.close >= lastBar.open ? "#16a34a" : "#dc2626";
        ctx.beginPath();
        ctx.roundRect(MARGIN.left + plotW + 2, ly - 8, MARGIN.right - 5, 16, 3);
        ctx.fill();
        ctx.fillStyle = "#f8fafc";
        ctx.font = "bold 9.5px ui-monospace, monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(lastBar.close.toFixed(1), MARGIN.left + plotW + 2 + (MARGIN.right - 5) / 2, ly);
      }
    }

    // X-axis labels (show day boundary dates + intraday times in between)
    ctx.font = "9.5px ui-monospace, monospace";
    ctx.fillStyle = isLight ? "#475569" : "#6e809d";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    if (intraday) {
      const dayXs = dayMarks.map((m) => m.x);
      if (dayMarks.length) {
        ctx.fillStyle = isLight ? "#1e293b" : "#94a3b8";
        for (const m of dayMarks) {
          if (m.x > MARGIN.left + 30 && m.x < MARGIN.left + plotW - 30) {
            ctx.fillText(fmtShortDate(m.date), m.x, MARGIN.top + plotH + 4);
          }
        }
      }
      ctx.fillStyle = isLight ? "#64748b" : "#6e809d";
      const minSpacing = 62;
      const step = Math.max(1, Math.ceil((visCount * minSpacing) / Math.max(1, plotW)));
      let lastDrawnX = -999;
      for (let i = i0; i <= i1; i += step) {
        const x = idxToX(i);
        if (x < MARGIN.left + 26 || x > MARGIN.left + plotW - 26) continue;
        if (x - lastDrawnX < minSpacing - 6) continue;
        if (dayXs.some((dx) => Math.abs(dx - x) < 42)) continue;
        ctx.fillText(p.candles[i].time, x, MARGIN.top + plotH + 4);
        lastDrawnX = x;
      }
    } else {
      const step = Math.max(1, Math.floor(visCount / 5));
      for (let i = i0; i <= i1; i += step) {
        const x = idxToX(i);
        if (x > MARGIN.left + 28 && x < MARGIN.left + plotW - 28) {
          ctx.fillText(p.candles[i].date, x, MARGIN.top + plotH + 4);
        }
      }
    }

    // Synced crosshair X-axis timestamp pill
    if (shared.syncedTs && p.tsIndex.has(shared.syncedTs)) {
      const sc = p.candles[activeIdx];
      if (sc) {
        const sx = idxToX(activeIdx);
        if (sx >= MARGIN.left && sx <= MARGIN.left + plotW) {
          const tLabel = intraday ? `${fmtShortDate(sc.date)} • ${sc.time}` : fmtShortDate(sc.date);
          ctx.font = "bold 9.5px ui-monospace, monospace";
          const tw = ctx.measureText(tLabel).width + 10;
          const bx = Math.max(MARGIN.left, Math.min(MARGIN.left + plotW - tw, sx - tw / 2));
          ctx.fillStyle = "#1e293b";
          ctx.strokeStyle = "#38bdf8";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.roundRect(bx, MARGIN.top + plotH + 1, tw, 16, 3);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = "#f1f5f9";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(tLabel, bx + tw / 2, MARGIN.top + plotH + 9);
        }
      }
    }

    // Hover crosshair Y-axis price pill
    if (p.hoverY >= MARGIN.top && p.hoverY <= MARGIN.top + plotH) {
      const hp = yMin + (1 - (p.hoverY - MARGIN.top) / plotH) * (yMax - yMin);
      ctx.fillStyle = "#334155";
      ctx.beginPath();
      ctx.roundRect(MARGIN.left + plotW + 2, p.hoverY - 8, MARGIN.right - 5, 16, 3);
      ctx.fill();
      ctx.fillStyle = "#f8fafc";
      ctx.font = "bold 9.5px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(hp.toFixed(1), MARGIN.left + plotW + 2 + (MARGIN.right - 5) / 2, p.hoverY);
    }

    // Update compact OHLC line
    const c = p.candles[activeIdx];
    if (c) {
      const cls = c.close >= c.open ? "up" : "down";
      p.ohlcEl.innerHTML =
        `${c.ts} • O:<span class="${cls}">${c.open.toFixed(1)}</span> ` +
        `H:<span class="${cls}">${c.high.toFixed(1)}</span> ` +
        `L:<span class="${cls}">${c.low.toFixed(1)}</span> ` +
        `C:<span class="${cls}">${c.close.toFixed(1)}</span>`;
    }
  }

  function wirePanel(p) {
    // Per-card symbol picker (mix indices & stocks freely in the 2×2 grid)
    if (p.symPick && typeof allSymbols !== "undefined" && allSymbols.length) {
      p.symPick.innerHTML = allSymbols
        .map((s) => `<option value="${s.symbol}"${s.symbol === p.cfg.id ? " selected" : ""}>${s.label}</option>`)
        .join("");
      p.symPick.addEventListener("change", () => {
        const chosen = allSymbols.find((s) => s.symbol === p.symPick.value);
        if (!chosen) return;
        p.cfg = {
          id: chosen.symbol,
          num: p.cfg.num,
          label: chosen.label,
          name: chosen.name,
          color: chosen.color,
          hasVolume: Boolean(chosen.hasVolume),
        };
        loadPanel(p);
      });
    }

    // Per-card quick TF buttons
    p.card.querySelectorAll(".c-btn[data-tf]").forEach((btn) => {
      btn.addEventListener("click", () => {
        p.tf = btn.dataset.tf;
        p.card.querySelectorAll(".c-btn[data-tf]").forEach((b) =>
          b.classList.toggle("active-soft", b.dataset.tf === p.tf)
        );
        loadPanel(p);
      });
    });

    p.typeSel.addEventListener("change", () => {
      p.chartType = p.typeSel.value;
      drawPanel(p);
    });

    p.card.querySelector('[data-act="zin"]')?.addEventListener("click", () => {
      const span = p.viewEnd - p.viewStart;
      const mid = (p.viewStart + p.viewEnd) / 2;
      const next = Math.max(12, span * 0.75);
      p.viewStart = mid - next / 2;
      p.viewEnd = mid + next / 2;
      drawPanel(p);
    });
    p.card.querySelector('[data-act="zout"]')?.addEventListener("click", () => {
      const span = p.viewEnd - p.viewStart;
      const mid = (p.viewStart + p.viewEnd) / 2;
      const next = Math.min(p.candles.length * 1.3, span * 1.33);
      p.viewStart = mid - next / 2;
      p.viewEnd = mid + next / 2;
      drawPanel(p);
    });
    p.autoBtn.addEventListener("click", () => {
      p.autoScale = !p.autoScale;
      if (p.autoScale) { p.yZoom = 1; p.yPan = 0; }
      p.autoBtn.classList.toggle("active-soft", p.autoScale);
      drawPanel(p);
    });
    p.card.querySelector('[data-act="reset"]').addEventListener("click", () => {
      resetPanelView(p);
      drawPanel(p);
    });
    const stepPanelCandle = (dir) => {
      if (!Array.isArray(p.candles) || !p.candles.length) return;
      const span = p.viewEnd - p.viewStart;
      const n = p.candles.length;
      const minS = -span * 0.25;
      const maxE = n + span * 0.25;
      let nextS = p.viewStart + dir;
      let nextE = p.viewEnd + dir;
      if (nextS < minS) { nextS = minS; nextE = nextS + span; }
      if (nextE > maxE) { nextE = maxE; nextS = nextE - span; }
      p.viewStart = nextS;
      p.viewEnd = nextE;
      drawPanel(p);
    };
    p.card.querySelectorAll(".g-step-btn").forEach((btn) => {
      const dir = Number(btn.dataset.step || 1);
      let holdT = null, repT = null;
      const stop = () => { clearTimeout(holdT); clearInterval(repT); holdT = null; repT = null; };
      btn.addEventListener("pointerdown", (e) => {
        if (e.cancelable) e.preventDefault();
        e.stopPropagation();
        stop();
        stepPanelCandle(dir);
        holdT = setTimeout(() => { repT = setInterval(() => stepPanelCandle(dir), 90); }, 300);
      });
      ["pointerup", "pointerleave", "pointercancel"].forEach((ev) => btn.addEventListener(ev, stop));
    });
    p.card.querySelector('[data-act="fold"]')?.addEventListener("click", (e) => {
      const folded = p.card.classList.toggle("card-folded");
      e.currentTarget.textContent = folded ? "▼" : "▲";
      e.currentTarget.title = folded ? "Show this chart's toolbar" : "Hide this chart's toolbar";
      setTimeout(() => drawPanel(p), 25);
    });
    p.card.querySelector('[data-act="tools"]')?.addEventListener("click", (e) => {
      const body = p.card.querySelector(".card-body");
      if (!body) return;
      const hidden = body.classList.toggle("tools-hidden");
      e.currentTarget.classList.toggle("active", !hidden);
      try { localStorage.setItem("hnse_grid_pref_tools", hidden ? "0" : "1"); } catch {}
      setTimeout(() => drawPanel(p), 20);
    });
    try {
      if (localStorage.getItem("hnse_grid_pref_tools") === "1") {
        p.card.querySelector(".card-body")?.classList.remove("tools-hidden");
        p.card.querySelector('[data-act="tools"]')?.classList.add("active");
      }
    } catch {}

    // Save / Clear drawings for this symbol
    p.card.querySelector('[data-act="save"]').addEventListener("click", async () => {
      try {
        await fetch(`/api/drawings?symbol=${encodeURIComponent(p.cfg.id)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ drawings: p.drawings }),
        });
        const btn = p.card.querySelector('[data-act="save"]');
        const old = btn.textContent;
        btn.textContent = "Saved!";
        setTimeout(() => { btn.textContent = old; }, 1200);
      } catch {}
    });

    p.card.querySelector('[data-act="cleard"]').addEventListener("click", async () => {
      p.drawings = [];
      try {
        await fetch(`/api/drawings?symbol=${encodeURIComponent(p.cfg.id)}`, { method: "DELETE" });
      } catch {}
      drawPanel(p);
    });

    // Left drawing toolbar
    p.card.querySelectorAll(".ct-btn[data-tool]").forEach((btn) => {
      btn.addEventListener("click", () => {
        setActivePanel(p);
        setPanelTool(p, btn.dataset.tool);
      });
    });

    p.card.querySelector('[data-act="undo"]').addEventListener("click", () => {
      if (p.drawings.length) { p.drawings.pop(); drawPanel(p); }
    });
    p.card.querySelector('[data-act="dellast"]').addEventListener("click", () => {
      if (p.drawings.length) { p.drawings.pop(); drawPanel(p); }
    });

    p.card.querySelectorAll("input[data-ov]").forEach((chk) => {
      chk.addEventListener("change", () => {
        p.ov[chk.dataset.ov] = chk.checked;
        drawPanel(p);
      });
    });

    p.canvas.addEventListener("mousemove", (e) => {
      setActivePanel(p);
      const rect = p.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const plotW = rect.width - MARGIN.left - MARGIN.right;
      const plotH = rect.height - MARGIN.top - MARGIN.bottom;
      p.hoverX = x;
      p.hoverY = y;

      if (p.dragging) {
        if (p.dragMode === "pan") {
          const span = p.origEnd - p.origStart;
          const dIdx = -((x - p.dragStartX) / plotW) * span;
          let ns = p.origStart + dIdx;
          let ne = p.origEnd + dIdx;
          const minS = -span * 0.35;
          const maxE = p.candles.length + span * 0.35;
          if (ns < minS) { const sh = minS - ns; ns += sh; ne += sh; }
          if (ne > maxE) { const sh = ne - maxE; ns -= sh; ne -= sh; }
          p.viewStart = ns;
          p.viewEnd = ne;
          if (!p.autoScale) {
            p.yPan = p.origYPan + ((y - p.dragStartY) / plotH) * (p.origYSpan || (p.yMax - p.yMin) || 1);
          }
        } else if (p.dragMode === "yscale") {
          p.yZoom = Math.max(0.2, Math.min(5, p.origYZoom * Math.exp((y - p.dragStartY) * 0.008)));
          p.autoScale = false;
          p.autoBtn.classList.remove("active-soft");
        } else if (p.dragMode === "draw" && p.activeDrawing) {
          p.activeDrawing.i2 = p.viewStart + ((x - MARGIN.left) / plotW) * (p.viewEnd - p.viewStart);
          p.activeDrawing.p2 = p.yMin + (1 - (y - MARGIN.top) / plotH) * (p.yMax - p.yMin);
        } else if (p.dragMode === "editDraw" && p.editDraw) {
          const idxF = p.viewStart + ((x - MARGIN.left) / plotW) * (p.viewEnd - p.viewStart);
          const curP = p.yMin + (1 - (y - MARGIN.top) / plotH) * (p.yMax - p.yMin);
          const { drawing, mode, startIdx, startPrice, orig } = p.editDraw;
          const dIdx = idxF - startIdx;
          const dP = curP - startPrice;
          if (mode === "p1") {
            drawing.i1 = idxF;
            drawing.p1 = curP;
          } else if (mode === "p2") {
            drawing.i2 = idxF;
            drawing.p2 = curP;
          } else if (drawing.type === "hline") {
            drawing.price = orig.price + dP;
          } else if (drawing.type === "vline") {
            drawing.idx = orig.idx + dIdx;
          } else if (drawing.type === "text") {
            drawing.idx = orig.idx + dIdx;
            drawing.price = orig.price + dP;
          } else {
            drawing.i1 = orig.i1 + dIdx;
            drawing.p1 = orig.p1 + dP;
            drawing.i2 = orig.i2 + dIdx;
            drawing.p2 = orig.p2 + dP;
          }
        }
        drawPanel(p);
        return;
      }

      if (x > MARGIN.left + plotW) {
        p.canvas.style.cursor = "ns-resize";
      } else if (p.tool === "crosshair") {
        const hit = hitTestPanelDrawing(p, x, y, plotW, plotH);
        p.canvas.style.cursor = hit ? hit.cursor : "crosshair";
      } else {
        p.canvas.style.cursor = "cell";
      }
      const idx = Math.max(0, Math.min(p.candles.length - 1, Math.round(p.viewStart + ((x - MARGIN.left) / plotW) * (p.viewEnd - p.viewStart))));
      if (p.candles[idx]) {
        shared.syncedTs = p.candles[idx].ts;
        scheduleDrawAll();
      }
    });

    p.canvas.addEventListener("mouseleave", () => {
      p.hoverX = -1;
      p.hoverY = -1;
      shared.syncedTs = null;
      scheduleDrawAll();
    });

    p.canvas.addEventListener("mousedown", (e) => {
      setActivePanel(p);
      const rect = p.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const plotW = rect.width - MARGIN.left - MARGIN.right;
      const plotH = rect.height - MARGIN.top - MARGIN.bottom;
      p.dragStartX = x;
      p.dragStartY = y;
      if (x > MARGIN.left + plotW) {
        p.dragging = true;
        p.dragMode = "yscale";
        p.origYZoom = p.yZoom;
      } else if (p.tool !== "crosshair") {
        const idxF = p.viewStart + ((x - MARGIN.left) / plotW) * (p.viewEnd - p.viewStart);
        const price = p.yMin + (1 - (y - MARGIN.top) / plotH) * (p.yMax - p.yMin);
        if (p.tool === "hline") {
          p.drawings.push({ type: "hline", price, color: "#38bdf8" });
          setPanelTool(p, "crosshair");
          drawPanel(p);
          return;
        }
        if (p.tool === "vline") {
          p.drawings.push({ type: "vline", idx: idxF, color: "#c084fc" });
          setPanelTool(p, "crosshair");
          drawPanel(p);
          return;
        }
        if (p.tool === "text") {
          const note = window.prompt(`Note for ${p.cfg.label}:`);
          if (note && note.trim()) {
            p.drawings.push({ type: "text", idx: idxF, price, text: note.trim() });
          }
          setPanelTool(p, "crosshair");
          drawPanel(p);
          return;
        }
        p.dragging = true;
        p.dragMode = "draw";
        p.activeDrawing = { type: p.tool, i1: idxF, p1: price, i2: idxF, p2: price };
        drawPanel(p);
      } else {
        const hit = hitTestPanelDrawing(p, x, y, plotW, plotH);
        if (hit) {
          p.selectedDrawIdx = hit.index;
          const target = p.drawings[hit.index];
          p.dragging = true;
          p.dragMode = "editDraw";
          p.editDraw = {
            drawing: target,
            mode: hit.mode,
            startIdx: p.viewStart + ((x - MARGIN.left) / plotW) * (p.viewEnd - p.viewStart),
            startPrice: p.yMin + (1 - (y - MARGIN.top) / plotH) * (p.yMax - p.yMin),
            orig: { ...target },
          };
          p.canvas.style.cursor = "grabbing";
          drawPanel(p);
          return;
        }
        p.selectedDrawIdx = -1;
        p.dragging = true;
        p.dragMode = "pan";
        p.origStart = p.viewStart;
        p.origEnd = p.viewEnd;
        p.origYPan = p.yPan;
        p.origYSpan = (p.yMax - p.yMin) || 1;
        p.canvas.style.cursor = "grabbing";
      }
    });

    // Right-click drawing on grid card deletes just that drawing
    p.canvas.addEventListener("contextmenu", (e) => {
      const rect = p.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const plotW = rect.width - MARGIN.left - MARGIN.right;
      const plotH = rect.height - MARGIN.top - MARGIN.bottom;
      const hit = hitTestPanelDrawing(p, x, y, plotW, plotH);
      if (hit) {
        e.preventDefault();
        p.drawings.splice(hit.index, 1);
        p.selectedDrawIdx = -1;
        drawPanel(p);
      }
    });

    window.addEventListener("mouseup", () => {
      if (p.dragging && p.dragMode === "draw" && p.activeDrawing) {
        p.drawings.push(p.activeDrawing);
        p.activeDrawing = null;
        setPanelTool(p, "crosshair");
        drawPanel(p);
      } else if (p.dragging && p.dragMode === "editDraw") {
        p.editDraw = null;
        p.canvas.style.cursor = "crosshair";
        drawPanel(p);
      }
      p.dragging = false;
      p.dragMode = null;
    });

    p.canvas.style.touchAction = "none";
    p.canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      const rect = p.canvas.getBoundingClientRect();
      const plotW = rect.width - MARGIN.left - MARGIN.right;
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left - MARGIN.left) / plotW));
      const span = p.viewEnd - p.viewStart;
      // Strict axis lock prevents accidental diagonal trackpad zoom/pan wobble
      const isHorizPan = e.shiftKey || (Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.35 && Math.abs(e.deltaX) > 2);
      if (isHorizPan) {
        const rawDelta = e.shiftKey ? e.deltaY : e.deltaX;
        const sh = (rawDelta / 520) * span;
        let ns = p.viewStart + sh;
        let ne = p.viewEnd + sh;
        const minS = -span * 0.35;
        const maxE = p.candles.length + span * 0.35;
        if (ns < minS) { const adj = minS - ns; ns += adj; ne += adj; }
        if (ne > maxE) { const adj = ne - maxE; ns -= adj; ne -= adj; }
        p.viewStart = ns;
        p.viewEnd = ne;
      } else {
        const factor = e.deltaY > 0 ? 1.11 : 0.90;
        const next = Math.max(14, Math.min(p.candles.length * 1.25, span * factor));
        const anchor = p.viewStart + span * ratio;
        p.viewStart = anchor - next * ratio;
        p.viewEnd = anchor + next * (1 - ratio);
      }
      drawPanel(p);
    }, { passive: false });

    p.canvas.addEventListener("dblclick", () => {
      resetPanelView(p);
      drawPanel(p);
    });

    // Touch Support (Mobile: 1-finger pan/Y-scale/draw/edit/crosshair, 2-finger pinch-zoom, double-tap reset)
    let pPinchDist = 0;
    let pPinchSpan = 0;
    let pPinchMidIdx = 0;
    let pLastTap = 0;

    p.canvas.addEventListener("touchstart", (e) => {
      if (!e.touches.length) return;
      e.preventDefault();
      setActivePanel(p);
      const rect = p.canvas.getBoundingClientRect();
      const plotW = rect.width - MARGIN.left - MARGIN.right;
      const plotH = rect.height - MARGIN.top - MARGIN.bottom;

      if (e.touches.length === 2) {
        if (p.dragMode === "draw") p.activeDrawing = null;
        p.dragging = true;
        p.dragMode = "pinch";
        const x0 = e.touches[0].clientX - rect.left;
        const y0 = e.touches[0].clientY - rect.top;
        const x1 = e.touches[1].clientX - rect.left;
        const y1 = e.touches[1].clientY - rect.top;
        pPinchDist = Math.hypot(x1 - x0, y1 - y0) || 1;
        pPinchSpan = p.viewEnd - p.viewStart;
        const midX = (x0 + x1) / 2;
        pPinchMidIdx = p.viewStart + ((midX - MARGIN.left) / plotW) * pPinchSpan;
        return;
      }

      if (e.touches.length === 1) {
        const now = Date.now();
        const x = e.touches[0].clientX - rect.left;
        const y = e.touches[0].clientY - rect.top;

        if (now - pLastTap < 280 && p.tool === "crosshair" && x <= MARGIN.left + plotW) {
          pLastTap = 0;
          resetPanelView(p);
          drawPanel(p);
          return;
        }
        pLastTap = now;

        p.hoverX = x;
        p.hoverY = y;
        p.dragStartX = x;
        p.dragStartY = y;
        const idx = Math.max(0, Math.min(p.candles.length - 1, Math.round(p.viewStart + ((x - MARGIN.left) / plotW) * (p.viewEnd - p.viewStart))));
        if (p.candles[idx]) shared.syncedTs = p.candles[idx].ts;

        if (x > MARGIN.left + plotW) {
          p.dragging = true;
          p.dragMode = "yscale";
          p.origYZoom = p.yZoom;
          scheduleDrawAll();
          return;
        }

        if (p.tool !== "crosshair") {
          const idxF = p.viewStart + ((x - MARGIN.left) / plotW) * (p.viewEnd - p.viewStart);
          const price = p.yMin + (1 - (y - MARGIN.top) / plotH) * (p.yMax - p.yMin);
          if (p.tool === "hline") {
            p.drawings.push({ type: "hline", price, color: "#38bdf8" });
            setPanelTool(p, "crosshair");
            drawPanel(p);
            return;
          }
          if (p.tool === "vline") {
            p.drawings.push({ type: "vline", idx: idxF, color: "#c084fc" });
            setPanelTool(p, "crosshair");
            drawPanel(p);
            return;
          }
          if (p.tool === "text") {
            const note = window.prompt(`Note for ${p.cfg.label}:`);
            if (note && note.trim()) {
              p.drawings.push({ type: "text", idx: idxF, price, text: note.trim() });
            }
            setPanelTool(p, "crosshair");
            drawPanel(p);
            return;
          }
          p.dragging = true;
          p.dragMode = "draw";
          p.activeDrawing = { type: p.tool, i1: idxF, p1: price, i2: idxF, p2: price };
          drawPanel(p);
          return;
        }

        const hit = hitTestPanelDrawing(p, x, y, plotW, plotH);
        if (hit) {
          p.selectedDrawIdx = hit.index;
          const target = p.drawings[hit.index];
          p.dragging = true;
          p.dragMode = "editDraw";
          p.editDraw = {
            drawing: target,
            mode: hit.mode,
            startIdx: p.viewStart + ((x - MARGIN.left) / plotW) * (p.viewEnd - p.viewStart),
            startPrice: p.yMin + (1 - (y - MARGIN.top) / plotH) * (p.yMax - p.yMin),
            orig: { ...target },
          };
          drawPanel(p);
          return;
        }

        p.selectedDrawIdx = -1;
        p.dragging = true;
        p.dragMode = "pan";
        p.origStart = p.viewStart;
        p.origEnd = p.viewEnd;
        p.origYPan = p.yPan;
        scheduleDrawAll();
      }
    }, { passive: false });

    p.canvas.addEventListener("touchmove", (e) => {
      if (!e.touches.length) return;
      e.preventDefault();
      const rect = p.canvas.getBoundingClientRect();
      const plotW = rect.width - MARGIN.left - MARGIN.right;
      const plotH = rect.height - MARGIN.top - MARGIN.bottom;

      if (e.touches.length === 2 && p.dragMode === "pinch") {
        const x0 = e.touches[0].clientX - rect.left;
        const y0 = e.touches[0].clientY - rect.top;
        const x1 = e.touches[1].clientX - rect.left;
        const y1 = e.touches[1].clientY - rect.top;
        const dist = Math.hypot(x1 - x0, y1 - y0) || 1;
        const nextSpan = Math.max(12, Math.min(p.candles.length * 1.3, pPinchSpan * (pPinchDist / dist)));
        const midX = (x0 + x1) / 2;
        const ratio = Math.max(0, Math.min(1, (midX - MARGIN.left) / plotW));
        p.viewStart = pPinchMidIdx - nextSpan * ratio;
        p.viewEnd = p.viewStart + nextSpan;
        drawPanel(p);
        return;
      }

      if (e.touches.length === 1 && p.dragging) {
        const x = e.touches[0].clientX - rect.left;
        const y = e.touches[0].clientY - rect.top;
        p.hoverX = x;
        p.hoverY = y;
        if (p.dragMode === "pan") {
          const span = p.origEnd - p.origStart;
          const dIdx = -((x - p.dragStartX) / plotW) * span;
          p.viewStart = p.origStart + dIdx;
          p.viewEnd = p.origEnd + dIdx;
          if (!p.autoScale) {
            p.yPan = p.origYPan + ((y - p.dragStartY) / plotH) * (p.yMax - p.yMin || 1);
          }
        } else if (p.dragMode === "yscale") {
          p.yZoom = Math.max(0.2, Math.min(5, p.origYZoom * Math.exp((y - p.dragStartY) * 0.008)));
          p.autoScale = false;
          p.autoBtn.classList.remove("active-soft");
        } else if (p.dragMode === "draw" && p.activeDrawing) {
          p.activeDrawing.i2 = p.viewStart + ((x - MARGIN.left) / plotW) * (p.viewEnd - p.viewStart);
          p.activeDrawing.p2 = p.yMin + (1 - (y - MARGIN.top) / plotH) * (p.yMax - p.yMin);
        } else if (p.dragMode === "editDraw" && p.editDraw) {
          const idxF = p.viewStart + ((x - MARGIN.left) / plotW) * (p.viewEnd - p.viewStart);
          const curP = p.yMin + (1 - (y - MARGIN.top) / plotH) * (p.yMax - p.yMin);
          const { drawing, mode, startIdx, startPrice, orig } = p.editDraw;
          const dIdx = idxF - startIdx;
          const dP = curP - startPrice;
          if (mode === "p1") { drawing.i1 = idxF; drawing.p1 = curP; }
          else if (mode === "p2") { drawing.i2 = idxF; drawing.p2 = curP; }
          else if (drawing.type === "hline") { drawing.price = orig.price + dP; }
          else if (drawing.type === "vline") { drawing.idx = orig.idx + dIdx; }
          else if (drawing.type === "text") { drawing.idx = orig.idx + dIdx; drawing.price = orig.price + dP; }
          else { drawing.i1 = orig.i1 + dIdx; drawing.p1 = orig.p1 + dP; drawing.i2 = orig.i2 + dIdx; drawing.p2 = orig.p2 + dP; }
        }
        drawPanel(p);
      }
    }, { passive: false });

    p.canvas.addEventListener("touchend", (e) => {
      if (e.touches.length === 0) {
        if (p.dragging && p.dragMode === "draw" && p.activeDrawing) {
          p.drawings.push(p.activeDrawing);
          p.activeDrawing = null;
          setPanelTool(p, "crosshair");
          drawPanel(p);
        } else if (p.dragging && p.dragMode === "editDraw") {
          p.editDraw = null;
          drawPanel(p);
        }
        p.dragging = false;
        p.dragMode = null;
      }
    });

    p.canvas.addEventListener("touchcancel", () => {
      p.activeDrawing = null;
      p.editDraw = null;
      p.dragging = false;
      p.dragMode = null;
      drawPanel(p);
    });
  }

  function loadAll() {
    return Promise.all(panels.map(loadPanel));
  }

  function loadAllWithOi() {
    const hadOi = panels.some((p) => Array.isArray(p.oiPlotLevels) && p.oiPlotLevels.length);
    return loadAll().then(() => {
      if (hadOi) document.getElementById("gridPlotOiBtn")?.click();
    });
  }

  // Global controls
  document.getElementById("loadDateBtn").addEventListener("click", () => {
    shared.endDate = sharedDateInput.value;
    loadAllWithOi();
  });

  function stepGridDate(dir) {
    const cur = sharedDateInput.value || shared.endDate || shared.commonLatest;
    if (!cur) return;
    const [y, m, d] = cur.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    do {
      dt.setUTCDate(dt.getUTCDate() + dir);
    } while (dt.getUTCDay() === 0 || dt.getUTCDay() === 6);
    const nextIso = dt.toISOString().slice(0, 10);
    if (sharedDateInput.min && nextIso < sharedDateInput.min) return;
    if (sharedDateInput.max && nextIso > sharedDateInput.max) return;
    sharedDateInput.value = nextIso;
    shared.endDate = nextIso;
    loadAllWithOi();
  }
  document.getElementById("gridPrevDateBtn")?.addEventListener("click", () => stepGridDate(-1));
  document.getElementById("gridNextDateBtn")?.addEventListener("click", () => stepGridDate(+1));

  document.getElementById("latestBtn").addEventListener("click", () => {
    shared.endDate = shared.commonLatest;
    sharedDateInput.value = shared.commonLatest;
    loadAllWithOi();
  });

  globalTf.addEventListener("change", () => {
    const tf = globalTf.value;
    panels.forEach((p) => {
      p.tf = tf;
      p.card.querySelectorAll(".c-btn[data-tf]").forEach((b) =>
        b.classList.toggle("active-soft", b.dataset.tf === tf)
      );
    });
    loadAll();
  });

  globalRange.addEventListener("change", () => {
    const rng = globalRange.value;
    panels.forEach((p) => { p.range = rng; });
    loadAll();
  });

  globalType.addEventListener("change", () => {
    const t = globalType.value;
    panels.forEach((p) => {
      p.chartType = t;
      p.typeSel.value = t;
      drawPanel(p);
    });
  });

  // Global overlay checkboxes
  [
    ["gEma9", "ema9"],
    ["gEma21", "ema21"],
    ["gVwap", "vwap"],
    ["gSr", "sr"],
  ].forEach(([id, key]) => {
    document.getElementById(id).addEventListener("change", (e) => {
      const checked = e.target.checked;
      panels.forEach((p) => {
        p.ov[key] = checked;
        const local = p.card.querySelector(`input[data-ov="${key}"]`);
        if (local) local.checked = checked;
        drawPanel(p);
      });
    });
  });

  // Reference H-Line Draw / Clear
  document.getElementById("drawRefBtn").addEventListener("click", () => {
    const t = (refTimeInput.value || "").trim();
    if (!/^\d{2}:\d{2}$/.test(t)) {
      refStatus.textContent = "Use HH:MM";
      return;
    }
    shared.refLine = { time: t, field: refPriceSelect.value };
    refStatus.textContent = `${t} (${refPriceSelect.value})`;
    panels.forEach(drawPanel);
  });

  document.getElementById("clearRefBtn").addEventListener("click", () => {
    shared.refLine = null;
    refStatus.textContent = "";
    panels.forEach((p) => { p.oiPlotLevels = null; });
    panels.forEach(drawPanel);
  });

  function computePrevDayLevels(candles, refDate) {
    if (!Array.isArray(candles) || !candles.length) return [];
    const target = refDate || candles[candles.length - 1].date;
    let prevDate = "";
    for (let i = candles.length - 1; i >= 0; i--) {
      const d = candles[i].date;
      if (d && d < target) { prevDate = d; break; }
    }
    if (!prevDate) return [];
    let hi = -Infinity, lo = Infinity, cl = null;
    let hiTs = "", loTs = "", clTs = "";
    for (let i = candles.length - 1; i >= 0; i--) {
      const c = candles[i];
      if (c.date === prevDate) {
        if (cl == null) { cl = Number(c.close); clTs = c.ts || ""; }
        const ch = Number(c.high), clo = Number(c.low);
        if (ch >= hi) { hi = ch; hiTs = c.ts || ""; }
        if (clo <= lo) { lo = clo; loTs = c.ts || ""; }
      } else if (c.date < prevDate) {
        break;
      }
    }
    const out = [];
    if (isFinite(hi)) out.push({ label: "PDH", price: +hi.toFixed(1), color: "rgba(34,211,238,0.95)", bg: "#0891b2", dash: [7, 4], width: 1.4, group: "pd", alpha: 0.92, startTs: hiTs, endDate: target });
    if (isFinite(lo)) out.push({ label: "PDL", price: +lo.toFixed(1), color: "rgba(129,140,248,0.95)", bg: "#4f46e5", dash: [7, 4], width: 1.4, group: "pd", alpha: 0.92, startTs: loTs, endDate: target });
    if (cl != null && isFinite(cl)) out.push({ label: "PDC", price: +cl.toFixed(1), color: "rgba(255,255,255,0.88)", bg: "#475569", dash: [9, 4, 2, 4], width: 1.25, group: "pd", alpha: 0.90, startTs: clTs, endDate: target });
    return out;
  }

  const SL_PCT_KEY = "hnse_sl_pct";
  function getGridSlPct() {
    try {
      const v = Number(localStorage.getItem(SL_PCT_KEY));
      if (isFinite(v) && v >= 0.02 && v <= 2.0) return v;
    } catch {}
    const inp = document.getElementById("gridSlPctInput");
    const iv = Number(inp?.value);
    return isFinite(iv) && iv >= 0.02 && iv <= 2.0 ? iv : 0.12;
  }
  const gridSlInputEl = document.getElementById("gridSlPctInput");
  if (gridSlInputEl) {
    gridSlInputEl.value = getGridSlPct().toFixed(2);
    gridSlInputEl.addEventListener("change", () => {
      const raw = Number(gridSlInputEl.value);
      const clamped = isFinite(raw) ? Math.min(2.0, Math.max(0.02, raw)) : 0.12;
      gridSlInputEl.value = clamped.toFixed(2);
      try { localStorage.setItem(SL_PCT_KEY, String(clamped)); } catch {}
      document.getElementById("gridPlotOiBtn")?.click();
    });
  }

  document.getElementById("gridPlotOiBtn")?.addEventListener("click", async () => {
    const btn = document.getElementById("gridPlotOiBtn");
    const orig = btn ? btn.textContent : "📍 Plot OI";
    if (btn) { btn.disabled = true; btn.textContent = "Loading…"; }
    // Auto-enable Psych Levels together with Plot OI
    if (!shared.psychLevels) {
      shared.psychLevels = true;
      const pb = document.getElementById("psychBtn");
      if (pb) { pb.classList.add("on"); pb.textContent = "Psych Levels: ON"; }
    }
    try {
      const todayMax = shared.commonLatest || "";
      await Promise.all(panels.map(async (p) => {
        const sym = p.cfg.id;
        if (!sym) return;
        const selDate = shared.endDate || (p.candles.length ? p.candles[p.candles.length - 1].date : "");
        const todayIso = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
        const latestBarD = p.candles.length ? p.candles[p.candles.length - 1].date : "";
        const refLatest = [todayMax, latestBarD, todayIso].filter(Boolean).sort().pop() || "";
        const isPast = Boolean(selDate && refLatest && selDate < refLatest);
        const oiPlot = [...computePrevDayLevels(p.candles, selDate)];
        let p925 = 0;

        if (isPast) {
          const barTime = (c) => {
            const raw = String(c?.time || "").trim();
            if (/^\d{2}:\d{2}/.test(raw)) return raw.slice(0, 5);
            const m = String(c?.ts || "").match(/\b(\d{2}:\d{2})/);
            return m ? m[1] : "";
          };
          let dayBars = (p.candles || []).filter((c) => c.date === selDate);
          if (!dayBars.length && p.candles?.length) {
            const lastD = p.candles[p.candles.length - 1].date;
            dayBars = p.candles.filter((c) => c.date === lastD);
          }
          const b925 =
            dayBars.find((c) => barTime(c) === "09:25") ||
            dayBars.find((c) => { const t = barTime(c); return t >= "09:25" && t <= "09:29"; }) ||
            dayBars.find((c) => { const t = barTime(c); return t >= "09:20" && t <= "09:35"; }) ||
            (dayBars.length ? dayBars[0] : null);
          if (b925) p925 = Number(b925.close || 0);
        } else {
          const [chRes, refRes] = await Promise.all([
            fetch(`/api/draft/chain?symbol=${encodeURIComponent(sym)}`).then((r) => r.json()).catch(() => null),
            fetch(`/api/draft/ref925?symbol=${encodeURIComponent(sym)}`).then((r) => r.json()).catch(() => null),
          ]);
          if (chRes?.ok && Array.isArray(chRes.rows) && chRes.rows.length) {
            const spot = Number(chRes.spot || 0);
            const rows = chRes.rows;
            const atmIdx = spot > 0
              ? rows.reduce((b, r, i) => (Math.abs(Number(r.strike) - spot) < Math.abs(Number(rows[b].strike) - spot) ? i : b), 0)
              : Math.floor(rows.length / 2);
            const win = rows.slice(Math.max(0, atmIdx - 10), Math.min(rows.length, atmIdx + 11));
            const below = win.filter((r) => Number(r.strike) <= spot);
            const above = win.filter((r) => Number(r.strike) >= spot);
            const rawPe = win.reduce((b, r) => (!b || (r.peOi || 0) > (b.peOi || 0) ? r : b), null);
            const rawCe = win.reduce((b, r) => (!b || (r.ceOi || 0) > (b.ceOi || 0) ? r : b), null);
            const supRow = below.length ? below.reduce((b, r) => (!b || (r.peOi || 0) > (b.peOi || 0) ? r : b), null) : rawPe;
            const resRow = above.length ? above.reduce((b, r) => (!b || (r.ceOi || 0) > (b.ceOi || 0) ? r : b), null) : rawCe;
            const bSup = rawPe && supRow && Number(rawPe.strike) > spot && rawPe.strike !== supRow.strike ? rawPe : null;
            const bRes = rawCe && resRow && Number(rawCe.strike) < spot && rawCe.strike !== resRow.strike ? rawCe : null;
            let mpStrike = 0, mpMin = Infinity;
            for (const cand of win) {
              const k = Number(cand.strike);
              let pain = 0;
              for (const r of win) {
                const rk = Number(r.strike);
                if (k > rk) pain += (k - rk) * Number(r.ceOi || 0);
                if (k < rk) pain += (rk - k) * Number(r.peOi || 0);
              }
              if (pain < mpMin) { mpMin = pain; mpStrike = k; }
            }
            if (resRow?.strike > 0) oiPlot.push({ label: "CE Res", price: Number(resRow.strike), color: "#f97316", bg: "#ea580c", dash: [8, 4], width: 1.7 });
            if (supRow?.strike > 0) oiPlot.push({ label: "PE Sup", price: Number(supRow.strike), color: "#22c55e", bg: "#16a34a", dash: [8, 4], width: 1.7 });
            if (bSup?.strike > 0) oiPlot.push({ label: "Broken Sup", price: Number(bSup.strike), color: "#ec4899", bg: "#be185d", dash: [5, 3], width: 1.6 });
            if (bRes?.strike > 0) oiPlot.push({ label: "Broken Res", price: Number(bRes.strike), color: "#ec4899", bg: "#be185d", dash: [5, 3], width: 1.6 });
            if (mpStrike > 0) oiPlot.push({ label: "Max Pain", price: mpStrike, color: "#a855f7", bg: "#9333ea", dash: [3, 3], width: 1.4 });
          }
          p925 = Number(refRes?.ok ? refRes.close925 : 0);
          if (!(p925 > 0) && Array.isArray(p.candles) && p.candles.length) {
            const fbDate = selDate || p.candles[p.candles.length - 1].date;
            let dayBars = p.candles.filter((c) => c.date === fbDate);
            if (!dayBars.length) {
              const lastD = p.candles[p.candles.length - 1].date;
              dayBars = p.candles.filter((c) => c.date === lastD);
            }
            const b925 = dayBars.find((c) => c.time === "09:25") || dayBars.find((c) => c.time >= "09:25" && c.time <= "09:29");
            if (b925) p925 = Number(b925.close || 0);
          }
        }

        if (p925 > 0) {
          const slPct = getGridSlPct();
          const slLbl = slPct.toFixed(2);
          const slPts = +(p925 * (slPct / 100)).toFixed(1);
          oiPlot.push({ label: "Strategy Level", price: p925, color: "#38bdf8", bg: "#0284c7", dash: [], width: 1.9 });
          oiPlot.push({ label: `SL +${slLbl}% (+${slPts} pts)`, price: +(p925 + slPts).toFixed(1), color: "rgba(248,113,113,0.95)", bg: "#dc2626", dash: [3, 3], width: 1.5 });
          oiPlot.push({ label: `SL -${slLbl}% (-${slPts} pts)`, price: +(p925 - slPts).toFixed(1), color: "rgba(248,113,113,0.95)", bg: "#dc2626", dash: [3, 3], width: 1.5 });
        }
        p.oiPlotLevels = oiPlot.length ? oiPlot : null;
      }));
      panels.forEach(drawPanel);
      if (refStatus) refStatus.textContent = "OI plotted";
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = orig; }
    }
  });

  const psychBtn = document.getElementById("psychBtn");
  try {
    if (localStorage.getItem("hnse_grid_pref_psych") === "1") {
      shared.psychLevels = true;
      psychBtn.classList.add("on");
      psychBtn.textContent = "Psych Levels: ON";
    }
  } catch {}
  psychBtn.addEventListener("click", () => {
    shared.psychLevels = !shared.psychLevels;
    try { localStorage.setItem("hnse_grid_pref_psych", shared.psychLevels ? "1" : "0"); } catch {}
    psychBtn.classList.toggle("on", shared.psychLevels);
    psychBtn.textContent = shared.psychLevels ? "Psych Levels: ON" : "Psych Levels: OFF";
    panels.forEach(drawPanel);
  });

  const gridFullscreenBtn = document.getElementById("gridFullscreenBtn");
  if (gridFullscreenBtn) {
    const syncGridFs = () => {
      const isFs = Boolean(document.fullscreenElement);
      gridFullscreenBtn.classList.toggle("active-soft", isFs);
      gridFullscreenBtn.textContent = isFs ? "✕ Exit" : "⛶ Full";
      setTimeout(() => panels.forEach(drawPanel), 60);
    };
    gridFullscreenBtn.addEventListener("click", async () => {
      try {
        if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
        else await document.exitFullscreen();
      } catch {}
    });
    document.addEventListener("fullscreenchange", syncGridFs);
  }

  window.addEventListener("resize", () => panels.forEach(drawPanel));

  // Global keyboard shortcuts targeting the active (hovered / last clicked) chart card
  window.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
    const p = shared.activePanel || panels[0];
    if (!p) return;
    const k = e.key.toLowerCase();

    if ((e.ctrlKey || e.metaKey) && k === "z") {
      e.preventDefault();
      if (p.drawings.length) { p.drawings.pop(); drawPanel(p); }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && k === "s") {
      e.preventDefault();
      p.card.querySelector('[data-act="save"]')?.click();
      return;
    }
    if (k === "c" || k === "1") setPanelTool(p, "crosshair");
    else if (k === "m" || k === "2") setPanelTool(p, "range");
    else if (k === "t" || k === "3") setPanelTool(p, "trend");
    else if (k === "h" || k === "4") setPanelTool(p, "hline");
    else if (k === "r" || k === "5") setPanelTool(p, "rect");
    else if (k === "f" || k === "6") setPanelTool(p, "fib");
    else if (k === "v" || k === "7") setPanelTool(p, "vline");
    else if (k === "e" || k === "8") setPanelTool(p, "ray");
    else if (k === "l" || k === "9") setPanelTool(p, "position");
    else if (k === "n" || k === "0") setPanelTool(p, "text");
    else if (k === "z" || k === "x" || k === "delete" || k === "backspace") {
      if (p.selectedDrawIdx != null && p.selectedDrawIdx >= 0 && p.selectedDrawIdx < p.drawings.length) {
        p.drawings.splice(p.selectedDrawIdx, 1);
        p.selectedDrawIdx = -1;
        drawPanel(p);
      } else if (p.drawings.length) {
        p.drawings.pop();
        drawPanel(p);
      }
    } else if (k === "p") {
      psychBtn.click();
    } else if (k === "s") {
      const gSr = document.getElementById("gSr");
      if (gSr) { gSr.checked = !gSr.checked; gSr.dispatchEvent(new Event("change")); }
    } else if (k === "g") {
      window.location.href = "index.html";
    } else if (k === "escape") {
      setPanelTool(p, "crosshair");
      p.activeDrawing = null;
      resetPanelView(p);
      drawPanel(p);
    } else if (k === "+" || k === "=") {
      p.card.querySelector('[data-act="zin"]')?.click();
    } else if (k === "-") {
      p.card.querySelector('[data-act="zout"]')?.click();
    } else if (e.key === "ArrowLeft") {
      const span = p.viewEnd - p.viewStart;
      p.viewStart -= span * 0.12;
      p.viewEnd -= span * 0.12;
      drawPanel(p);
    } else if (e.key === "ArrowRight") {
      const span = p.viewEnd - p.viewStart;
      p.viewStart += span * 0.12;
      p.viewEnd += span * 0.12;
      drawPanel(p);
    }
  });

  let allSymbols = [];
  let gridGroup = "indices";

  const CORE_INDEX_ORDER = ["SENSEX", "NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"];
  const CORE_INDEX_SET = new Set(CORE_INDEX_ORDER);
  let gridLayout = "2x2";
  try {
    const savedLay = localStorage.getItem("hnse_grid_layout");
    if (savedLay === "1x1" || savedLay === "2x2") gridLayout = savedLay;
  } catch {}

  function applyGridLayoutClass() {
    if (!gridEl) return;
    if (gridLayout === "1x1") {
      gridEl.style.gridTemplateColumns = "1fr";
      gridEl.classList.add("layout-1x1");
    } else {
      gridEl.style.gridTemplateColumns = "";
      gridEl.classList.remove("layout-1x1");
    }
    const sel = document.getElementById("gridLayoutSelect");
    if (sel) sel.value = gridLayout;
  }

  function rebuildGridPanels() {
    gridEl.innerHTML = "";
    panels.length = 0;
    applyGridLayoutClass();
    const isIdx = (s) => CORE_INDEX_SET.has(String(s.symbol || "").toUpperCase()) || !s.hasVolume;
    let filtered = allSymbols.filter((s) => (gridGroup === "stocks" ? !isIdx(s) : isIdx(s)));
    // Keep the 5 core indices (including FINNIFTY) first in canonical order
    if (gridGroup !== "stocks") {
      filtered = [...filtered].sort((a, b) => {
        const ai = CORE_INDEX_ORDER.indexOf(String(a.symbol || "").toUpperCase());
        const bi = CORE_INDEX_ORDER.indexOf(String(b.symbol || "").toUpperCase());
        const ar = ai >= 0 ? ai : 99;
        const br = bi >= 0 ? bi : 99;
        return ar - br;
      });
    }
    const list = filtered.length ? filtered : allSymbols;
    INDICES = list.map((s, idx) => ({
      id: s.symbol,
      num: `#${idx + 1}`,
      label: s.label,
      name: s.name,
      color: s.color,
      hasVolume: Boolean(s.hasVolume),
    }));
    const tf = globalTf.value;
    const rng = globalRange.value;
    const cType = globalType.value;
    const renderList = gridLayout === "1x1" ? INDICES : INDICES.slice(0, 6);
    renderList.forEach((cfg, idx) => {
      const isSpan2 = gridLayout !== "1x1" && renderList.length % 2 === 1 && idx === renderList.length - 1;
      const p = createPanel(cfg, isSpan2);
      if (gridLayout === "1x1" && p.el) p.el.style.minHeight = "72vh";
      p.tf = tf;
      p.range = rng;
      p.chartType = cType;
      p.typeSel.value = cType;
      panels.push(p);
    });
    if (panels.length) setActivePanel(panels[0]);
    return loadAll().then(() => {
      document.getElementById("gridPlotOiBtn")?.click();
    });
  }

  const gridLayoutSelect = document.getElementById("gridLayoutSelect");
  if (gridLayoutSelect) {
    gridLayoutSelect.value = gridLayout;
    gridLayoutSelect.addEventListener("change", () => {
      gridLayout = gridLayoutSelect.value === "1x1" ? "1x1" : "2x2";
      try { localStorage.setItem("hnse_grid_layout", gridLayout); } catch {}
      rebuildGridPanels();
    });
  }

  const gridGroupSelect = document.getElementById("gridGroupSelect");
  if (gridGroupSelect) {
    gridGroupSelect.addEventListener("change", () => {
      gridGroup = gridGroupSelect.value;
      rebuildGridPanels();
    });
  }

  function isMarketTimeIST() {
    try {
      const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Kolkata",
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).formatToParts(new Date());
      const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
      if (map.weekday === "Sat" || map.weekday === "Sun") return false;
      const hm = Number(map.hour) * 60 + Number(map.minute);
      return hm >= 9 * 60 + 15 && hm <= 15 * 60 + 30;
    } catch {
      return false;
    }
  }

  function checkGridAlerts(sym, price) {
    try {
      const raw = localStorage.getItem("hnse_alerts");
      const list = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(list) || !list.length) return;
      let changed = false;
      for (const a of list) {
        if (a.triggered || a.symbol !== sym) continue;
        if ((a.cond === "above" && price >= a.price) || (a.cond === "below" && price <= a.price)) {
          a.triggered = true;
          changed = true;
          const pStr = Number(price).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
          const tStr = Number(a.price).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
          if ("Notification" in window && Notification.permission === "granted") {
            new Notification(`Price Alert: ${sym}`, { body: `Current: ₹${pStr} (${a.cond} ₹${tStr})` });
          }
          fetch("/api/telegram/send", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              priority: "critical",
              dedupeKey: `price_alert:${sym}:${a.cond}:${a.price}`,
              cooldownSec: 60,
              text: `<b>🔔 Price Alert: ${sym}</b>\nCondition: ${String(a.cond).toUpperCase()} ₹${tStr}\nCurrent: <b>₹${pStr}</b>`,
            }),
          }).catch(() => {});
        }
      }
      if (changed) localStorage.setItem("hnse_alerts", JSON.stringify(list));
    } catch {}
  }

  let gridLiveInFlight = false;
  async function pollGridLive() {
    if (document.hidden || gridLiveInFlight || !panels.length) return;
    // Never poll or merge live candles when user is viewing a historical backtest date
    if (shared.endDate && shared.commonLatest && shared.endDate < shared.commonLatest) return;
    gridLiveInFlight = true;
    try {
      await Promise.all(
        panels.map(async (p) => {
          if (!p.candles.length) return;
          const reqSym = p.cfg.id;
          try {
            const res = await fetch(`/api/live?symbol=${encodeURIComponent(reqSym)}`);
            const d = await res.json();
            if (!res.ok || !d.ok) return;
            if (reqSym !== p.cfg.id || (d.symbol && d.symbol !== p.cfg.id)) return;
            // Re-check after await in case user jumped to a historical date while request was in flight
            if (shared.endDate && shared.commonLatest && shared.endDate < shared.commonLatest) return;

            const last = p.candles[p.candles.length - 1];
            const gapDays = (Date.parse(d.date) - Date.parse(last.date)) / 86400000;
            if (d.date < last.date || gapDays > 10) return;

            if (p.priceEl) p.priceEl.textContent = `₹${Number(d.close).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
            checkGridAlerts(reqSym, d.close);
            if (p.chgEl && d.changePct != null) {
              const sgn = d.changePct >= 0 ? "+" : "";
              p.chgEl.textContent = `${sgn}${d.changePct.toFixed(2)}%`;
              p.chgEl.className = `card-chg ${d.changePct >= 0 ? "up" : "down"}`;
            }

            // Keep date picker & refLine synced when live feed moves into a new trading day
            if (d.date > (shared.commonLatest || "")) {
              shared.commonLatest = d.date;
              shared.endDate = d.date;
              if (sharedDateInput) {
                if (!sharedDateInput.max || d.date > sharedDateInput.max) sharedDateInput.max = d.date;
                sharedDateInput.value = d.date;
              }
            }

            const tfStepMap = { "1m": 1, "5m": 5, "15m": 15, "30m": 30, "1h": 60 };
            const stepMin = tfStepMap[p.tf];
            if (stepMin) {
              const bars = Array.isArray(d.recentBars) && d.recentBars.length
                ? d.recentBars
                : [{ ts: d.ts, date: d.date, time: d.time, open: d.open, high: d.high, low: d.low, close: d.close, volume: d.volume || 0 }];
              const aggMap = new Map();
              for (const b of bars) {
                const hr = Number(b.time.slice(0, 2));
                const mn = Number(b.time.slice(3, 5));
                const bTime = stepMin === 60
                  ? `${String(hr).padStart(2, "0")}:00`
                  : `${String(hr).padStart(2, "0")}:${String(Math.floor(mn / stepMin) * stepMin).padStart(2, "0")}`;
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
              let added = 0;
              for (const ab of aggBars) {
                const exIdx = p.tsIndex.get(ab.ts);
                if (exIdx != null) {
                  p.candles[exIdx] = ab;
                } else if (ab.ts > p.candles[p.candles.length - 1].ts) {
                  p.tsIndex.set(ab.ts, p.candles.length);
                  p.candles.push(ab);
                  added += 1;
                }
              }
              if (added > 0) p.viewEnd += added;
              recomputePanel(p);
              drawPanel(p);
            } else if (p.tf === "1d" && d.date === last.date) {
              last.close = d.close;
              if (d.high > last.high) last.high = d.high;
              if (d.low < last.low) last.low = d.low;
              last.volume = Math.max(last.volume || 0, d.volume || 0);
              recomputePanel(p);
              drawPanel(p);
            }
          } catch {}
        })
      );
    } finally {
      gridLiveInFlight = false;
    }
  }

  // Light / Dark Theme toggle (synced with all pages via plain localStorage "hnse_theme")
  function readGridTheme() {
    try {
      const raw = localStorage.getItem("hnse_theme") || "dark";
      return raw.replace(/^"+|"+$/g, "") === "light" ? "light" : "dark";
    } catch { return "dark"; }
  }
  const gridThemeToggleBtn = document.getElementById("gridThemeToggleBtn");
  function applyGridTheme(theme) {
    const t = theme === "light" ? "light" : "dark";
    if (t === "light") {
      document.documentElement.dataset.theme = "light";
      if (gridThemeToggleBtn) { gridThemeToggleBtn.textContent = "☾ Dark Theme"; gridThemeToggleBtn.title = "Switch to Dark Theme"; }
    } else {
      delete document.documentElement.dataset.theme;
      if (gridThemeToggleBtn) { gridThemeToggleBtn.textContent = "☀ Light Theme"; gridThemeToggleBtn.title = "Switch to Light Theme"; }
    }
    try { localStorage.setItem("hnse_theme", t); } catch {}
    scheduleDrawAll();
  }
  applyGridTheme(readGridTheme());
  window.addEventListener("storage", (e) => {
    if (e.key === "hnse_theme") applyGridTheme(readGridTheme());
  });
  if (gridThemeToggleBtn) {
    gridThemeToggleBtn.addEventListener("click", () => {
      applyGridTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light");
    });
  }

  // Common Header Menu (☰ Menu ▾) + Settings & Telegram Modal + Sync + Lock
  const gridMenuBtn = document.getElementById("gridMenuBtn");
  const gridMenu = document.getElementById("gridMenu");
  if (gridMenuBtn && gridMenu) {
    gridMenuBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = gridMenu.hidden;
      gridMenu.hidden = !willOpen;
      if (willOpen) {
        const r = gridMenuBtn.getBoundingClientRect();
        gridMenu.style.top = `${Math.round(r.bottom + 5)}px`;
        gridMenu.style.left = `${Math.max(8, Math.round(r.right - 210))}px`;
      }
    });
    document.addEventListener("click", (e) => {
      if (!gridMenu.hidden && !gridMenu.contains(e.target) && e.target !== gridMenuBtn) {
        gridMenu.hidden = true;
      }
    });
    gridMenu.addEventListener("click", () => { gridMenu.hidden = true; });
  }

  const gridSyncDataBtn = document.getElementById("gridSyncDataBtn");
  if (gridSyncDataBtn) {
    gridSyncDataBtn.addEventListener("click", async () => {
      const orig = gridSyncDataBtn.textContent;
      gridSyncDataBtn.textContent = "⟳ Syncing…";
      try {
        await fetch("/api/sync-yf", { method: "POST" });
        loadAll();
      } catch {}
      finally {
        gridSyncDataBtn.textContent = orig;
      }
    });
  }

  const gridLockAppBtn = document.getElementById("gridLockAppBtn");
  if (gridLockAppBtn) {
    gridLockAppBtn.addEventListener("click", async () => {
      try {
        const res = await fetch("/api/logout", { method: "POST" });
        const d = await res.json().catch(() => ({}));
        if (d.pinConfigured === false) {
          alert("No APP_PIN configured yet. Create a .env file with APP_PIN=your_pin and restart server.py to enable Lock App.");
          return;
        }
      } catch {}
      window.location.href = "/login";
    });
  }

  const gridSettingsBtn = document.getElementById("gridSettingsBtn");
  const gridSettingsModal = document.getElementById("gridSettingsModal");
  const gridCloseSettingsBtn = document.getElementById("gridCloseSettingsBtn");
  const gridTgEnabledChk = document.getElementById("gridTgEnabledChk");
  const gridTgTokenInput = document.getElementById("gridTgTokenInput");
  const gridTgTokenState = document.getElementById("gridTgTokenState");
  const gridTgChatIdInput = document.getElementById("gridTgChatIdInput");
  const gridTgStatusMsg = document.getElementById("gridTgStatusMsg");
  const gridTgSaveBtn = document.getElementById("gridTgSaveBtn");
  const gridTgTestBtn = document.getElementById("gridTgTestBtn");

  async function loadGridSettingsUI() {
    try {
      const res = await fetch("/api/settings");
      const d = await res.json();
      gridTgEnabledChk.checked = Boolean(d.telegramEnabled);
      gridTgChatIdInput.value = d.telegramChatId || "";
      gridTgTokenInput.value = "";
      gridTgTokenState.textContent = d.hasBotToken ? `(Saved: ${d.botTokenMasked})` : "(Not set)";
      gridTgStatusMsg.textContent = "";
    } catch {
      gridTgStatusMsg.textContent = "Failed to load settings.";
    }
  }

  if (gridSettingsBtn && gridSettingsModal) {
    gridSettingsBtn.addEventListener("click", () => {
      gridSettingsModal.hidden = false;
      loadGridSettingsUI();
    });
    gridCloseSettingsBtn?.addEventListener("click", () => { gridSettingsModal.hidden = true; });
    gridSettingsModal.addEventListener("click", (e) => {
      if (e.target === gridSettingsModal) gridSettingsModal.hidden = true;
    });
    gridTgSaveBtn?.addEventListener("click", async () => {
      gridTgStatusMsg.style.color = "#60a5fa";
      gridTgStatusMsg.textContent = "Saving…";
      try {
        const res = await fetch("/api/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            telegramEnabled: gridTgEnabledChk.checked,
            telegramChatId: gridTgChatIdInput.value.trim(),
            telegramBotToken: gridTgTokenInput.value.trim(),
          }),
        });
        const d = await res.json();
        if (!res.ok || !d.ok) throw new Error(d.error || "Save failed");
        await loadGridSettingsUI();
        gridTgStatusMsg.style.color = "#4ade80";
        gridTgStatusMsg.textContent = "Settings saved locally!";
      } catch (err) {
        gridTgStatusMsg.style.color = "#f87171";
        gridTgStatusMsg.textContent = "Error: " + err.message;
      }
    });
    gridTgTestBtn?.addEventListener("click", async () => {
      gridTgStatusMsg.style.color = "#60a5fa";
      gridTgStatusMsg.textContent = "Sending test message…";
      try {
        const res = await fetch("/api/telegram/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "✅ Test alert from MarketDesk Multi-Chart Grid" }),
        });
        const d = await res.json();
        gridTgStatusMsg.style.color = d.ok ? "#4ade80" : "#f87171";
        gridTgStatusMsg.textContent = d.ok ? "Test alert sent!" : (d.error || d.message || "Failed");
      } catch (err) {
        gridTgStatusMsg.style.color = "#f87171";
        gridTgStatusMsg.textContent = "Error: " + err.message;
      }
    });
  }

  // Boot: fetch available symbols from API, build 2-per-row grid, and sync all to latest common date
  (async () => {
    try {
      const res = await fetch("/api/symbols");
      const data = await res.json();
      allSymbols = data.symbols || [];
      if (allSymbols.length) {
        const minDates = allSymbols.map((s) => s.minDate).filter(Boolean).sort();
        const maxDates = allSymbols.map((s) => s.maxDate).filter(Boolean).sort();
        shared.commonLatest = maxDates[0] || "";
        shared.endDate = shared.commonLatest;
        if (minDates.length) sharedDateInput.min = minDates[0];
        if (maxDates.length) sharedDateInput.max = maxDates[maxDates.length - 1];
        if (shared.commonLatest) sharedDateInput.value = shared.commonLatest;
        rebuildGridPanels();
        if (isMarketTimeIST()) {
          setTimeout(pollGridLive, 1500);
          setInterval(pollGridLive, 5000);
        } else {
          // After market close: do a one-time fetch so today's full session (09:15–15:30) is shown
          setTimeout(pollGridLive, 800);
        }
      }
    } catch (e) {
      console.error(e);
    }
  })();
})();
