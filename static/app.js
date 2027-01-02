/* Multi-Index Indian Market Chart & Analysis Tool (SENSEX / NIFTY 50 / BANKNIFTY) */
(() => {
  "use strict";

  const SYMBOL_INFO = {
    SENSEX: { label: "BSE SENSEX", name: "BSE SENSEX", color: "#ef4444" },
    NIFTY: { label: "NIFTY 50", name: "NIFTY 50", color: "#38bdf8" },
    BANKNIFTY: { label: "BANKNIFTY", name: "NIFTY BANK", color: "#4ade80" },
    FINNIFTY: { label: "FINNIFTY", name: "NIFTY FIN SERVICE", color: "#f59e0b" },
    MIDCPNIFTY: { label: "MIDCPNIFTY", name: "NIFTY MID SELECT", color: "#a855f7" },
  };

  const state = {
    symbol: "SENSEX",
    tf: "5m",
    range: "1M",
    endDate: "",
    chartType: "candles",
    autoScale: true,
    compareMode: false,
    tool: "crosshair",
    candles: [],
    prevClose: null,
    sessionDate: "",
    metaBySymbol: {},
    compareData: null,

    // Viewport indices (floating for smooth pan/zoom)
    viewStart: 0,
    viewEnd: 100,
    yMin: null,
    yMax: null,
    yZoom: 1.0,
    yPan: 0.0,

    // Overlays
    ov: {
      ema9: false,
      ema21: false,
      sma50: false,
      vwap: false,
      bb: false,
      supertrend: false,
      cpr: false,
      orb: false,
      sr: false,
      patterns: false,
      rsi: false,
      macd: false,
      vol: true,
      psych: false,
    },
    refLine: null, // { time: "09:25", field: "close" }

    // Interaction
    hoverIdx: -1,
    hoverX: -1,
    hoverY: -1,
    dragging: false,
    dragMode: null, // "pan" | "yscale" | "draw"
    dragStartX: 0,
    dragStartY: 0,
    dragOrigStart: 0,
    dragOrigEnd: 0,
    dragOrigYZoom: 1,
    dragOrigYPan: 0,

    // Drawings keyed by symbol in memory
    drawingsBySymbol: { SENSEX: [], NIFTY50: [], BANKNIFTY: [] },
    activeDrawing: null,

    // Cached computed arrays
    ema9: [],
    ema21: [],
    sma50: [],
    vwap: [],
    bbUpper: [],
    bbMid: [],
    bbLower: [],
    stLine: [],
    stDir: [],
    cprLevels: null,
    orbRange: null,
    macdLine: [],
    macdSig: [],
    macdHist: [],
    haCandles: [],
    rsi14: [],
    srLevels: [],
  };

  const MARGIN = { top: 28, right: 78, bottom: 26, left: 10 };
  const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];

  // DOM refs
  const canvas = document.getElementById("chartCanvas");
  const ctx = canvas.getContext("2d");
  const stage = document.getElementById("chartStage");
  const headerPill = document.getElementById("headerPill");
  const symbolTitle = document.getElementById("symbolTitle");
  const endDateInput = document.getElementById("endDateInput");
  const tfSelect = document.getElementById("tfSelect");
  const rangeSelect = document.getElementById("rangeSelect");
  const chartTypeSelect = document.getElementById("chartTypeSelect");
  const prevCloseVal = document.getElementById("prevCloseVal");
  const lastPriceVal = document.getElementById("lastPriceVal");
  const changeVal = document.getElementById("changeVal");
  const barCountVal = document.getElementById("barCountVal");
  const ohlcLegend = document.getElementById("ohlcLegend");
  const compareLegend = document.getElementById("compareLegend");
  const toastEl = document.getElementById("toast");
  const statsDrawer = document.getElementById("statsDrawer");
  const statsTitle = document.getElementById("statsTitle");
  const statsBody = document.getElementById("statsBody");
  const statsToggleBtn = document.getElementById("statsToggleBtn");
  const compareBtn = document.getElementById("compareBtn");
  const autoScaleBtn = document.getElementById("autoScaleBtn");

  let toastTimer = null;
  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2000);
  }

  function fmtNum(v, decimals = 2) {
    if (v == null || !Number.isFinite(v)) return "—";
    return v.toLocaleString("en-IN", {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
  }

  function fmtINR(v) {
    if (v == null || !Number.isFinite(v)) return "₹—";
    return "₹" + fmtNum(v, 2);
  }

  function getDrawings() {
    if (!state.drawingsBySymbol[state.symbol]) state.drawingsBySymbol[state.symbol] = [];
    return state.drawingsBySymbol[state.symbol];
  }

  // ---------- Indicator calculations ----------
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

  function calcSMA(closes, period) {
    const out = new Array(closes.length).fill(null);
    if (closes.length < period) return out;
    let sum = 0;
    for (let i = 0; i < closes.length; i++) {
      sum += closes[i];
      if (i >= period) sum -= closes[i - period];
      if (i >= period - 1) out[i] = sum / period;
    }
    return out;
  }

  // Equal-weighted intraday typical-price running average (since CSV has no volume)
  function calcSessionVwap(candles) {
    const out = new Array(candles.length).fill(null);
    let curDate = null;
    let sumTp = 0;
    let cnt = 0;
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      if (c.date !== curDate) {
        curDate = c.date;
        sumTp = 0;
        cnt = 0;
      }
      sumTp += (c.high + c.low + c.close) / 3;
      cnt += 1;
      out[i] = sumTp / cnt;
    }
    return out;
  }

  function calcRSI(closes, period = 14) {
    const out = new Array(closes.length).fill(null);
    if (closes.length <= period) return out;
    let gains = 0;
    let losses = 0;
    for (let i = 1; i <= period; i++) {
      const d = closes[i] - closes[i - 1];
      if (d > 0) gains += d;
      else losses += -d;
    }
    let avgG = gains / period;
    let avgL = losses / period;
    out[period] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
    for (let i = period + 1; i < closes.length; i++) {
      const d = closes[i] - closes[i - 1];
      avgG = (avgG * (period - 1) + (d > 0 ? d : 0)) / period;
      avgL = (avgL * (period - 1) + (d < 0 ? -d : 0)) / period;
      out[i] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
    }
    return out;
  }

  function calcSRLevels(candles) {
    if (candles.length < 20) return [];
    // Use the most recent 2,000 bars if dataset is huge so S/R stays relevant & fast
    const slice = candles.length > 2000 ? candles.slice(candles.length - 2000) : candles;
    const pivots = [];
    const win = Math.max(3, Math.min(8, Math.floor(slice.length / 40)));
    for (let i = win; i < slice.length - win; i++) {
      let isHigh = true;
      let isLow = true;
      const hi = slice[i].high;
      const lo = slice[i].low;
      for (let j = i - win; j <= i + win; j++) {
        if (j === i) continue;
        if (slice[j].high >= hi) isHigh = false;
        if (slice[j].low <= lo) isLow = false;
      }
      if (isHigh) pivots.push({ price: hi, type: "R" });
      if (isLow) pivots.push({ price: lo, type: "S" });
    }
    if (!pivots.length) return [];

    // Cluster levels within 2.5% of slice range (loop avoids call stack overflow)
    let allMin = Infinity;
    let allMax = -Infinity;
    for (let i = 0; i < slice.length; i++) {
      if (slice[i].low < allMin) allMin = slice[i].low;
      if (slice[i].high > allMax) allMax = slice[i].high;
    }
    const tol = Math.max((allMax - allMin) * 0.025, 1);

    pivots.sort((a, b) => a.price - b.price);
    const clusters = [];
    for (const p of pivots) {
      const last = clusters[clusters.length - 1];
      if (last && Math.abs(p.price - last.price) <= tol) {
        last.sum += p.price;
        last.count += 1;
        last.price = last.sum / last.count;
      } else {
        clusters.push({ price: p.price, sum: p.price, count: 1, type: p.type });
      }
    }
    clusters.sort((a, b) => b.count - a.count);
    return clusters.slice(0, 6).sort((a, b) => a.price - b.price);
  }

  function calcBB(closes, period = 20, mult = 2) {
    const n = closes.length;
    const upper = new Array(n).fill(null);
    const mid = new Array(n).fill(null);
    const lower = new Array(n).fill(null);
    if (n < period) return { upper, mid, lower };
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += closes[i];
      if (i >= period) sum -= closes[i - period];
      if (i >= period - 1) {
        const m = sum / period;
        let sq = 0;
        for (let j = i - period + 1; j <= i; j++) {
          const d = closes[j] - m;
          sq += d * d;
        }
        const sd = Math.sqrt(sq / period);
        mid[i] = m;
        upper[i] = m + mult * sd;
        lower[i] = m - mult * sd;
      }
    }
    return { upper, mid, lower };
  }

  function calcHeikinAshi(candles) {
    const out = new Array(candles.length);
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      const haClose = (c.open + c.high + c.low + c.close) / 4;
      const haOpen = i === 0 ? (c.open + c.close) / 2 : (out[i - 1].open + out[i - 1].close) / 2;
      const haHigh = Math.max(c.high, haOpen, haClose);
      const haLow = Math.min(c.low, haOpen, haClose);
      out[i] = { ...c, open: haOpen, high: haHigh, low: haLow, close: haClose };
    }
    return out;
  }

  function calcSupertrend(candles, period = 10, mult = 3) {
    const n = candles.length;
    const line = new Array(n).fill(null);
    const dir = new Array(n).fill(1); // 1 = bullish (green), -1 = bearish (red)
    if (n <= period) return { line, dir };
    const tr = new Array(n).fill(0);
    for (let i = 0; i < n; i++) {
      const c = candles[i];
      if (i === 0) tr[i] = c.high - c.low;
      else {
        const pc = candles[i - 1].close;
        tr[i] = Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
      }
    }
    const atr = new Array(n).fill(null);
    let s = 0;
    for (let i = 0; i < period; i++) s += tr[i];
    atr[period - 1] = s / period;
    for (let i = period; i < n; i++) atr[i] = (atr[i - 1] * (period - 1) + tr[i]) / period;

    let upper = 0, lower = 0, prevUpper = 0, prevLower = 0, trend = 1;
    for (let i = period - 1; i < n; i++) {
      const c = candles[i];
      const hl2 = (c.high + c.low) / 2;
      const bu = hl2 + mult * atr[i];
      const bl = hl2 - mult * atr[i];
      if (i === period - 1) {
        upper = bu; lower = bl; trend = 1;
      } else {
        const pc = candles[i - 1].close;
        upper = (bu < prevUpper || pc > prevUpper) ? bu : prevUpper;
        lower = (bl > prevLower || pc < prevLower) ? bl : prevLower;
        if (trend === 1 && c.close < lower) trend = -1;
        else if (trend === -1 && c.close > upper) trend = 1;
      }
      prevUpper = upper;
      prevLower = lower;
      dir[i] = trend;
      line[i] = trend === 1 ? lower : upper;
    }
    return { line, dir };
  }

  function calcCPR(candles) {
    if (candles.length < 2) return null;
    const latestDate = candles[candles.length - 1].date;
    let prevDate = null;
    for (let i = candles.length - 1; i >= 0; i--) {
      if (candles[i].date < latestDate) { prevDate = candles[i].date; break; }
    }
    if (!prevDate) return null;
    let h = -Infinity, l = Infinity, c = null;
    for (let i = 0; i < candles.length; i++) {
      if (candles[i].date === prevDate) {
        if (candles[i].high > h) h = candles[i].high;
        if (candles[i].low < l) l = candles[i].low;
        c = candles[i].close;
      }
    }
    if (!Number.isFinite(h) || !Number.isFinite(l) || c == null) return null;
    const p = (h + l + c) / 3;
    const bc = (h + l) / 2;
    const tc = (p - bc) + p;
    const r1 = 2 * p - l;
    const s1 = 2 * p - h;
    const r2 = p + (h - l);
    const s2 = p - (h - l);
    return { date: prevDate, p, tc: Math.max(tc, bc), bc: Math.min(tc, bc), r1, s1, r2, s2 };
  }

  function calcORB(candles) {
    if (!candles.length) return null;
    const targetDate = candles[candles.length - 1].date;
    let hi = -Infinity, lo = Infinity, found = false;
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      if (c.date !== targetDate) continue;
      if (c.time >= "09:15" && c.time < "09:30") {
        if (c.high > hi) hi = c.high;
        if (c.low < lo) lo = c.low;
        found = true;
      }
    }
    return found ? { date: targetDate, high: hi, low: lo } : null;
  }

  function calcMACD(closes) {
    const n = closes.length;
    const e12 = calcEMA(closes, 12);
    const e26 = calcEMA(closes, 26);
    const line = new Array(n).fill(null);
    const validIdx = [];
    const validVals = [];
    for (let i = 0; i < n; i++) {
      if (e12[i] != null && e26[i] != null) {
        const v = e12[i] - e26[i];
        line[i] = v;
        validIdx.push(i);
        validVals.push(v);
      }
    }
    const sigSub = calcEMA(validVals, 9);
    const sig = new Array(n).fill(null);
    const hist = new Array(n).fill(null);
    for (let k = 0; k < validIdx.length; k++) {
      const i = validIdx[k];
      if (sigSub[k] != null) {
        sig[i] = sigSub[k];
        hist[i] = line[i] - sigSub[k];
      }
    }
    return { line, sig, hist };
  }

  function recomputeIndicators() {
    const closes = state.candles.map((c) => c.close);
    state.ema9 = calcEMA(closes, 9);
    state.ema21 = calcEMA(closes, 21);
    state.sma50 = calcSMA(closes, 50);
    state.vwap = calcSessionVwap(state.candles);
    const bb = calcBB(closes, 20, 2);
    state.bbUpper = bb.upper;
    state.bbMid = bb.mid;
    state.bbLower = bb.lower;
    const st = calcSupertrend(state.candles, 10, 3);
    state.stLine = st.line;
    state.stDir = st.dir;
    state.cprLevels = calcCPR(state.candles);
    state.orbRange = calcORB(state.candles);
    const mc = calcMACD(closes);
    state.macdLine = mc.line;
    state.macdSig = mc.sig;
    state.macdHist = mc.hist;
    state.haCandles = calcHeikinAshi(state.candles);
    state.rsi14 = calcRSI(closes, 14);
    state.srLevels = calcSRLevels(state.candles);
    state.patterns = calcChartPatterns(state.candles);
  }

  function calcChartPatterns(candles) {
    const out = { markers: [], structures: [] };
    if (!candles || candles.length < 5) return out;
    const body = (c) => Math.abs(c.close - c.open);
    const rng = (c) => Math.max(0.0001, c.high - c.low);
    const isBull = (c) => c.close > c.open;
    const isBear = (c) => c.close < c.open;
    const upperWick = (c) => c.high - Math.max(c.open, c.close);
    const lowerWick = (c) => Math.min(c.open, c.close) - c.low;

    // 1. Candlestick patterns
    for (let i = 2; i < candles.length; i++) {
      const c = candles[i];
      const p1 = candles[i - 1];
      const p2 = candles[i - 2];
      const b = body(c), r = rng(c);
      const uw = upperWick(c), lw = lowerWick(c);

      // Morning Star (3-candle bullish reversal)
      if (isBear(p2) && body(p2) / rng(p2) > 0.5 && body(p1) / rng(p1) < 0.35 && isBull(c) && c.close > (p2.open + p2.close) / 2) {
        out.markers.push({ idx: i, price: c.low, label: "M-Star", dir: "bull", title: "Morning Star" });
        continue;
      }
      // Evening Star (3-candle bearish reversal)
      if (isBull(p2) && body(p2) / rng(p2) > 0.5 && body(p1) / rng(p1) < 0.35 && isBear(c) && c.close < (p2.open + p2.close) / 2) {
        out.markers.push({ idx: i, price: c.high, label: "E-Star", dir: "bear", title: "Evening Star" });
        continue;
      }
      // Bullish Engulfing
      if (isBear(p1) && isBull(c) && c.open <= p1.close && c.close >= p1.open && b > body(p1) * 1.15) {
        out.markers.push({ idx: i, price: c.low, label: "B-Eng", dir: "bull", title: "Bullish Engulfing" });
        continue;
      }
      // Bearish Engulfing
      if (isBull(p1) && isBear(c) && c.open >= p1.close && c.close <= p1.open && b > body(p1) * 1.15) {
        out.markers.push({ idx: i, price: c.high, label: "S-Eng", dir: "bear", title: "Bearish Engulfing" });
        continue;
      }
      // Hammer (bullish reversal after dip)
      if (lw >= b * 2.0 && uw <= b * 0.6 && b / r >= 0.12 && c.close <= p1.high && p1.close <= p2.close) {
        out.markers.push({ idx: i, price: c.low, label: "Hammer", dir: "bull", title: "Hammer" });
        continue;
      }
      // Shooting Star (bearish reversal after rise)
      if (uw >= b * 2.0 && lw <= b * 0.6 && b / r >= 0.12 && c.high >= p1.high && p1.close >= p2.close) {
        out.markers.push({ idx: i, price: c.high, label: "Star", dir: "bear", title: "Shooting Star" });
        continue;
      }
      // Doji (indecision)
      if (b / r <= 0.08 && r > 0) {
        out.markers.push({ idx: i, price: c.high, label: "Doji", dir: "neutral", title: "Doji" });
      }
    }

    // 2. Swing Double Top (M) & Double Bottom (W) structures
    const lb = 4;
    const pivotHighs = [], pivotLows = [];
    for (let i = lb; i < candles.length - lb; i++) {
      let isHi = true, isLo = true;
      for (let j = i - lb; j <= i + lb; j++) {
        if (j === i) continue;
        if (candles[j].high >= candles[i].high) isHi = false;
        if (candles[j].low <= candles[i].low) isLo = false;
      }
      if (isHi) pivotHighs.push({ idx: i, price: candles[i].high });
      if (isLo) pivotLows.push({ idx: i, price: candles[i].low });
    }
    for (let a = 1; a < pivotHighs.length; a++) {
      const h1 = pivotHighs[a - 1], h2 = pivotHighs[a];
      const gap = h2.idx - h1.idx;
      if (gap >= 8 && gap <= 80) {
        const diff = Math.abs(h1.price - h2.price) / Math.max(h1.price, h2.price);
        if (diff <= 0.015) {
          out.structures.push({ type: "DT", i1: h1.idx, p1: h1.price, i2: h2.idx, p2: h2.price, label: "D-Top (M)", dir: "bear" });
        }
      }
    }
    for (let a = 1; a < pivotLows.length; a++) {
      const l1 = pivotLows[a - 1], l2 = pivotLows[a];
      const gap = l2.idx - l1.idx;
      if (gap >= 8 && gap <= 80) {
        const diff = Math.abs(l1.price - l2.price) / Math.max(l1.price, l2.price);
        if (diff <= 0.015) {
          out.structures.push({ type: "DB", i1: l1.idx, p1: l1.price, i2: l2.idx, p2: l2.price, label: "D-Bot (W)", dir: "bull" });
        }
      }
    }
    return out;
  }

  function drawChartPatterns(plotW, plotH, yMin, yMax, i0, i1) {
    if (!state.ov.patterns || !state.patterns) return;
    if (!["1d", "1w", "1mo"].includes(state.tf)) return;
    const visCount = i1 - i0 + 1;
    const { markers, structures } = state.patterns;

    // Double Top / Double Bottom lines
    for (const s of structures) {
      if (s.i2 < i0 || s.i1 > i1) continue;
      const x1 = idxToX(s.i1, plotW), y1 = priceToY(s.p1, yMin, yMax, plotH);
      const x2 = idxToX(s.i2, plotW), y2 = priceToY(s.p2, yMin, yMax, plotH);
      const col = s.dir === "bull" ? "#22c55e" : "#ef4444";
      ctx.save();
      ctx.setLineDash([5, 3]);
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.restore();
      const mx = (x1 + x2) / 2, my = Math.min(y1, y2) + (s.dir === "bull" ? 16 : -14);
      ctx.font = "bold 9.5px ui-monospace, monospace";
      const tw = ctx.measureText(s.label).width + 8;
      ctx.fillStyle = s.dir === "bull" ? "rgba(22,163,74,0.9)" : "rgba(220,38,38,0.9)";
      ctx.beginPath();
      ctx.roundRect(mx - tw / 2, my - 7, tw, 14, 3);
      ctx.fill();
      ctx.fillStyle = "#fff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(s.label, mx, my);
    }

    // Candlestick markers (hide when zoomed way out to avoid clutter)
    if (visCount <= 350) {
      let lastX = -999;
      ctx.font = "bold 9px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (const m of markers) {
        if (m.idx < i0 || m.idx > i1) continue;
        const x = idxToX(m.idx, plotW);
        if (x - lastX < 34) continue;
        const y = priceToY(m.price, yMin, yMax, plotH) + (m.dir === "bull" ? 14 : -14);
        const tw = ctx.measureText(m.label).width + 6;
        ctx.fillStyle = m.dir === "bull"
          ? "rgba(22, 163, 74, 0.88)"
          : m.dir === "bear"
          ? "rgba(220, 38, 38, 0.88)"
          : "rgba(100, 116, 139, 0.85)";
        ctx.beginPath();
        ctx.roundRect(x - tw / 2, y - 6.5, tw, 13, 3);
        ctx.fill();
        ctx.fillStyle = "#f8fafc";
        ctx.fillText(m.label, x, y);
        lastX = x;
      }
    }
  }

  let allSymbolsList = [];
  let activeGroup = "indices";

  function renderSymbolSwitcher() {
    const switcher = document.getElementById("symbolSwitcher");
    if (!switcher) return;
    const filtered = allSymbolsList.filter((m) =>
      activeGroup === "stocks" ? m.hasVolume : !m.hasVolume
    );
    const list = filtered.length ? filtered : allSymbolsList;
    if (!list.some((m) => m.symbol === state.symbol)) {
      state.symbol = list[0].symbol;
    }
    switcher.innerHTML = list
      .map(
        (m) =>
          `<button class="sym-btn${m.symbol === state.symbol ? " active" : ""}" data-symbol="${m.symbol}">${m.label}</button>`
      )
      .join("");
  }

  // ---------- API loading ----------
  async function loadSymbolsMeta() {
    try {
      const res = await fetch("/api/symbols");
      const data = await res.json();
      allSymbolsList = data.symbols || [];
      if (allSymbolsList.length) {
        for (const m of allSymbolsList) {
          state.metaBySymbol[m.symbol] = m;
          SYMBOL_INFO[m.symbol] = { label: m.label, name: m.name, color: m.color };
        }
        renderSymbolSwitcher();
      }
      applyDateBounds();
    } catch (e) {
      console.error("Failed to load symbols meta:", e);
    }
  }

  function applyDateBounds() {
    const m = state.metaBySymbol[state.symbol];
    if (!m) return;
    endDateInput.min = m.minDate;
    endDateInput.max = m.maxDate;
    if (!state.endDate) endDateInput.value = m.maxDate;
    const gt = document.getElementById("goToDateInput");
    if (gt) { gt.min = m.minDate; gt.max = m.maxDate; }
  }

  async function loadDrawings(sym) {
    try {
      const res = await fetch(`/api/drawings?symbol=${encodeURIComponent(sym)}`);
      const data = await res.json();
      state.drawingsBySymbol[sym] = Array.isArray(data.drawings) ? data.drawings : [];
    } catch {
      state.drawingsBySymbol[sym] = [];
    }
  }

  let loadSeq = 0;

  async function loadData(resetViewport = true) {
    const seq = ++loadSeq;
    const reqSymbol = state.symbol;
    const info = SYMBOL_INFO[state.symbol] || { label: state.symbol, name: state.symbol };
    symbolTitle.innerHTML =
      info.label.toUpperCase() === info.name.toUpperCase()
        ? info.label
        : `${info.label} <span class="dot">•</span> ${info.name}`;
    const mobileSymBadge = document.getElementById("mobileSymBadge");
    if (mobileSymBadge) mobileSymBadge.textContent = info.label || state.symbol;
    headerPill.textContent = `${info.name} Chart • Loading…`;
    const chartLoader = document.getElementById("chartLoader");
    const chartLoaderText = document.getElementById("chartLoaderText");
    if (chartLoader) {
      if (chartLoaderText) chartLoaderText.textContent = `Loading ${info.label || reqSymbol} (${state.tf})…`;
      chartLoader.hidden = false;
    }

    const qs = new URLSearchParams({
      symbol: reqSymbol,
      tf: state.tf,
      range: state.range,
    });
    if (state.endDate) qs.set("end", state.endDate);

    try {
      const res = await fetch(`/api/candles?${qs.toString()}`);
      const data = await res.json();
      // Discard stale out-of-order response if user already switched symbols/ranges
      if (seq !== loadSeq || reqSymbol !== state.symbol) return;
      if (data.error) {
        showToast(data.error);
        return;
      }
      state.candles = data.candles || [];
      const isFullLoad = !state.endDate || !endDateInput?.max || state.endDate >= endDateInput.max;
      if (isFullLoad && (!state.fullCandles || state.fullSymTfRange !== `${reqSymbol}|${state.tf}|${state.range}` || state.candles.length >= state.fullCandles.length)) {
        state.fullCandles = state.candles;
        state.fullSymTfRange = `${reqSymbol}|${state.tf}|${state.range}`;
      }
      state.prevClose = data.prevClose;
      state.sessionDate = data.sessionDate || "";
      endDateInput.value = state.sessionDate;
      const kind = state.metaBySymbol[state.symbol]?.hasVolume ? "Stock" : "Index";
      headerPill.textContent = `${data.name} ${kind} • ${state.sessionDate || "—"}`;

      recomputeIndicators();
      updateHeaderPrices();

      if (resetViewport || state.viewEnd > state.candles.length) {
        resetView();
      }

      if (state.compareMode) {
        await loadCompareData();
      } else {
        compareLegend.classList.remove("show");
      }

      if (statsDrawer.classList.contains("open")) {
        loadStats();
      }

      if (typeof window._hnseAutoRefreshPlotOi === "function") {
        window._hnseAutoRefreshPlotOi(state.sessionDate || state.endDate || "");
      }
      render();
      if (typeof window.HNSE_ON_DATA_LOADED === "function") {
        window.HNSE_ON_DATA_LOADED(state.symbol, state.candles);
      }
    } catch (e) {
      if (seq !== loadSeq) return;
      console.error(e);
      showToast("Failed to load candles");
    } finally {
      if (seq === loadSeq) {
        const cl = document.getElementById("chartLoader");
        if (cl) cl.hidden = true;
      }
    }
  }

  async function loadCompareData() {
    compareBtn.disabled = true;
    compareBtn.textContent = "Loading…";
    compareLegend.classList.add("show");
    compareLegend.innerHTML = `<span class="cmp-item" style="color:#94a3b8">Loading comparison (${state.tf} • ${state.range})…</span>`;

    const qs = new URLSearchParams({
      symbol: state.symbol,
      tf: state.tf,
      range: state.range,
    });
    if (state.endDate) qs.set("end", state.endDate);
    try {
      const res = await fetch(`/api/compare?${qs.toString()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!data.series || !data.series.length) {
        throw new Error("No overlapping series found");
      }
      state.compareData = data;
      renderCompareLegend();
    } catch (e) {
      console.error(e);
      state.compareData = null;
      state.compareMode = false;
      compareBtn.classList.remove("active");
      compareLegend.classList.remove("show");
      showToast("Compare failed: " + (e.message || "error"));
    } finally {
      compareBtn.disabled = false;
      compareBtn.textContent = "Compare";
    }
  }

  function rebaseComparePct(seriesPoints, i0, idx) {
    // Rebase relative to first valid point >= i0 so all 3 lines start at 0% on the left edge
    let base = null;
    for (let i = Math.max(0, i0); i < seriesPoints.length; i++) {
      if (seriesPoints[i] != null) {
        base = seriesPoints[i];
        break;
      }
    }
    const val = idx >= 0 && idx < seriesPoints.length ? seriesPoints[idx] : null;
    if (base == null || val == null) return null;
    // points[i] is (P_i / P_0 - 1) * 100  =>  P_i / P_0 = 1 + points[i] / 100
    const r0 = 1 + base / 100;
    const ri = 1 + val / 100;
    if (r0 <= 0) return null;
    return (ri / r0 - 1) * 100;
  }

  function renderCompareLegend(hoverIdx = -1) {
    if (!state.compareMode || !state.compareData || !state.compareData.series?.length) {
      compareLegend.classList.remove("show");
      return;
    }
    const i0 = Math.max(0, Math.floor(state.viewStart));
    const i1 = Math.min(state.candles.length - 1, Math.ceil(state.viewEnd));
    const idx = hoverIdx >= 0 && hoverIdx < state.candles.length ? hoverIdx : i1;
    compareLegend.classList.add("show");
    const html = state.compareData.series
      .map((s) => {
        const val = rebaseComparePct(s.points, i0, idx);
        const sign = val > 0 ? "+" : "";
        const txt = val == null ? "—" : `${sign}${val.toFixed(2)}%`;
        return `<span class="cmp-item" style="color:${s.color}"><span class="cmp-dot" style="background:${s.color}"></span>${s.label}: ${txt}</span>`;
      })
      .join("");
    compareLegend.innerHTML = html;
  }

  function updateHeaderPrices() {
    prevCloseVal.textContent = fmtINR(state.prevClose);
    const last = state.candles.length ? state.candles[state.candles.length - 1].close : null;
    lastPriceVal.textContent = fmtINR(last);

    if (last != null && state.prevClose) {
      const diff = last - state.prevClose;
      const pct = (diff / state.prevClose) * 100;
      const sign = diff >= 0 ? "+" : "";
      changeVal.textContent = `${sign}${fmtNum(diff)} (${sign}${pct.toFixed(2)}%)`;
      changeVal.className = `chg-pill ${diff >= 0 ? "up" : "down"}`;
    } else {
      changeVal.textContent = "—";
      changeVal.className = "chg-pill";
    }
    barCountVal.textContent = state.candles.length ? `${state.candles.length.toLocaleString()} bars (${state.tf})` : "";
  }

  async function loadStats() {
    const qs = new URLSearchParams({
      symbol: state.symbol,
      tf: state.tf,
      range: state.range,
    });
    if (state.endDate) qs.set("end", state.endDate);
    statsTitle.textContent = `${SYMBOL_INFO[state.symbol].label} • Analytics`;
    statsBody.innerHTML = `<p class="muted-label">Calculating…</p>`;
    try {
      const res = await fetch(`/api/stats?${qs.toString()}`);
      const s = await res.json();
      if (!s.count) {
        statsBody.innerHTML = `<p class="muted-label">No data in range.</p>`;
        return;
      }
      const retCls = s.pctChange >= 0 ? "up" : "down";
      const sign = s.pctChange >= 0 ? "+" : "";
      statsBody.innerHTML = `
        <div class="stat-grid">
          <div class="stat-card">
            <div class="stat-label">Period Return</div>
            <div class="stat-val ${retCls}">${sign}${s.pctChange.toFixed(2)}%</div>
            <div class="stat-sub">${sign}${fmtNum(s.absChange)} pts</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Range</div>
            <div class="stat-val">${s.rangePct.toFixed(2)}%</div>
            <div class="stat-sub">${fmtNum(s.rangePts)} pts</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Period High</div>
            <div class="stat-val">${fmtNum(s.high)}</div>
            <div class="stat-sub">${s.highTs}</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Period Low</div>
            <div class="stat-val">${fmtNum(s.low)}</div>
            <div class="stat-sub">${s.lowTs}</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Max Drawdown</div>
            <div class="stat-val down">-${s.maxDrawdownPct.toFixed(2)}%</div>
            <div class="stat-sub">-${fmtNum(s.maxDrawdownPts)} pts</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Win Rate</div>
            <div class="stat-val">${s.winRate}%</div>
            <div class="stat-sub">${s.upCount}▲ / ${s.downCount}▼</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">RSI (14)</div>
            <div class="stat-val">${s.rsi14 != null ? s.rsi14.toFixed(1) : "—"}</div>
            <div class="stat-sub">${s.rsi14 != null ? (s.rsi14 >= 70 ? "Overbought" : s.rsi14 <= 30 ? "Oversold" : "Neutral") : "Need 15+ bars"}</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">ATR (14)</div>
            <div class="stat-val">${fmtNum(s.atr14)}</div>
            <div class="stat-sub">Avg rng: ${fmtNum(s.avgRange)}</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Ann. Volatility</div>
            <div class="stat-val">${s.annVol != null ? s.annVol.toFixed(1) + "%" : "—"}</div>
            <div class="stat-sub">${s.count} candles</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">CAGR</div>
            <div class="stat-val ${s.cagr != null ? (s.cagr >= 0 ? "up" : "down") : ""}">${s.cagr != null ? s.cagr.toFixed(2) + "%" : "—"}</div>
            <div class="stat-sub">${s.cagr != null ? "Annualized" : "Span < 6m"}</div>
          </div>
        </div>
        <div class="mover-section">
          <h4>Top Bullish Candles</h4>
          ${(s.best || []).map((m) => `<div class="mover-row"><span>${m.ts}</span><span class="up">+${m.pct.toFixed(2)}%</span></div>`).join("")}
        </div>
        <div class="mover-section">
          <h4>Top Bearish Candles</h4>
          ${(s.worst || []).map((m) => `<div class="mover-row"><span>${m.ts}</span><span class="down">${m.pct.toFixed(2)}%</span></div>`).join("")}
        </div>
      `;
    } catch {
      statsBody.innerHTML = `<p class="muted-label">Failed to load analytics.</p>`;
    }
  }

  // ---------- Viewport & coordinate helpers ----------
  function resetView() {
    const n = state.candles.length;
    const intraday = ["1m", "5m", "15m", "30m", "1h"].includes(state.tf);
    const padRight = Math.max(2, Math.min(8, n * 0.02));
    if (intraday && n > 260) {
      state.viewStart = n - 220;
      state.viewEnd = n - 0.5 + padRight;
    } else {
      state.viewStart = -0.5;
      state.viewEnd = Math.max(10, n - 0.5 + padRight);
    }
    state.yZoom = 1.0;
    state.yPan = 0.0;
    state.autoScale = true;
    autoScaleBtn.classList.add("active-soft");
  }

  function syncToolbarActive() {
    tfSelect.value = state.tf;
    rangeSelect.value = state.range;
  }

  function getLayout() {
    const rect = stage.getBoundingClientRect();
    const w = Math.max(200, Math.floor(rect.width));
    const h = Math.max(200, Math.floor(rect.height));
    const rsiH = state.ov.rsi && !state.compareMode ? Math.min(95, Math.floor(h * 0.19)) : 0;
    const macdH = state.ov.macd && !state.compareMode ? Math.min(95, Math.floor(h * 0.19)) : 0;
    const subTotal = (rsiH ? rsiH + 10 : 0) + (macdH ? macdH + 10 : 0);
    const plotW = w - MARGIN.left - MARGIN.right;
    const plotH = h - MARGIN.top - MARGIN.bottom - subTotal;
    const rsiTop = rsiH ? MARGIN.top + plotH + 10 : 0;
    const macdTop = macdH ? (rsiH ? rsiTop + rsiH + 10 : MARGIN.top + plotH + 10) : 0;
    return { w, h, plotW, plotH, rsiTop, rsiH, macdTop, macdH };
  }

  function idxToX(idx, plotW) {
    const span = state.viewEnd - state.viewStart;
    return MARGIN.left + ((idx - state.viewStart) / span) * plotW;
  }

  function xToIdx(x, plotW) {
    const span = state.viewEnd - state.viewStart;
    return state.viewStart + ((x - MARGIN.left) / plotW) * span;
  }

  function computeYBounds() {
    if (state.compareMode && state.compareData?.series?.length) {
      let lo = Infinity;
      let hi = -Infinity;
      const i0 = Math.max(0, Math.floor(state.viewStart));
      const i1 = Math.min(state.candles.length - 1, Math.ceil(state.viewEnd));
      const step = Math.max(1, Math.floor((i1 - i0 + 1) / 800));
      for (const s of state.compareData.series) {
        let base = null;
        for (let i = i0; i <= i1; i++) {
          if (s.points[i] != null) { base = s.points[i]; break; }
        }
        if (base == null) continue;
        const r0 = 1 + base / 100;
        if (r0 <= 0) continue;
        for (let i = i0; i <= i1; i += step) {
          const raw = s.points[i];
          if (raw != null) {
            const v = ((1 + raw / 100) / r0 - 1) * 100;
            if (v < lo) lo = v;
            if (v > hi) hi = v;
          }
        }
      }
      if (!Number.isFinite(lo)) return [-5, 5];
      const pad = Math.max((hi - lo) * 0.1, 0.25);
      lo -= pad;
      hi += pad;
      const mid = (lo + hi) / 2;
      const half = ((hi - lo) / 2) * state.yZoom;
      return [mid - half + state.yPan, mid + half + state.yPan];
    }

    const n = state.candles.length;
    if (!n) return [0, 100];
    const i0 = Math.max(0, Math.floor(state.viewStart));
    const i1 = Math.min(n - 1, Math.ceil(state.viewEnd));
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = i0; i <= i1; i++) {
      const c = state.candles[i];
      if (c.low < lo) lo = c.low;
      if (c.high > hi) hi = c.high;
    }
    if (state.ov.sr) {
      for (const lv of state.srLevels) {
        if (lv.price < lo && lv.price > lo * 0.97) lo = lv.price;
        if (lv.price > hi && lv.price < hi * 1.03) hi = lv.price;
      }
    }
    if (!Number.isFinite(lo) || hi === lo) {
      lo = lo || 0;
      hi = lo + 100;
    }
    const pad = (hi - lo) * 0.08;
    lo -= pad;
    hi += pad;
    const mid = (lo + hi) / 2;
    const half = ((hi - lo) / 2) * state.yZoom;
    return [mid - half + state.yPan, mid + half + state.yPan];
  }

  function priceToY(p, yMin, yMax, plotH) {
    return MARGIN.top + (1 - (p - yMin) / (yMax - yMin)) * plotH;
  }

  function yToPrice(y, yMin, yMax, plotH) {
    return yMin + (1 - (y - MARGIN.top) / plotH) * (yMax - yMin);
  }

  // ---------- Rendering ----------
  function render() {
    const dpr = window.devicePixelRatio || 1;
    const { w, h, plotW, plotH, rsiTop, rsiH, macdTop, macdH } = getLayout();
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      canvas.style.width = w + "px";
      canvas.style.height = h + "px";
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Background (adapts cleanly to soft low-glare Light / Dark theme)
    const isLight = document.documentElement.dataset.theme === "light";
    ctx.fillStyle = isLight ? "#fafbfc" : "#0b1019";
    ctx.fillRect(0, 0, w, h);

    if (!state.candles.length) {
      ctx.fillStyle = "#64748b";
      ctx.font = "14px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("No candle data available for this range.", w / 2, h / 2);
      return;
    }

    const [yMin, yMax] = computeYBounds();
    state.yMin = yMin;
    state.yMax = yMax;

    // Horizontal grid & Y-axis labels
    const yTicks = 6;
    ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (let i = 0; i <= yTicks; i++) {
      const t = i / yTicks;
      const val = yMin + t * (yMax - yMin);
      const y = Math.round(priceToY(val, yMin, yMax, plotH)) + 0.5;
      ctx.strokeStyle = isLight ? "#f0f3fa" : "#141d2c";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(MARGIN.left, y);
      ctx.lineTo(MARGIN.left + plotW, y);
      ctx.stroke();

      ctx.fillStyle = isLight ? "#787b86" : "#8293ae";
      const label = state.compareMode ? `${val >= 0 ? "+" : ""}${val.toFixed(2)}%` : val.toFixed(2);
      ctx.fillText(label, MARGIN.left + plotW + 8, y);
    }

    // Clip to plot region
    ctx.save();
    ctx.beginPath();
    ctx.rect(MARGIN.left, MARGIN.top, plotW, plotH);
    ctx.clip();

    // Vertical day separators & X labels collect (only when zoomed in enough to be readable)
    const i0 = Math.max(0, Math.floor(state.viewStart));
    const i1 = Math.min(state.candles.length - 1, Math.ceil(state.viewEnd));
    const visibleCount = i1 - i0 + 1;
    const intraday = ["1m", "5m", "15m", "30m", "1h"].includes(state.tf);
    const dayMarkers = [];
    if (intraday && visibleCount <= 1500) {
      for (let i = i0; i <= i1; i++) {
        if (i > 0 && state.candles[i].date !== state.candles[i - 1].date) {
          const x = Math.round(idxToX(i, plotW)) + 0.5;
          ctx.save();
          ctx.setLineDash([4, 4]);
          ctx.strokeStyle = isLight ? "#e2e6ee" : "#223047";
          ctx.beginPath();
          ctx.moveTo(x, MARGIN.top);
          ctx.lineTo(x, MARGIN.top + plotH);
          ctx.stroke();
          ctx.restore();
          dayMarkers.push({ x, date: state.candles[i].date });
        }
      }
    }

    if (state.compareMode && state.compareData?.series?.length) {
      drawCompareLines(plotW, plotH, yMin, yMax, i0, i1);
    } else {
      // Psychological round-number levels
      if (state.ov.psych) {
        const ySpan = yMax - yMin;
        const isLarge = state.symbol === "BANKNIFTY" || state.symbol === "SENSEX";
        const isStock = Boolean(state.metaBySymbol[state.symbol]?.hasVolume);
        let step = isStock ? 50 : isLarge ? 500 : 100;
        let major = isStock ? 100 : isLarge ? 1000 : 500;
        if (isStock) {
          if (ySpan > 600) { step = 100; major = 500; }
          else if (ySpan > 250) { step = 50; major = 100; }
          else if (ySpan > 80) { step = 20; major = 100; }
          else if (ySpan > 30) { step = 10; major = 50; }
          else { step = 5; major = 20; }
        } else if (!isLarge) {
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
        ctx.font = "bold 10.5px ui-monospace, monospace";
        ctx.textAlign = "left";
        ctx.textBaseline = "bottom";
        for (let lv = firstLv; lv <= yMax; lv += step) {
          const y = Math.round(priceToY(lv, yMin, yMax, plotH)) + 0.5;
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
          ctx.fillText(lv.toLocaleString("en-IN"), MARGIN.left + 8, y - 3);
        }
        ctx.restore();
      }

      // Support / Resistance Levels
      if (state.ov.sr) {
        ctx.save();
        ctx.setLineDash([5, 4]);
        ctx.font = "10.5px ui-monospace, monospace";
        for (const lv of state.srLevels) {
          const y = priceToY(lv.price, yMin, yMax, plotH);
          ctx.strokeStyle = lv.type === "R" ? "rgba(248, 113, 113, 0.55)" : "rgba(56, 189, 248, 0.55)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(MARGIN.left, y);
          ctx.lineTo(MARGIN.left + plotW, y);
          ctx.stroke();
          ctx.fillStyle = lv.type === "R" ? "#fca5a5" : "#7dd3fc";
          ctx.fillText(`${lv.type} ${lv.price.toFixed(2)}`, MARGIN.left + 6, y - 7);
        }
        ctx.restore();
      }

      // Volume histogram along bottom 18% (real volume for stocks/ETFs)
      if (state.ov.vol && visibleCount <= plotW * 2.5) {
        let maxVol = 0;
        for (let i = i0; i <= i1; i++) {
          const v = state.candles[i].volume || 0;
          if (v > maxVol) maxVol = v;
        }
        if (maxVol > 0) {
          const volH = plotH * 0.18;
          const barW = Math.max(1.2, Math.min(16, (plotW / (state.viewEnd - state.viewStart)) * 0.65));
          const baseY = MARGIN.top + plotH;
          for (let i = i0; i <= i1; i++) {
            const c = state.candles[i];
            if (!c.volume) continue;
            const h = (c.volume / maxVol) * volH;
            const x = idxToX(i, plotW);
            ctx.fillStyle = c.close >= c.open ? "rgba(34, 197, 94, 0.24)" : "rgba(239, 68, 68, 0.24)";
            ctx.fillRect(x - barW / 2, baseY - h, barW, h);
          }
        }
      }

      // Bollinger Bands (20, 2σ)
      if (state.ov.bb && state.bbUpper.length) {
        ctx.save();
        ctx.fillStyle = "rgba(96, 165, 250, 0.08)";
        ctx.beginPath();
        let started = false;
        let lastIdx = -1;
        for (let i = i0; i <= i1; i++) {
          if (state.bbUpper[i] == null) continue;
          const x = idxToX(i, plotW);
          const y = priceToY(state.bbUpper[i], yMin, yMax, plotH);
          if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
          lastIdx = i;
        }
        if (started) {
          for (let i = lastIdx; i >= i0; i--) {
            if (state.bbLower[i] == null) continue;
            ctx.lineTo(idxToX(i, plotW), priceToY(state.bbLower[i], yMin, yMax, plotH));
          }
          ctx.closePath();
          ctx.fill();
        }
        ctx.restore();
        drawLineSeries(state.bbUpper, "rgba(96, 165, 250, 0.75)", 1.1, plotW, plotH, yMin, yMax, i0, i1);
        drawLineSeries(state.bbMid, "rgba(148, 163, 184, 0.6)", 1.0, plotW, plotH, yMin, yMax, i0, i1, true);
        drawLineSeries(state.bbLower, "rgba(96, 165, 250, 0.75)", 1.1, plotW, plotH, yMin, yMax, i0, i1);
      }

      // Main series
      drawMainSeries(plotW, plotH, yMin, yMax, i0, i1);

      // Indicator lines
      if (state.ov.ema9) drawLineSeries(state.ema9, "#f59e0b", 1.5, plotW, plotH, yMin, yMax, i0, i1);
      if (state.ov.ema21) drawLineSeries(state.ema21, "#a855f7", 1.5, plotW, plotH, yMin, yMax, i0, i1);
      if (state.ov.sma50) drawLineSeries(state.sma50, "#10b981", 1.5, plotW, plotH, yMin, yMax, i0, i1);
      if (state.ov.vwap) drawLineSeries(state.vwap, "#ec4899", 1.5, plotW, plotH, yMin, yMax, i0, i1, true);

      // Supertrend (10, 3)
      if (state.ov.supertrend && state.stLine.length) {
        ctx.save();
        ctx.lineWidth = 1.8;
        for (let i = Math.max(1, i0); i <= i1; i++) {
          const v0 = state.stLine[i - 1], v1 = state.stLine[i];
          if (v0 == null || v1 == null) continue;
          ctx.strokeStyle = state.stDir[i] === 1 ? "#22c55e" : "#ef4444";
          ctx.beginPath();
          ctx.moveTo(idxToX(i - 1, plotW), priceToY(v0, yMin, yMax, plotH));
          ctx.lineTo(idxToX(i, plotW), priceToY(v1, yMin, yMax, plotH));
          ctx.stroke();
        }
        ctx.restore();
      }

      // CPR / Pivot Points (daily P, TC, BC, R1, S1, R2, S2)
      if (state.ov.cpr && state.cprLevels) {
        const cp = state.cprLevels;
        const lvls = [
          { label: "R2", price: cp.r2, color: "rgba(248,113,113,0.65)", dash: [4, 4] },
          { label: "R1", price: cp.r1, color: "rgba(248,113,113,0.85)", dash: [5, 3] },
          { label: "TC", price: cp.tc, color: "rgba(56,189,248,0.65)", dash: [2, 3] },
          { label: "P",  price: cp.p,  color: "#38bdf8", dash: [] },
          { label: "BC", price: cp.bc, color: "rgba(56,189,248,0.65)", dash: [2, 3] },
          { label: "S1", price: cp.s1, color: "rgba(74,222,128,0.85)", dash: [5, 3] },
          { label: "S2", price: cp.s2, color: "rgba(74,222,128,0.65)", dash: [4, 4] },
        ];
        ctx.save();
        ctx.fillStyle = "rgba(56,189,248,0.07)";
        const yTc = priceToY(cp.tc, yMin, yMax, plotH);
        const yBc = priceToY(cp.bc, yMin, yMax, plotH);
        ctx.fillRect(MARGIN.left, Math.min(yTc, yBc), plotW, Math.max(1, Math.abs(yBc - yTc)));
        ctx.font = "bold 9.5px ui-monospace, monospace";
        ctx.textAlign = "right";
        ctx.textBaseline = "bottom";
        for (const lv of lvls) {
          if (lv.price < yMin || lv.price > yMax) continue;
          const y = Math.round(priceToY(lv.price, yMin, yMax, plotH)) + 0.5;
          ctx.setLineDash(lv.dash);
          ctx.strokeStyle = lv.color;
          ctx.lineWidth = lv.label === "P" ? 1.4 : 1;
          ctx.beginPath();
          ctx.moveTo(MARGIN.left, y);
          ctx.lineTo(MARGIN.left + plotW, y);
          ctx.stroke();
          ctx.fillStyle = lv.color;
          ctx.fillText(`${lv.label} ${lv.price.toFixed(1)}`, MARGIN.left + plotW - 6, y - 2);
        }
        ctx.restore();
      }

      // Go-to Date vertical highlight band & pill badge
      if (state.highlightDate) {
        let hFirst = -1;
        let hLast = -1;
        for (let i = i0; i <= i1; i++) {
          if (state.candles[i].date === state.highlightDate) {
            if (hFirst < 0) hFirst = i;
            hLast = i;
          }
        }
        if (hFirst >= 0) {
          const halfBar = Math.max(4, (plotW / Math.max(1, state.viewEnd - state.viewStart)) * 0.55);
          const xL = Math.max(MARGIN.left, idxToX(hFirst, plotW) - halfBar);
          const xR = Math.min(MARGIN.left + plotW, idxToX(hLast, plotW) + halfBar);
          const bandW = Math.max(6, xR - xL);
          const isLight = document.documentElement.dataset.theme === "light";
          ctx.save();
          ctx.fillStyle = isLight ? "rgba(41, 98, 255, 0.12)" : "rgba(56, 189, 248, 0.14)";
          ctx.fillRect(xL, MARGIN.top, bandW, plotH);
          ctx.strokeStyle = isLight ? "rgba(41, 98, 255, 0.65)" : "rgba(56, 189, 248, 0.72)";
          ctx.lineWidth = 1.4;
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          ctx.moveTo(xL, MARGIN.top); ctx.lineTo(xL, MARGIN.top + plotH);
          ctx.moveTo(xL + bandW, MARGIN.top); ctx.lineTo(xL + bandW, MARGIN.top + plotH);
          ctx.stroke();
          ctx.setLineDash([]);
          const tag = `Go to: ${state.highlightDate}`;
          ctx.font = "bold 10.5px ui-monospace, SFMono-Regular, Menlo, monospace";
          const tw = ctx.measureText(tag).width + 14;
          const th = 19;
          const tx = Math.max(MARGIN.left + 4, Math.min(MARGIN.left + plotW - tw - 4, xL + bandW / 2 - tw / 2));
          const ty = MARGIN.top + 8;
          ctx.fillStyle = isLight ? "#2962ff" : "#0284c7";
          ctx.beginPath();
          ctx.roundRect(tx, ty, tw, th, 4);
          ctx.fill();
          ctx.fillStyle = "#ffffff";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(tag, tx + tw / 2, ty + th / 2 + 0.5);
          ctx.restore();
        }
      }

      // What-If Simulator Entry / Exit vertical markers (only active when embedded in whatif.html)
      if (state.whatIfMarkers && (state.whatIfMarkers.entry || state.whatIfMarkers.exit)) {
        const wiLight = document.documentElement.dataset.theme === "light";
        const findBarIdx = (mk) => {
          if (!mk || !mk.date || !mk.time) return -1;
          let exact = -1;
          for (let i = 0; i < state.candles.length; i++) {
            const c = state.candles[i];
            if (c.date === mk.date && c.time >= mk.time) { exact = i; break; }
          }
          return exact;
        };
        const eIdx = findBarIdx(state.whatIfMarkers.entry);
        const xIdx = findBarIdx(state.whatIfMarkers.exit);
        ctx.save();
        if (eIdx >= 0 && xIdx >= 0) {
          const wiA = Math.min(eIdx, xIdx), wiB = Math.max(eIdx, xIdx);
          const x1 = idxToX(wiA, plotW), x2 = idxToX(wiB, plotW);
          ctx.fillStyle = wiLight ? "rgba(59,130,246,0.08)" : "rgba(56,189,248,0.07)";
          ctx.fillRect(x1, MARGIN.top, Math.max(2, x2 - x1), plotH);
        }
        const drawWiLine = (idx, label, color, topOff) => {
          if (idx < 0 || idx < i0 - 1 || idx > i1 + 1) return;
          const xx = Math.round(idxToX(idx, plotW)) + 0.5;
          ctx.strokeStyle = color;
          ctx.lineWidth = 2;
          ctx.setLineDash([5, 3]);
          ctx.beginPath(); ctx.moveTo(xx, MARGIN.top); ctx.lineTo(xx, MARGIN.top + plotH); ctx.stroke();
          ctx.setLineDash([]);
          const tag = `${label} ${state.candles[idx].time}`;
          ctx.font = "bold 10.5px ui-monospace, SFMono-Regular, Menlo, monospace";
          const tw = ctx.measureText(tag).width + 12;
          const th = 18;
          const tx = Math.max(MARGIN.left + 4, Math.min(MARGIN.left + plotW - tw - 4, xx - tw / 2));
          const ty = MARGIN.top + topOff;
          ctx.fillStyle = color;
          ctx.beginPath(); ctx.roundRect(tx, ty, tw, th, 4); ctx.fill();
          ctx.fillStyle = "#0f172a";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(tag, tx + tw / 2, ty + th / 2 + 0.5);
        };
        drawWiLine(eIdx, "ENTRY", "#f59e0b", 8);
        drawWiLine(xIdx, "EXIT", "#38bdf8", 30);
        ctx.restore();
      }

      // Opening Range Breakout (15m: 09:15 - 09:30)
      if (state.ov.orb && state.orbRange) {
        const orb = state.orbRange;
        let firstIdx = -1;
        for (let i = i0; i <= i1; i++) {
          if (state.candles[i].date === orb.date) { firstIdx = i; break; }
        }
        if (firstIdx >= 0) {
          const ox = idxToX(firstIdx, plotW);
          const yH = priceToY(orb.high, yMin, yMax, plotH);
          const yL = priceToY(orb.low, yMin, yMax, plotH);
          ctx.save();
          ctx.fillStyle = "rgba(250, 204, 21, 0.08)";
          ctx.fillRect(ox, yH, MARGIN.left + plotW - ox, Math.max(1, yL - yH));
          ctx.setLineDash([4, 3]);
          ctx.strokeStyle = "#facc15";
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(ox, yH); ctx.lineTo(MARGIN.left + plotW, yH);
          ctx.moveTo(ox, yL); ctx.lineTo(MARGIN.left + plotW, yL);
          ctx.stroke();
          ctx.font = "bold 9.5px ui-monospace, monospace";
          ctx.fillStyle = "#fde047";
          ctx.textAlign = "left";
          ctx.textBaseline = "bottom";
          ctx.fillText(`ORB H ${orb.high.toFixed(1)}`, ox + 4, yH - 2);
          ctx.textBaseline = "top";
          ctx.fillText(`ORB L ${orb.low.toFixed(1)}`, ox + 4, yL + 2);
          ctx.restore();
        }
      }

      // OI Analysis, Strategy Level & Yesterday (PDH/PDL/PDC) Key Levels
      // Drawn with clear visual hierarchy + non-overlapping pill stacking
      if (Array.isArray(state.oiPlotLevels) && state.oiPlotLevels.length) {
        const isNarrow = plotW < 520;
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
        const visible = state.oiPlotLevels
          .filter((lv) => lv.price != null && lv.price >= yMin && lv.price <= yMax)
          .map((lv) => ({ lv, ly: Math.round(priceToY(lv.price, yMin, yMax, plotH)) + 0.5 }));
        // Draw softer PDH/PDL/PDC lines first (underneath), bold OI/Strat/SL lines on top
        const ordered = [
          ...visible.filter((x) => x.lv.group === "pd"),
          ...visible.filter((x) => x.lv.group !== "pd"),
        ];
        // De-overlap helper so no two pills ever collide
        const stackPills = (items, minGap, minY, maxY) => {
          const sorted = items.map((x) => ({ ...x, py: x.ly })).sort((a, b) => a.py - b.py);
          for (let i = 1; i < sorted.length; i++) {
            if (sorted[i].py - sorted[i - 1].py < minGap) {
              sorted[i].py = sorted[i - 1].py + minGap;
            }
          }
          for (let i = sorted.length - 1; i >= 0; i--) {
            if (sorted[i].py > maxY) sorted[i].py = maxY;
            if (i < sorted.length - 1 && sorted[i + 1].py - sorted[i].py < minGap) {
              sorted[i].py = sorted[i + 1].py - minGap;
            }
          }
          for (const it of sorted) if (it.py < minY) it.py = minY;
          return sorted;
        };
        ctx.save();
        ctx.textBaseline = "middle";
        // Pass 1: Horizontal lines (PDH/PDL/PDC start from yesterday's exact H/L/C bar to current/selected date!)
        const findTsIdx = (ts) => {
          if (!ts || !Array.isArray(state.candles)) return -1;
          for (let i = state.candles.length - 1; i >= 0; i--) {
            if (state.candles[i].ts === ts) return i;
          }
          return -1;
        };
        const findDateEndIdx = (d) => {
          if (!d || !Array.isArray(state.candles)) return -1;
          for (let i = state.candles.length - 1; i >= 0; i--) {
            if (state.candles[i].date <= d) return i;
          }
          return -1;
        };
        for (const item of ordered) {
          const { lv, ly } = item;
          let x1 = MARGIN.left;
          let x2 = MARGIN.left + plotW;
          let showOriginDot = false;
          if (lv.group === "pd") {
            const sIdx = findTsIdx(lv.startTs);
            if (sIdx >= 0) {
              const rawX = idxToX(sIdx, plotW);
              if (rawX > MARGIN.left + plotW) { item.skipLine = true; continue; }
              if (rawX >= MARGIN.left) { x1 = rawX; showOriginDot = true; }
            }
            if (lv.endDate) {
              const eIdx = findDateEndIdx(lv.endDate);
              if (eIdx >= 0) {
                const rawE = idxToX(eIdx, plotW);
                x2 = Math.min(MARGIN.left + plotW, Math.max(x1, rawE));
              }
            }
          }
          item.x1 = x1;
          item.x2 = x2;
          ctx.setLineDash(lv.dash || [6, 4]);
          ctx.strokeStyle = lv.color;
          ctx.lineWidth = lv.width || 1.7;
          ctx.beginPath();
          ctx.moveTo(x1, ly);
          ctx.lineTo(x2, ly);
          ctx.stroke();
          ctx.setLineDash([]);
          if (showOriginDot) {
            ctx.fillStyle = lv.bg || lv.color;
            ctx.beginPath();
            ctx.arc(x1, ly, 2.5, 0, Math.PI * 2);
            ctx.fill();
          }
        }
        // Pass 2: Smart stacked pills
        const stacked = stackPills(ordered.filter((x) => !x.skipLine), isNarrow ? 16 : 19, MARGIN.top + 9, MARGIN.top + plotH - 9);
        for (const { lv, ly, py, x1 } of stacked) {
          const pillAlpha = lv.alpha != null ? lv.alpha : 0.92;
          if (isNarrow) {
            // 1. Price pill cleanly on the RIGHT price axis gutter (0% candle overlap!)
            const pTxt = Number(lv.price).toFixed(0);
            ctx.font = "bold 9.5px ui-monospace, SFMono-Regular, Menlo, monospace";
            const axX = MARGIN.left + plotW + 2;
            const axW = Math.max(44, MARGIN.right - 4);
            ctx.fillStyle = lv.bg || lv.color;
            ctx.globalAlpha = pillAlpha;
            ctx.beginPath();
            ctx.roundRect(axX, py - 7.5, axW, 15, 3);
            ctx.fill();
            ctx.globalAlpha = 1;
            ctx.fillStyle = "#fff";
            ctx.textAlign = "center";
            ctx.fillText(pTxt, axX + axW / 2, py + 0.5);

            // 2. Tiny label pill pinned on the far LEFT edge (or at PD origin bar if visible!)
            const lbl = shortTag(lv.label);
            ctx.font = "bold 8.5px system-ui, -apple-system, sans-serif";
            const lw = ctx.measureText(lbl).width + 6;
            const lpy = Math.max(MARGIN.top + 7, py - 0.5);
            const lx = (lv.group === "pd" && x1 != null && x1 > MARGIN.left + 2 && x1 + lw + 6 < MARGIN.left + plotW)
              ? x1 + 4
              : MARGIN.left + 2;
            ctx.globalAlpha = lv.group === "pd" ? 0.82 : 0.88;
            ctx.fillStyle = lv.bg || lv.color;
            ctx.beginPath();
            ctx.roundRect(lx, lpy - 6.5, lw, 13, 3);
            ctx.fill();
            ctx.globalAlpha = 1;
            ctx.fillStyle = "#fff";
            ctx.textAlign = "left";
            ctx.fillText(lbl, lx + 3, lpy + 0.5);
          } else {
            ctx.font = lv.group === "pd"
              ? "600 9.5px ui-monospace, SFMono-Regular, Menlo, monospace"
              : "bold 10px ui-monospace, SFMono-Regular, Menlo, monospace";
            const tag = `${lv.label} ${Number(lv.price).toLocaleString("en-IN", { maximumFractionDigits: 1 })}`;
            const tw = ctx.measureText(tag).width + (lv.group === "pd" ? 10 : 12);
            const tx = MARGIN.left + plotW - tw - 6;
            if (Math.abs(py - ly) > 2) {
              ctx.strokeStyle = lv.color;
              ctx.lineWidth = 1;
              ctx.beginPath();
              ctx.moveTo(MARGIN.left + plotW - 6, ly);
              ctx.lineTo(MARGIN.left + plotW, py);
              ctx.stroke();
            }
            ctx.globalAlpha = pillAlpha;
            ctx.fillStyle = lv.bg || lv.color;
            ctx.beginPath();
            ctx.roundRect(tx, py - 8.5, tw, 17, 4);
            ctx.fill();
            ctx.globalAlpha = 1;
            ctx.fillStyle = "#fff";
            ctx.textAlign = "center";
            ctx.fillText(tag, tx + tw / 2, py + 0.5);
          }
        }
        ctx.restore();
      }

      // Prev Close subtle dashed line (skip when Plot OI already drew PDC)
      const hasPlotPdc = Array.isArray(state.oiPlotLevels) && state.oiPlotLevels.some((lv) => lv.group === "pd" && lv.label === "PDC");
      if (!hasPlotPdc && state.prevClose != null && state.prevClose >= yMin && state.prevClose <= yMax) {
        const pcy = Math.round(priceToY(state.prevClose, yMin, yMax, plotH)) + 0.5;
        ctx.save();
        ctx.setLineDash([3, 5]);
        ctx.strokeStyle = "rgba(148, 163, 184, 0.35)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(MARGIN.left, pcy);
        ctx.lineTo(MARGIN.left + plotW, pcy);
        ctx.stroke();
        ctx.restore();
      }

      // Synced 09:25 reference horizontal line
      let refPrice = null;
      if (state.refLine) {
        const targetDate = state.candles[state.candles.length - 1].date;
        let match = null;
        for (let i = state.candles.length - 1; i >= 0; i--) {
          if (state.candles[i].date === targetDate && state.candles[i].time === state.refLine.time) {
            match = state.candles[i];
            break;
          }
        }
        if (!match) {
          for (let i = state.candles.length - 1; i >= 0; i--) {
            if (state.candles[i].time === state.refLine.time) {
              match = state.candles[i];
              break;
            }
          }
        }
        if (match) {
          refPrice = match[state.refLine.field];
          const ry = Math.round(priceToY(refPrice, yMin, yMax, plotH)) + 0.5;
          ctx.save();
          ctx.strokeStyle = "#38bdf8";
          ctx.lineWidth = 1.7;
          ctx.beginPath();
          ctx.moveTo(MARGIN.left, ry);
          ctx.lineTo(MARGIN.left + plotW, ry);
          ctx.stroke();
          ctx.restore();
        }
      }
      state._lastRefPrice = refPrice;

      // Visible High / Low wick-tip markers (TradingView feel)
      if (visibleCount >= 12 && visibleCount <= 1200) {
        let hiIdx = i0, loIdx = i0;
        for (let i = i0; i <= i1; i++) {
          if (state.candles[i].high > state.candles[hiIdx].high) hiIdx = i;
          if (state.candles[i].low < state.candles[loIdx].low) loIdx = i;
        }
        ctx.save();
        ctx.font = "bold 10px ui-monospace, monospace";
        ctx.textAlign = "center";
        const hx = Math.max(MARGIN.left + 32, Math.min(MARGIN.left + plotW - 32, idxToX(hiIdx, plotW)));
        const hy = priceToY(state.candles[hiIdx].high, yMin, yMax, plotH);
        ctx.fillStyle = "rgba(74, 222, 128, 0.9)";
        ctx.textBaseline = "bottom";
        ctx.fillText(`H ${state.candles[hiIdx].high.toFixed(2)}`, hx, Math.max(MARGIN.top + 14, hy - 4));

        const lx = Math.max(MARGIN.left + 32, Math.min(MARGIN.left + plotW - 32, idxToX(loIdx, plotW)));
        const ly = priceToY(state.candles[loIdx].low, yMin, yMax, plotH);
        ctx.fillStyle = "rgba(248, 113, 113, 0.9)";
        ctx.textBaseline = "top";
        ctx.fillText(`L ${state.candles[loIdx].low.toFixed(2)}`, lx, Math.min(MARGIN.top + plotH - 14, ly + 4));
        ctx.restore();
      }

      // Auto-detected Daily Chart Patterns
      drawChartPatterns(plotW, plotH, yMin, yMax, i0, i1);

      // Saved & active drawings
      drawUserDrawings(plotW, plotH, yMin, yMax);

      // Bar Replay vertical cutoff picker (TradingView-style)
      if (state.replayPicking && state.hoverIdx >= 0 && state.hoverIdx < state.candles.length) {
        const px = Math.round(idxToX(state.hoverIdx, plotW)) + 0.5;
        if (px >= MARGIN.left && px <= MARGIN.left + plotW) {
          ctx.save();
          // Shade future candles that will be hidden
          ctx.fillStyle = isLight ? "rgba(37, 99, 235, 0.08)" : "rgba(59, 130, 246, 0.12)";
          ctx.fillRect(px, MARGIN.top, MARGIN.left + plotW - px, plotH);
          // Bold vertical blue cutoff line
          ctx.strokeStyle = "#3b82f6";
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(px, MARGIN.top);
          ctx.lineTo(px, MARGIN.top + plotH);
          ctx.stroke();
          // Top floating label
          const bar = state.candles[state.hoverIdx];
          const lbl = `✂ Replay from ${bar ? bar.ts : ""}`;
          ctx.font = "bold 10.5px ui-monospace, monospace";
          const tw = ctx.measureText(lbl).width + 12;
          const bx = Math.max(MARGIN.left + 4, Math.min(MARGIN.left + plotW - tw - 4, px - tw / 2));
          ctx.fillStyle = "#2563eb";
          ctx.beginPath();
          ctx.roundRect(bx, MARGIN.top + 6, tw, 20, 4);
          ctx.fill();
          ctx.fillStyle = "#fff";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(lbl, bx + tw / 2, MARGIN.top + 16);
          ctx.restore();
        }
      }
    }

    // Crosshair lines inside plot
    if (state.hoverX >= MARGIN.left && state.hoverX <= MARGIN.left + plotW && state.hoverY >= MARGIN.top && state.hoverY <= MARGIN.top + plotH) {
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = isLight ? "rgba(149, 152, 161, 0.85)" : "rgba(148, 163, 184, 0.45)";
      ctx.lineWidth = 1;
      const hx = Math.round(state.hoverX) + 0.5;
      const hy = Math.round(state.hoverY) + 0.5;
      ctx.beginPath();
      ctx.moveTo(hx, MARGIN.top);
      ctx.lineTo(hx, MARGIN.top + plotH);
      ctx.moveTo(MARGIN.left, hy);
      ctx.lineTo(MARGIN.left + plotW, hy);
      ctx.stroke();
      ctx.restore();
    }

    ctx.restore(); // end clip

    // Current price dashed line + right axis pill (single-symbol mode)
    if (!state.compareMode && state.candles.length) {
      const lastC = state.candles[state.candles.length - 1];
      const ly = priceToY(lastC.close, yMin, yMax, plotH);
      if (ly >= MARGIN.top && ly <= MARGIN.top + plotH) {
        ctx.save();
        ctx.setLineDash([2, 3]);
        ctx.strokeStyle = "rgba(148, 163, 184, 0.45)";
        ctx.beginPath();
        ctx.moveTo(MARGIN.left, ly);
        ctx.lineTo(MARGIN.left + plotW, ly);
        ctx.stroke();
        ctx.restore();

        drawAxisPill(
          MARGIN.left + plotW + 2,
          ly,
          lastC.close.toFixed(2),
          isLight ? (lastC.close >= lastC.open ? "#089981" : "#f23645") : "#1e293b",
          "#f8fafc"
        );
      }
      if (state.refLine && state._lastRefPrice != null) {
        const ry = priceToY(state._lastRefPrice, yMin, yMax, plotH);
        if (ry >= MARGIN.top && ry <= MARGIN.top + plotH) {
          const refTag = state.refLine.time === "09:25" ? "Strat" : state.refLine.time;
          drawAxisPill(MARGIN.left + plotW + 2, ry, `${refTag} ${state._lastRefPrice.toFixed(0)}`, "#0ea5e9", "#04131c");
        }
      }
    }

    // X-axis date/time ticks
    const axisBottomY = macdH ? macdTop + macdH : (rsiH ? rsiTop + rsiH : MARGIN.top + plotH);
    drawXAxisTicks(plotW, plotH, axisBottomY, i0, i1, dayMarkers, intraday);

    // RSI sub-pane
    if (rsiH > 0) {
      drawRsiPane(plotW, rsiTop, rsiH, i0, i1);
    }

    // MACD sub-pane
    if (macdH > 0) {
      drawMacdPane(plotW, macdTop, macdH, i0, i1);
    }

    // Right border separator line
    ctx.strokeStyle = isLight ? "#e0e3eb" : "#192335";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(MARGIN.left + plotW + 0.5, 0);
    ctx.lineTo(MARGIN.left + plotW + 0.5, h);
    ctx.stroke();

    // Crosshair Y-axis price pill & X-axis time pill
    if (state.hoverIdx >= 0 && state.hoverIdx < state.candles.length && state.hoverY >= MARGIN.top && state.hoverY <= MARGIN.top + plotH) {
      const p = yToPrice(state.hoverY, yMin, yMax, plotH);
      const pText = state.compareMode ? `${p >= 0 ? "+" : ""}${p.toFixed(2)}%` : p.toFixed(2);
      drawAxisPill(MARGIN.left + plotW + 2, state.hoverY, pText, isLight ? "#475569" : "#2563eb", "#ffffff");

      const c = state.candles[state.hoverIdx];
      const tLabel = intraday ? `${formatShortDate(c.date)} • ${c.time}` : c.date;
      const tx = Math.max(MARGIN.left + 64, Math.min(MARGIN.left + plotW - 64, idxToX(state.hoverIdx, plotW)));
      const ty = axisBottomY + 13;
      drawTimePill(tx, ty, tLabel, isLight);
    }

    updateOhlcLegend();
  }

  function drawMainSeries(plotW, plotH, yMin, yMax, i0, i1) {
    const span = state.viewEnd - state.viewStart;
    const barW = Math.max(1.5, Math.min(18, (plotW / span) * 0.68));
    const type = state.chartType;

    if (type === "line" || type === "area") {
      ctx.beginPath();
      let started = false;
      let firstX = 0;
      let lastX = 0;
      for (let i = i0; i <= i1; i++) {
        const x = idxToX(i, plotW);
        const y = priceToY(state.candles[i].close, yMin, yMax, plotH);
        if (!started) {
          ctx.moveTo(x, y);
          firstX = x;
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
        lastX = x;
      }
      ctx.strokeStyle = SYMBOL_INFO[state.symbol].color;
      ctx.lineWidth = 2;
      ctx.stroke();

      if (type === "area" && started) {
        ctx.lineTo(lastX, MARGIN.top + plotH);
        ctx.lineTo(firstX, MARGIN.top + plotH);
        ctx.closePath();
        const grad = ctx.createLinearGradient(0, MARGIN.top, 0, MARGIN.top + plotH);
        grad.addColorStop(0, "rgba(56, 189, 248, 0.28)");
        grad.addColorStop(1, "rgba(56, 189, 248, 0.01)");
        ctx.fillStyle = grad;
        ctx.fill();
      }
      return;
    }

    // High-density fast path when zoomed out over thousands of candles (1 bucket per pixel)
    const visibleCount = i1 - i0 + 1;
    if (visibleCount > plotW * 1.5 && (type === "candles" || type === "hollow")) {
      const buckets = Math.max(1, Math.floor(plotW));
      const perPx = visibleCount / buckets;
      for (let b = 0; b < buckets; b++) {
        const s = i0 + Math.floor(b * perPx);
        const e = Math.min(i1, i0 + Math.floor((b + 1) * perPx));
        if (s > i1) break;
        const open = state.candles[s].open;
        const close = state.candles[e].close;
        let hi = -Infinity;
        let lo = Infinity;
        for (let i = s; i <= e; i++) {
          const c = state.candles[i];
          if (c.high > hi) hi = c.high;
          if (c.low < lo) lo = c.low;
        }
        const x = MARGIN.left + b + 0.5;
        ctx.strokeStyle = close >= open ? "#22c55e" : "#ef4444";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, priceToY(hi, yMin, yMax, plotH));
        ctx.lineTo(x, priceToY(lo, yMin, yMax, plotH));
        ctx.stroke();
      }
      return;
    }

    // Candles / Hollow Candles / Heikin-Ashi / OHLC Bars
    const isLightPlot = document.documentElement.dataset.theme === "light";
    const bullCol = isLightPlot ? "#089981" : "#22c55e";
    const bearCol = isLightPlot ? "#f23645" : "#ef4444";
    const src = type === "heikin" && state.haCandles.length === state.candles.length ? state.haCandles : state.candles;
    for (let i = i0; i <= i1; i++) {
      const c = src[i];
      const x = idxToX(i, plotW);
      const yO = priceToY(c.open, yMin, yMax, plotH);
      const yC = priceToY(c.close, yMin, yMax, plotH);
      const yH = priceToY(c.high, yMin, yMax, plotH);
      const yL = priceToY(c.low, yMin, yMax, plotH);
      const up = c.close >= c.open;
      const color = up ? bullCol : bearCol;

      if (type === "bars") {
        const tick = Math.max(2, barW * 0.55);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(x, yH);
        ctx.lineTo(x, yL);
        ctx.moveTo(x - tick, yO);
        ctx.lineTo(x, yO);
        ctx.moveTo(x, yC);
        ctx.lineTo(x + tick, yC);
        ctx.stroke();
        continue;
      }

      // Wick
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, yH);
      ctx.lineTo(Math.round(x) + 0.5, yL);
      ctx.stroke();

      // Body
      const top = Math.min(yO, yC);
      const bh = Math.max(1.2, Math.abs(yC - yO));
      if (type === "hollow" && up) {
        ctx.fillStyle = "#0b1019";
        ctx.fillRect(x - barW / 2, top, barW, bh);
        ctx.strokeStyle = color;
        ctx.strokeRect(x - barW / 2, top, barW, bh);
      } else {
        ctx.fillStyle = color;
        ctx.fillRect(x - barW / 2, top, barW, bh);
      }
    }
  }

  function drawLineSeries(arr, color, width, plotW, plotH, yMin, yMax, i0, i1, dashed = false) {
    ctx.save();
    if (dashed) ctx.setLineDash([4, 3]);
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    let started = false;
    for (let i = i0; i <= i1; i++) {
      const v = arr[i];
      if (v == null) {
        started = false;
        continue;
      }
      const x = idxToX(i, plotW);
      const y = priceToY(v, yMin, yMax, plotH);
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
    ctx.restore();
  }

  function drawCompareLines(plotW, plotH, yMin, yMax, i0, i1) {
    // Zero baseline
    const y0 = priceToY(0, yMin, yMax, plotH);
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = "#334155";
    ctx.beginPath();
    ctx.moveTo(MARGIN.left, y0);
    ctx.lineTo(MARGIN.left + plotW, y0);
    ctx.stroke();
    ctx.restore();

    const step = Math.max(1, Math.floor((i1 - i0 + 1) / Math.max(400, plotW)));
    for (const s of state.compareData.series) {
      let base = null;
      for (let i = i0; i <= i1; i++) {
        if (s.points[i] != null) { base = s.points[i]; break; }
      }
      if (base == null) continue;
      const r0 = 1 + base / 100;
      if (r0 <= 0) continue;

      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.symbol === state.symbol ? 2.4 : 1.8;
      ctx.beginPath();
      let started = false;
      for (let i = i0; i <= i1; i += step) {
        const raw = s.points[i];
        if (raw == null) continue;
        const v = ((1 + raw / 100) / r0 - 1) * 100;
        const x = idxToX(i, plotW);
        const y = priceToY(v, yMin, yMax, plotH);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      // Ensure final visible point connects cleanly
      const lastRaw = s.points[i1];
      if (lastRaw != null && started) {
        const v = ((1 + lastRaw / 100) / r0 - 1) * 100;
        ctx.lineTo(idxToX(i1, plotW), priceToY(v, yMin, yMax, plotH));
      }
      ctx.stroke();
    }
  }

  function drawRsiPane(plotW, rsiTop, rsiH, i0, i1) {
    // Divider & background
    ctx.fillStyle = "#090d15";
    ctx.fillRect(MARGIN.left, rsiTop, plotW, rsiH);
    ctx.strokeStyle = "#192335";
    ctx.strokeRect(MARGIN.left, rsiTop, plotW, rsiH);

    // 30 / 50 / 70 guides
    const mapR = (v) => rsiTop + (1 - v / 100) * rsiH;
    ctx.font = "10px ui-monospace, monospace";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (const lv of [30, 50, 70]) {
      const y = mapR(lv);
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = lv === 50 ? "#1f2a3d" : "rgba(148, 163, 184, 0.25)";
      ctx.beginPath();
      ctx.moveTo(MARGIN.left, y);
      ctx.lineTo(MARGIN.left + plotW, y);
      ctx.stroke();
      ctx.restore();
      ctx.fillStyle = "#64748b";
      ctx.fillText(String(lv), MARGIN.left + plotW + 8, y);
    }

    // RSI line
    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    let started = false;
    for (let i = i0; i <= i1; i++) {
      const v = state.rsi14[i];
      if (v == null) continue;
      const x = idxToX(i, plotW);
      const y = mapR(v);
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();

    // Label
    const lastRsi = state.hoverIdx >= 0 ? state.rsi14[state.hoverIdx] : state.rsi14[state.rsi14.length - 1];
    ctx.fillStyle = "#93c5fd";
    ctx.fillText(`RSI(14): ${lastRsi != null ? lastRsi.toFixed(1) : "—"}`, MARGIN.left + 8, rsiTop + 10);
  }

  function drawMacdPane(plotW, top, h, i0, i1) {
    ctx.fillStyle = "#090d15";
    ctx.fillRect(MARGIN.left, top, plotW, h);
    ctx.strokeStyle = "#192335";
    ctx.strokeRect(MARGIN.left, top, plotW, h);

    let maxAbs = 0;
    for (let i = i0; i <= i1; i++) {
      for (const v of [state.macdLine[i], state.macdSig[i], state.macdHist[i]]) {
        if (v != null && Math.abs(v) > maxAbs) maxAbs = Math.abs(v);
      }
    }
    if (!maxAbs) maxAbs = 1;
    const mapM = (v) => top + h / 2 - (v / (maxAbs * 1.15)) * (h / 2);

    // Zero line
    const y0 = Math.round(top + h / 2) + 0.5;
    ctx.strokeStyle = "#1f2a3d";
    ctx.beginPath();
    ctx.moveTo(MARGIN.left, y0);
    ctx.lineTo(MARGIN.left + plotW, y0);
    ctx.stroke();

    // Histogram
    const bw = Math.max(1.2, Math.min(10, (plotW / (state.viewEnd - state.viewStart)) * 0.6));
    for (let i = i0; i <= i1; i++) {
      const hv = state.macdHist[i];
      if (hv == null) continue;
      const x = idxToX(i, plotW);
      const y = mapM(hv);
      ctx.fillStyle = hv >= 0 ? "rgba(34, 197, 94, 0.55)" : "rgba(239, 68, 68, 0.55)";
      ctx.fillRect(x - bw / 2, Math.min(y, y0), bw, Math.max(1, Math.abs(y - y0)));
    }

    const drawM = (arr, col) => {
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      let st = false;
      for (let i = i0; i <= i1; i++) {
        const v = arr[i];
        if (v == null) { st = false; continue; }
        const x = idxToX(i, plotW), y = mapM(v);
        if (!st) { ctx.moveTo(x, y); st = true; } else ctx.lineTo(x, y);
      }
      ctx.stroke();
    };
    drawM(state.macdLine, "#38bdf8");
    drawM(state.macdSig, "#f59e0b");

    const idx = state.hoverIdx >= 0 ? state.hoverIdx : state.candles.length - 1;
    const ml = state.macdLine[idx], ms = state.macdSig[idx];
    ctx.font = "10px ui-monospace, monospace";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "#93c5fd";
    ctx.fillText(`MACD(12,26,9): ${ml != null ? ml.toFixed(2) : "—"} / Sig: ${ms != null ? ms.toFixed(2) : "—"}`, MARGIN.left + 8, top + 10);
  }

  function drawXAxisTicks(plotW, plotH, axisY, i0, i1, dayMarkers, intraday) {
    ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.fillStyle = "#7c8ca6";

    if (intraday && dayMarkers.length) {
      for (const m of dayMarkers) {
        if (m.x > MARGIN.left + 30 && m.x < MARGIN.left + plotW - 30) {
          ctx.fillText(formatShortDate(m.date), m.x, axisY + 6);
        }
      }
      return;
    }

    const count = Math.max(1, i1 - i0);
    const step = Math.max(1, Math.floor(count / 7));
    for (let i = i0; i <= i1; i += step) {
      const x = idxToX(i, plotW);
      if (x < MARGIN.left + 36 || x > MARGIN.left + plotW - 36) continue;
      const c = state.candles[i];
      const lbl = intraday ? c.time : c.date;
      ctx.fillText(lbl, x, axisY + 6);
    }
  }

  function drawAxisPill(x, y, text, bg, fg) {
    const pw = MARGIN.right - 6;
    const ph = 18;
    ctx.fillStyle = bg;
    ctx.beginPath();
    ctx.roundRect(x, y - ph / 2, pw, ph, 4);
    ctx.fill();
    ctx.fillStyle = fg;
    ctx.font = "bold 11px ui-monospace, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, x + pw / 2, y);
  }

  function drawTimePill(x, y, text, isLight = false) {
    ctx.font = "bold 11px ui-monospace, monospace";
    const tw = ctx.measureText(text).width + 14;
    const ph = 18;
    ctx.fillStyle = isLight ? "#475569" : "#1e293b";
    ctx.strokeStyle = isLight ? "#475569" : "#334155";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(x - tw / 2, y - ph / 2, tw, ph, 4);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#f8fafc";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, x, y);
  }

  function drawUserDrawings(plotW, plotH, yMin, yMax) {
    const saved = getDrawings();
    const list = state.activeDrawing ? [...saved, state.activeDrawing] : saved;
    for (let di = 0; di < list.length; di++) {
      const d = list[di];
      const isSel = di === state.selectedDrawIdx && !state.activeDrawing;
      ctx.save();
      if (d.type === "hline") {
        const y = priceToY(d.price, yMin, yMax, plotH);
        ctx.strokeStyle = d.color || "#38bdf8";
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(MARGIN.left, y);
        ctx.lineTo(MARGIN.left + plotW, y);
        ctx.stroke();
        if (isSel) {
          ctx.fillStyle = "#fff";
          ctx.strokeStyle = d.color || "#38bdf8";
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(MARGIN.left + plotW / 2, y, 5, 0, Math.PI * 2);
          ctx.fill(); ctx.stroke();
        }
      } else if (d.type === "trend") {
        const x1 = idxToX(d.i1, plotW);
        const y1 = priceToY(d.p1, yMin, yMax, plotH);
        const x2 = idxToX(d.i2, plotW);
        const y2 = priceToY(d.p2, yMin, yMax, plotH);
        ctx.strokeStyle = d.color || "#facc15";
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        ctx.fillStyle = isSel ? "#fff" : (d.color || "#facc15");
        ctx.strokeStyle = d.color || "#facc15";
        ctx.lineWidth = isSel ? 2 : 1;
        const r = isSel ? 5 : 3;
        ctx.beginPath();
        ctx.arc(x1, y1, r, 0, Math.PI * 2);
        ctx.fill(); if (isSel) ctx.stroke();
        ctx.beginPath();
        ctx.arc(x2, y2, r, 0, Math.PI * 2);
        ctx.fill(); if (isSel) ctx.stroke();
      } else if (d.type === "rect" || d.type === "range") {
        const x1 = idxToX(d.i1, plotW);
        const y1 = priceToY(d.p1, yMin, yMax, plotH);
        const x2 = idxToX(d.i2, plotW);
        const y2 = priceToY(d.p2, yMin, yMax, plotH);
        const rx = Math.min(x1, x2);
        const ry = Math.min(y1, y2);
        const rw = Math.abs(x2 - x1);
        const rh = Math.abs(y2 - y1);
        const isUp = d.p2 >= d.p1;
        ctx.fillStyle = d.type === "range"
          ? isUp ? "rgba(34, 197, 94, 0.14)" : "rgba(239, 68, 68, 0.14)"
          : "rgba(56, 189, 248, 0.12)";
        ctx.strokeStyle = d.type === "range"
          ? isUp ? "#4ade80" : "#f87171"
          : "#38bdf8";
        ctx.lineWidth = 1.2;
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeRect(rx, ry, rw, rh);

        if (d.type === "range") {
          const diff = d.p2 - d.p1;
          const pct = d.p1 ? (diff / d.p1) * 100 : 0;
          const idxA = Math.max(0, Math.min(state.candles.length - 1, Math.round(Math.min(d.i1, d.i2))));
          const idxB = Math.max(0, Math.min(state.candles.length - 1, Math.round(Math.max(d.i1, d.i2))));
          const bars = Math.abs(idxB - idxA);
          const cA = state.candles[idxA];
          const cB = state.candles[idxB];
          const intraday = ["1m", "5m", "15m", "30m", "1h"].includes(state.tf);
          const fmtStamp = (c) => (!c ? "" : intraday ? `${formatShortDate(c.date)} ${c.time}` : formatShortDate(c.date));
          const lbl1 = `${diff >= 0 ? "+" : ""}${diff.toFixed(2)} (${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%) • ${bars} bars`;
          const lbl2 = cA && cB ? `${fmtStamp(cA)} → ${fmtStamp(cB)}` : "";
          ctx.font = "bold 11px ui-monospace, monospace";
          const w1 = ctx.measureText(lbl1).width;
          ctx.font = "10px ui-monospace, monospace";
          const w2 = lbl2 ? ctx.measureText(lbl2).width : 0;
          const bw = Math.max(w1, w2) + 16;
          const bh = lbl2 ? 36 : 22;
          const isLightTip = document.documentElement.dataset.theme === "light";
          const lx = Math.max(MARGIN.left + bw / 2 + 4, Math.min(MARGIN.left + plotW - bw / 2 - 4, rx + rw / 2));
          // Position tooltip cleanly BELOW the measured box (flip above only if near bottom edge)
          let ly = ry + rh + bh / 2 + 10;
          if (ly + bh / 2 > MARGIN.top + plotH - 4) {
            ly = ry - bh / 2 - 10;
          }
          ly = Math.max(MARGIN.top + bh / 2 + 4, Math.min(MARGIN.top + plotH - bh / 2 - 4, ly));
          ctx.fillStyle = isLightTip ? "rgba(255, 255, 255, 0.96)" : "rgba(15, 23, 42, 0.94)";
          ctx.strokeStyle = isUp ? (isLightTip ? "#089981" : "#4ade80") : (isLightTip ? "#f23645" : "#f87171");
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.roundRect(lx - bw / 2, ly - bh / 2, bw, bh, 5);
          ctx.fill();
          ctx.stroke();
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.font = "bold 11px ui-monospace, monospace";
          ctx.fillStyle = isUp ? (isLightTip ? "#089981" : "#4ade80") : (isLightTip ? "#f23645" : "#f87171");
          ctx.fillText(lbl1, lx, lbl2 ? ly - 7 : ly);
          if (lbl2) {
            ctx.font = "10px ui-monospace, monospace";
            ctx.fillStyle = isLightTip ? "#475569" : "#cbd5e1";
            ctx.fillText(lbl2, lx, ly + 8);
          }
        }
      } else if (d.type === "fib") {
        const x1 = idxToX(Math.min(d.i1, d.i2), plotW);
        const x2 = idxToX(Math.max(d.i1, d.i2), plotW);
        const diff = d.p2 - d.p1;
        ctx.font = "10.5px ui-monospace, monospace";
        ctx.textAlign = "left";
        ctx.textBaseline = "bottom";
        for (const lv of FIB_LEVELS) {
          const price = d.p2 - diff * lv;
          const y = priceToY(price, yMin, yMax, plotH);
          ctx.strokeStyle = lv === 0.618 || lv === 0.5 ? "#f59e0b" : "rgba(148, 163, 184, 0.65)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x1, y);
          ctx.lineTo(Math.max(x2, x1 + 90), y);
          ctx.stroke();
          ctx.fillStyle = lv === 0.618 || lv === 0.5 ? "#fcd34d" : "#cbd5e1";
          ctx.fillText(`${(lv * 100).toFixed(1)}% (${price.toFixed(2)})`, x1 + 4, y - 2);
        }
      } else if (d.type === "vline") {
        const x = Math.round(idxToX(d.idx, plotW)) + 0.5;
        ctx.save();
        ctx.setLineDash([5, 4]);
        ctx.strokeStyle = d.color || "#c084fc";
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(x, MARGIN.top);
        ctx.lineTo(x, MARGIN.top + plotH);
        ctx.stroke();
        ctx.restore();
        const ci = Math.max(0, Math.min(state.candles.length - 1, Math.round(d.idx)));
        if (state.candles[ci]) {
          ctx.font = "bold 10px ui-monospace, monospace";
          ctx.fillStyle = "#e9d5ff";
          ctx.textAlign = "center";
          ctx.textBaseline = "top";
          ctx.fillText(state.candles[ci].time || state.candles[ci].date, x, MARGIN.top + 4);
        }
      } else if (d.type === "ray") {
        const x1 = idxToX(d.i1, plotW);
        const y1 = priceToY(d.p1, yMin, yMax, plotH);
        const x2 = idxToX(d.i2, plotW);
        const y2 = priceToY(d.p2, yMin, yMax, plotH);
        let ex = x2, ey = y2;
        const dx = x2 - x1;
        if (Math.abs(dx) > 1) {
          const rightEdge = MARGIN.left + plotW;
          const slope = (y2 - y1) / dx;
          ex = dx > 0 ? rightEdge : MARGIN.left;
          ey = y1 + slope * (ex - x1);
        }
        ctx.strokeStyle = d.color || "#38bdf8";
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(ex, ey);
        ctx.stroke();
        ctx.fillStyle = d.color || "#38bdf8";
        ctx.beginPath();
        ctx.arc(x1, y1, 3.2, 0, Math.PI * 2);
        ctx.fill();
      } else if (d.type === "position") {
        // TradingView Long/Short Risk-Reward Tool (entry = p1, target = p2, stop = symmetric 0.5x = 1:2 R:R)
        const x1 = idxToX(Math.min(d.i1, d.i2), plotW);
        const x2 = Math.max(idxToX(Math.max(d.i1, d.i2), plotW), x1 + 85);
        const entry = d.p1;
        const target = d.p2;
        const reward = target - entry;
        const risk = reward * 0.5;
        const stop = entry - risk;
        const yE = priceToY(entry, yMin, yMax, plotH);
        const yT = priceToY(target, yMin, yMax, plotH);
        const yS = priceToY(stop, yMin, yMax, plotH);
        // Profit zone (green)
        ctx.fillStyle = "rgba(34, 197, 94, 0.16)";
        ctx.fillRect(x1, Math.min(yE, yT), x2 - x1, Math.abs(yT - yE));
        ctx.strokeStyle = "#4ade80";
        ctx.lineWidth = 1.1;
        ctx.strokeRect(x1, Math.min(yE, yT), x2 - x1, Math.abs(yT - yE));
        // Loss zone (red)
        ctx.fillStyle = "rgba(239, 68, 68, 0.16)";
        ctx.fillRect(x1, Math.min(yE, yS), x2 - x1, Math.abs(yS - yE));
        ctx.strokeStyle = "#f87171";
        ctx.strokeRect(x1, Math.min(yE, yS), x2 - x1, Math.abs(yS - yE));
        // Entry line & label
        ctx.strokeStyle = "#e2e8f0";
        ctx.beginPath();
        ctx.moveTo(x1, yE);
        ctx.lineTo(x2, yE);
        ctx.stroke();
        const isLong = reward >= 0;
        const pctT = entry ? Math.abs(reward / entry * 100) : 0;
        const pctS = entry ? Math.abs(risk / entry * 100) : 0;
        ctx.font = "bold 10.5px ui-monospace, monospace";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillStyle = "#4ade80";
        ctx.fillText(`${isLong ? "LONG" : "SHORT"} TGT ${target.toFixed(2)} (${pctT.toFixed(2)}%) • R:R 1:2`, x1 + 6, (yE + yT) / 2);
        ctx.fillStyle = "#f87171";
        ctx.fillText(`SL ${stop.toFixed(2)} (${pctS.toFixed(2)}%)`, x1 + 6, (yE + yS) / 2);
      } else if (d.type === "text") {
        const x = idxToX(d.idx, plotW);
        const y = priceToY(d.price, yMin, yMax, plotH);
        const txt = d.text || "Note";
        ctx.font = "bold 11.5px -apple-system, Segoe UI, sans-serif";
        const tw = ctx.measureText(txt).width + 14;
        ctx.fillStyle = "rgba(15, 23, 42, 0.92)";
        ctx.strokeStyle = "#38bdf8";
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.roundRect(x - 4, y - 12, tw, 22, 5);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "#f1f5f9";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(txt, x + 3, y - 1);
      }
      ctx.restore();
    }
  }

  function updateOhlcLegend() {
    if (!state.candles.length) {
      ohlcLegend.textContent = "No data";
      return;
    }
    const idx = state.hoverIdx >= 0 && state.hoverIdx < state.candles.length ? state.hoverIdx : state.candles.length - 1;
    const c = state.candles[idx];
    const up = c.close >= c.open;
    const cls = up ? "up" : "down";
    const diff = c.close - c.open;
    const pct = c.open ? (diff / c.open) * 100 : 0;
    const sign = diff >= 0 ? "+" : "";
    const tsLabel = (c.ts && c.time && String(c.ts).includes(String(c.time))) ? c.ts : `${c.ts} (${c.time})`;
    ohlcLegend.innerHTML =
      `<span class="dim">${tsLabel} •</span> ` +
      `O:<span class="${cls}">${c.open.toFixed(2)}</span> ` +
      `H:<span class="${cls}">${c.high.toFixed(2)}</span> ` +
      `L:<span class="${cls}">${c.low.toFixed(2)}</span> ` +
      `C:<span class="${cls}">${c.close.toFixed(2)}</span> ` +
      `<span class="${cls}">${sign}${diff.toFixed(2)} (${sign}${pct.toFixed(2)}%)</span> ` +
      `<span class="dim">• Vol:${(c.volume || 0).toLocaleString("en-IN")}</span>`;

    if (state.compareMode) {
      renderCompareLegend(idx);
    }
  }

  function formatShortDate(iso) {
    if (!iso) return "";
    const parts = iso.split("-");
    if (parts.length !== 3) return iso;
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return `${parseInt(parts[2], 10)} ${months[parseInt(parts[1], 10) - 1] || ""} ${parts[0]}`;
  }

  // ---------- Drawing Hit-Testing & Dragging ----------
  function distToSegment(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-6) return Math.hypot(px - x1, py - y1);
    const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  }

  function hitTestDrawing(list, x, y, plotW, plotH) {
    const left = MARGIN.left, right = MARGIN.left + plotW;
    const top = MARGIN.top, bottom = MARGIN.top + plotH;
    for (let i = list.length - 1; i >= 0; i--) {
      const d = list[i];
      if (!d) continue;
      if (d.type === "hline") {
        const dy = Math.abs(y - priceToY(d.price, state.yMin, state.yMax, plotH));
        if (dy <= 7 && x >= left && x <= right) return { index: i, mode: "move", cursor: "ns-resize" };
      } else if (d.type === "vline") {
        const dx = Math.abs(x - idxToX(d.idx, plotW));
        if (dx <= 7 && y >= top && y <= bottom) return { index: i, mode: "move", cursor: "ew-resize" };
      } else if (d.type === "text") {
        const tx = idxToX(d.idx, plotW), ty = priceToY(d.price, state.yMin, state.yMax, plotH);
        const tw = Math.max(48, (d.text || "Note").length * 7 + 14);
        if (x >= tx - 8 && x <= tx + tw && y >= ty - 14 && y <= ty + 14) {
          return { index: i, mode: "move", cursor: "move" };
        }
      } else if (d.i1 != null && d.p1 != null && d.i2 != null && d.p2 != null) {
        const x1 = idxToX(d.i1, plotW), y1 = priceToY(d.p1, state.yMin, state.yMax, plotH);
        const x2 = idxToX(d.i2, plotW), y2 = priceToY(d.p2, state.yMin, state.yMax, plotH);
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
          if (x >= minX && x <= maxX && y >= minY && y <= maxY) {
            return { index: i, mode: "move", cursor: "move" };
          }
        }
      }
    }
    return null;
  }

  function deleteSelectedDrawing() {
    const arr = getDrawings();
    if (state.selectedDrawIdx >= 0 && state.selectedDrawIdx < arr.length) {
      arr.splice(state.selectedDrawIdx, 1);
      state.selectedDrawIdx = -1;
      render();
      showToast("Selected drawing deleted");
      return true;
    }
    return false;
  }

  // ---------- Interactions ----------
  function setTool(tool) {
    state.tool = tool;
    document.querySelectorAll(".dt-btn[data-tool]").forEach((b) => {
      b.classList.toggle("active", b.dataset.tool === tool);
    });
    canvas.style.cursor = tool === "crosshair" ? "crosshair" : "cell";
  }

  function zoomBy(factor, anchorRatio = 0.5) {
    const span = state.viewEnd - state.viewStart;
    const nextSpan = Math.max(12, Math.min(state.candles.length * 1.3, span * factor));
    const anchor = state.viewStart + span * anchorRatio;
    state.viewStart = anchor - nextSpan * anchorRatio;
    state.viewEnd = anchor + nextSpan * (1 - anchorRatio);
    render();
  }

  canvas.addEventListener("mousemove", (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const { plotW, plotH } = getLayout();

    state.hoverX = x;
    state.hoverY = y;
    const idxF = xToIdx(x, plotW);
    state.hoverIdx = Math.max(0, Math.min(state.candles.length - 1, Math.round(idxF)));

    // Cursor change over right axis or hovered drawing
    if (!state.dragging) {
      if (x > MARGIN.left + plotW) {
        canvas.style.cursor = "ns-resize";
      } else if (state.tool === "crosshair" && !state.compareMode) {
        const hit = hitTestDrawing(getDrawings(), x, y, plotW, plotH);
        canvas.style.cursor = hit ? hit.cursor : "crosshair";
      } else {
        canvas.style.cursor = "cell";
      }
    }

    if (state.dragging) {
      if (state.dragMode === "inspect") {
        // Glide crosshair freely across candles without panning the chart
        render();
        return;
      }
      if (state.dragMode === "pan") {
        const dx = x - state.dragStartX;
        const dy = y - state.dragStartY;
        if (Math.hypot(dx, dy) > 8) clearLongPress();
        const span = state.dragOrigEnd - state.dragOrigStart;
        const dIdx = -(dx / plotW) * span;
        state.viewStart = state.dragOrigStart + dIdx;
        state.viewEnd = state.dragOrigEnd + dIdx;
        if (!state.autoScale) {
          const ySpan = (state.yMax - state.yMin) || 1;
          state.yPan = state.dragOrigYPan + (dy / plotH) * ySpan;
        }
      } else if (state.dragMode === "yscale") {
        const dy = y - state.dragStartY;
        state.yZoom = Math.max(0.2, Math.min(5.0, state.dragOrigYZoom * Math.exp(dy * 0.008)));
        state.autoScale = false;
        autoScaleBtn.classList.remove("active-soft");
      } else if (state.dragMode === "draw" && state.activeDrawing) {
        const p = yToPrice(y, state.yMin, state.yMax, plotH);
        state.activeDrawing.i2 = idxF;
        state.activeDrawing.p2 = p;
      } else if (state.dragMode === "editDraw" && state.editDraw) {
        const curP = yToPrice(y, state.yMin, state.yMax, plotH);
        const { drawing, mode, startIdx, startPrice, orig } = state.editDraw;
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
    }

    render();
  });

  canvas.addEventListener("mouseleave", () => {
    state.hoverX = -1;
    state.hoverY = -1;
    state.hoverIdx = -1;
    render();
  });

  canvas.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const { plotW, plotH } = getLayout();

    state.dragStartX = x;
    state.dragStartY = y;

    // Right Y-axis drag -> vertical scale
    if (x > MARGIN.left + plotW) {
      state.dragging = true;
      state.dragMode = "yscale";
      state.dragOrigYZoom = state.yZoom;
      return;
    }

    if (state.tool === "crosshair" || state.compareMode) {
      if (!state.compareMode) {
        const drawings = getDrawings();
        const hit = hitTestDrawing(drawings, x, y, plotW, plotH);
        if (hit) {
          state.selectedDrawIdx = hit.index;
          const target = drawings[hit.index];
          state.dragging = true;
          state.dragMode = "editDraw";
          state.editDraw = {
            drawing: target,
            mode: hit.mode,
            startIdx: xToIdx(x, plotW),
            startPrice: yToPrice(y, state.yMin, state.yMax, plotH),
            orig: { ...target },
          };
          canvas.style.cursor = "grabbing";
          render();
          return;
        }
      }
      state.selectedDrawIdx = -1;
      state.dragging = true;
      state.dragMode = "pan";
      state.dragOrigStart = state.viewStart;
      state.dragOrigEnd = state.viewEnd;
      state.dragOrigYPan = state.yPan;
      return;
    }

    const idxF = xToIdx(x, plotW);
    const price = yToPrice(y, state.yMin, state.yMax, plotH);

    if (state.tool === "hline") {
      getDrawings().push({ type: "hline", price, color: "#38bdf8" });
      showToast(`H-Line at ${price.toFixed(2)}`);
      setTool("crosshair");
      render();
      return;
    }

    if (state.tool === "vline") {
      getDrawings().push({ type: "vline", idx: idxF, color: "#c084fc" });
      showToast("Vertical line added");
      setTool("crosshair");
      render();
      return;
    }

    if (state.tool === "text") {
      const note = window.prompt("Enter chart note:");
      if (note && note.trim()) {
        getDrawings().push({ type: "text", idx: idxF, price, text: note.trim() });
        showToast("Note added");
      }
      setTool("crosshair");
      render();
      return;
    }

    state.dragging = true;
    state.dragMode = "draw";
    state.activeDrawing = {
      type: state.tool,
      i1: idxF,
      p1: price,
      i2: idxF,
      p2: price,
    };
    render();
  });

  window.addEventListener("mouseup", () => {
    if (state.dragging && state.dragMode === "draw" && state.activeDrawing) {
      getDrawings().push(state.activeDrawing);
      state.activeDrawing = null;
      setTool("crosshair");
      render();
    } else if (state.dragging && state.dragMode === "editDraw") {
      state.editDraw = null;
      canvas.style.cursor = "crosshair";
      render();
    }
    state.dragging = false;
    state.dragMode = null;
  });

  let wheelLockMode = null; // "pan" | "zoom" | null (prevents trackpad wobble zooming during left/right swipe)
  let wheelLockTimer = null;
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const { plotW } = getLayout();
    const ratio = Math.max(0, Math.min(1, (x - MARGIN.left) / plotW));

    clearTimeout(wheelLockTimer);
    wheelLockTimer = setTimeout(() => { wheelLockMode = null; }, 180);

    const ax = Math.abs(e.deltaX);
    const ay = Math.abs(e.deltaY);
    if (e.ctrlKey) {
      wheelLockMode = "zoom"; // Trackpad pinch-to-zoom
    } else if (e.shiftKey) {
      wheelLockMode = "pan";
    } else if (!wheelLockMode) {
      if (ax > 0 && ax >= ay * 0.7) wheelLockMode = "pan";
      else if (ay > ax * 1.6) wheelLockMode = "zoom";
      else wheelLockMode = "pan";
    }

    if (wheelLockMode === "pan") {
      const delta = e.shiftKey ? e.deltaY : (e.deltaX || e.deltaY);
      const span = state.viewEnd - state.viewStart;
      const shift = (delta / 600) * span;
      const n = state.candles.length || 1;
      const minS = -span * 0.3;
      const maxE = n + span * 0.3;
      let nextS = state.viewStart + shift;
      let nextE = state.viewEnd + shift;
      if (nextS < minS) { nextS = minS; nextE = nextS + span; }
      if (nextE > maxE) { nextE = maxE; nextS = nextE - span; }
      state.viewStart = nextS;
      state.viewEnd = nextE;
      render();
    } else {
      zoomBy(e.deltaY > 0 ? 1.12 : 0.89, ratio);
    }
  }, { passive: false });

  canvas.addEventListener("dblclick", () => {
    resetView();
    render();
    showToast("View reset");
  });

  // ---------- Touch Support (Mobile: pan, pinch-zoom, Y-scale, draw, edit, double-tap reset) ----------
  let pinchStartDist = 0;
  let pinchStartSpan = 0;
  let pinchStartMidIdx = 0;
  let lastTapTime = 0;

  function touchCoords(touch) {
    const rect = canvas.getBoundingClientRect();
    return { x: touch.clientX - rect.left, y: touch.clientY - rect.top, rect };
  }

  let longPressTimer = null;
  let inspectToastShown = false;
  const clearLongPress = () => { if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; } };

  canvas.addEventListener("touchstart", (e) => {
    if (!e.touches.length) return;
    e.preventDefault();
    clearLongPress();

    if (e.touches.length === 2) {
      // Cancel any active 1-finger pan/draw and start 2-finger pinch-zoom
      if (state.dragMode === "draw") state.activeDrawing = null;
      state.dragging = true;
      state.dragMode = "pinch";
      const t0 = touchCoords(e.touches[0]);
      const t1 = touchCoords(e.touches[1]);
      const { plotW } = getLayout();
      pinchStartDist = Math.hypot(t1.x - t0.x, t1.y - t0.y) || 1;
      pinchStartSpan = state.viewEnd - state.viewStart;
      const midX = (t0.x + t1.x) / 2;
      pinchStartMidIdx = xToIdx(midX, plotW);
      state.dragStartX = midX;
      state.dragOrigStart = state.viewStart;
      state.dragOrigEnd = state.viewEnd;
      return;
    }

    if (e.touches.length === 1) {
      const now = Date.now();
      const { x, y } = touchCoords(e.touches[0]);
      const { plotW, plotH } = getLayout();

      // Double-tap on plot resets view (matching dblclick)
      if (now - lastTapTime < 280 && state.tool === "crosshair" && x <= MARGIN.left + plotW) {
        lastTapTime = 0;
        resetView();
        render();
        showToast("View reset");
        return;
      }
      lastTapTime = now;

      state.hoverX = x;
      state.hoverY = y;
      const idxF = xToIdx(x, plotW);
      state.hoverIdx = Math.max(0, Math.min(state.candles.length - 1, Math.round(idxF)));
      state.dragStartX = x;
      state.dragStartY = y;

      if (x > MARGIN.left + plotW) {
        state.dragging = true;
        state.dragMode = "yscale";
        state.dragOrigYZoom = state.yZoom;
        render();
        return;
      }
      // Start TradingView-style long-press timer to glide crosshair freely without panning
      if (state.tool === "crosshair") {
        longPressTimer = setTimeout(() => {
          longPressTimer = null;
          if (state.dragging && state.dragMode === "pan") {
            state.dragMode = "inspect";
            try { navigator.vibrate?.(15); } catch {}
            if (!inspectToastShown) {
              inspectToastShown = true;
              showToast("Crosshair active — slide freely across candles", 2200);
            }
            render();
          }
        }, 260);
      }

      if (state.tool === "crosshair" || state.compareMode) {
        if (!state.compareMode) {
          const drawings = getDrawings();
          const hit = hitTestDrawing(drawings, x, y, plotW, plotH);
          if (hit) {
            state.selectedDrawIdx = hit.index;
            const target = drawings[hit.index];
            state.dragging = true;
            state.dragMode = "editDraw";
            state.editDraw = {
              drawing: target,
              mode: hit.mode,
              startIdx: idxF,
              startPrice: yToPrice(y, state.yMin, state.yMax, plotH),
              orig: { ...target },
            };
            render();
            return;
          }
        }
        state.selectedDrawIdx = -1;
        state.dragging = true;
        state.dragMode = "pan";
        state.dragOrigStart = state.viewStart;
        state.dragOrigEnd = state.viewEnd;
        state.dragOrigYPan = state.yPan;
        render();
        return;
      }

      const price = yToPrice(y, state.yMin, state.yMax, plotH);
      if (state.tool === "hline") {
        getDrawings().push({ type: "hline", price, color: "#38bdf8" });
        showToast(`H-Line at ${price.toFixed(2)}`);
        setTool("crosshair");
        render();
        return;
      }
      if (state.tool === "vline") {
        getDrawings().push({ type: "vline", idx: idxF, color: "#c084fc" });
        showToast("Vertical line added");
        setTool("crosshair");
        render();
        return;
      }
      if (state.tool === "text") {
        const note = window.prompt("Enter chart note:");
        if (note && note.trim()) {
          getDrawings().push({ type: "text", idx: idxF, price, text: note.trim() });
          showToast("Note added");
        }
        setTool("crosshair");
        render();
        return;
      }

      state.dragging = true;
      state.dragMode = "draw";
      state.activeDrawing = {
        type: state.tool,
        i1: idxF,
        p1: price,
        i2: idxF,
        p2: price,
      };
      render();
    }
  }, { passive: false });

  canvas.addEventListener("touchmove", (e) => {
    if (!e.touches.length) return;
    e.preventDefault();
    const { plotW, plotH } = getLayout();

    if (e.touches.length === 2 && state.dragMode === "pinch") {
      const t0 = touchCoords(e.touches[0]);
      const t1 = touchCoords(e.touches[1]);
      const dist = Math.hypot(t1.x - t0.x, t1.y - t0.y) || 1;
      const scale = pinchStartDist / dist;
      const nextSpan = Math.max(12, Math.min(state.candles.length * 1.3, pinchStartSpan * scale));
      const midX = (t0.x + t1.x) / 2;
      const ratio = Math.max(0, Math.min(1, (midX - MARGIN.left) / plotW));
      state.viewStart = pinchStartMidIdx - nextSpan * ratio;
      state.viewEnd = state.viewStart + nextSpan;
      render();
      return;
    }

    if (e.touches.length === 1 && state.dragging) {
      const { x, y } = touchCoords(e.touches[0]);
      state.hoverX = x;
      state.hoverY = y;
      const idxF = xToIdx(x, plotW);
      state.hoverIdx = Math.max(0, Math.min(state.candles.length - 1, Math.round(idxF)));

      if (state.dragMode === "inspect") {
        // Glide crosshair freely across candles without panning the chart
        render();
        return;
      }
      if (state.dragMode === "pan") {
        const dx = x - state.dragStartX;
        const dy = y - state.dragStartY;
        if (Math.hypot(dx, dy) > 8) clearLongPress();
        const span = state.dragOrigEnd - state.dragOrigStart;
        const dIdx = -(dx / plotW) * span;
        state.viewStart = state.dragOrigStart + dIdx;
        state.viewEnd = state.dragOrigEnd + dIdx;
        if (!state.autoScale) {
          const ySpan = (state.yMax - state.yMin) || 1;
          state.yPan = state.dragOrigYPan + (dy / plotH) * ySpan;
        }
      } else if (state.dragMode === "yscale") {
        const dy = y - state.dragStartY;
        state.yZoom = Math.max(0.2, Math.min(5.0, state.dragOrigYZoom * Math.exp(dy * 0.008)));
        state.autoScale = false;
        autoScaleBtn.classList.remove("active-soft");
      } else if (state.dragMode === "draw" && state.activeDrawing) {
        const p = yToPrice(y, state.yMin, state.yMax, plotH);
        state.activeDrawing.i2 = idxF;
        state.activeDrawing.p2 = p;
      } else if (state.dragMode === "editDraw" && state.editDraw) {
        const curP = yToPrice(y, state.yMin, state.yMax, plotH);
        const { drawing, mode, startIdx, startPrice, orig } = state.editDraw;
        const dIdx = idxF - startIdx;
        const dP = curP - startPrice;
        if (mode === "p1") { drawing.i1 = idxF; drawing.p1 = curP; }
        else if (mode === "p2") { drawing.i2 = idxF; drawing.p2 = curP; }
        else if (drawing.type === "hline") { drawing.price = orig.price + dP; }
        else if (drawing.type === "vline") { drawing.idx = orig.idx + dIdx; }
        else if (drawing.type === "text") { drawing.idx = orig.idx + dIdx; drawing.price = orig.price + dP; }
        else { drawing.i1 = orig.i1 + dIdx; drawing.p1 = orig.p1 + dP; drawing.i2 = orig.i2 + dIdx; drawing.p2 = orig.p2 + dP; }
      }
      render();
    }
  }, { passive: false });

  canvas.addEventListener("touchend", (e) => {
    clearLongPress();
    if (e.touches.length === 0) {
      if (state.dragging && state.dragMode === "draw" && state.activeDrawing) {
        getDrawings().push(state.activeDrawing);
        state.activeDrawing = null;
        setTool("crosshair");
      } else if (state.dragging && state.dragMode === "editDraw") {
        state.editDraw = null;
      }
      state.dragging = false;
      state.dragMode = null;
      render();
    }
  });

  canvas.addEventListener("touchcancel", () => {
    state.activeDrawing = null;
    state.editDraw = null;
    state.dragging = false;
    state.dragMode = null;
    render();
  });

  // ---------- Controls wiring ----------
  const groupSelect = document.getElementById("groupSelect");
  if (groupSelect) {
    groupSelect.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-group]");
      if (!btn) return;
      const nextGroup = btn.dataset.group;
      if (nextGroup === activeGroup) return;
      activeGroup = nextGroup;
      groupSelect.querySelectorAll("[data-group]").forEach((b) =>
        b.classList.toggle("active", b.dataset.group === activeGroup)
      );
      renderSymbolSwitcher();
      applyDateBounds();
      await loadDrawings(state.symbol);
      await loadData(true);
    });
  }

  const symbolSwitcherEl = document.getElementById("symbolSwitcher");
  if (symbolSwitcherEl) {
    symbolSwitcherEl.addEventListener("click", async (e) => {
      const btn = e.target.closest(".sym-btn");
      if (!btn) return;
      const nextSym = btn.dataset.symbol;
      if (nextSym === state.symbol) return;
      state.symbol = nextSym;
      document.querySelectorAll(".sym-btn").forEach((b) => b.classList.toggle("active", b.dataset.symbol === nextSym));
      applyDateBounds();
      await loadDrawings(nextSym);
      await loadData(true);
      plotOiForCurrentDate("", true);
    });
  }

  rangeSelect.addEventListener("change", () => {
    state.range = rangeSelect.value;
    syncToolbarActive();
    loadData(true);
  });

  tfSelect.addEventListener("change", () => {
    state.tf = tfSelect.value;
    syncToolbarActive();
    loadData(true);
  });

  chartTypeSelect.addEventListener("change", () => {
    state.chartType = chartTypeSelect.value;
    render();
  });

  endDateInput.addEventListener("change", () => {
    const picked = endDateInput.value;
    state.endDate = picked;
    const isPast = Boolean(picked && endDateInput.max && picked < endDateInput.max);
    if (isPast && liveOn) {
      setLiveMode(false, false);
    }
    const keyNow = `${state.symbol}|${state.tf}|${state.range}`;
    if (
      picked &&
      state.fullSymTfRange === keyNow &&
      Array.isArray(state.fullCandles) &&
      state.fullCandles.length &&
      state.fullCandles[0].date <= picked &&
      picked <= state.fullCandles[state.fullCandles.length - 1].date
    ) {
      // Instant client-side cutoff (no 116k-bar network reload!)
      const fc = state.fullCandles;
      let lo = 0, hi = fc.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (fc[mid].date <= picked) lo = mid + 1;
        else hi = mid;
      }
      state.candles = fc.slice(0, lo);
      if (state.candles.length) {
        const lastC = state.candles[state.candles.length - 1];
        state.sessionDate = lastC.date;
        endDateInput.value = lastC.date;
        // Derive prevClose from last candle of the day prior to sessionDate
        let pc = null;
        for (let i = state.candles.length - 1; i >= 0; i--) {
          if (state.candles[i].date < lastC.date) { pc = state.candles[i].close; break; }
        }
        if (pc != null) state.prevClose = pc;
        const kind = state.metaBySymbol[state.symbol]?.hasVolume ? "Stock" : "Index";
        const nm = state.metaBySymbol[state.symbol]?.name || state.symbol;
        headerPill.textContent = `${nm} ${kind} • ${lastC.date}`;
      }
      recomputeIndicators();
      updateHeaderPrices();
      if (typeof window._hnseAutoRefreshPlotOi === "function") window._hnseAutoRefreshPlotOi(state.sessionDate || picked);
      resetView();
      render();
      if (!isPast && isMarketTimeIST()) setLiveMode(true, false);
      const isMissing = Boolean(picked && state.sessionDate && state.sessionDate < picked);
      if (isMissing) {
        const gapDays = Math.round((Date.parse(picked) - Date.parse(state.sessionDate)) / 86400000);
        showToast(
          gapDays > 4
            ? `No data in DB for ${picked} (${state.symbol} gap) — showing ${state.sessionDate}`
            : `No bars for ${picked} (weekend/holiday/data gap) — showing ${state.sessionDate}`,
          5000
        );
      } else {
        showToast(`Showing up to ${state.sessionDate || picked}${isPast ? " (Live paused)" : ""}`);
      }
      return;
    }
    loadData(true).then(() => {
      if (!isPast && isMarketTimeIST()) setLiveMode(true, false);
      if (typeof window._hnseAutoRefreshPlotOi === "function") window._hnseAutoRefreshPlotOi(state.sessionDate || picked);
      if (picked && state.sessionDate && state.sessionDate < picked) {
        showToast(`No data for ${picked} — showing latest available ${state.sessionDate}`, 5000);
      }
    });
  });

  function getAvailableTradingDates() {
    const src = (Array.isArray(state.fullCandles) && state.fullCandles.length) ? state.fullCandles : (state.candles || []);
    const dates = [];
    let prev = "";
    for (let i = 0; i < src.length; i++) {
      const d = src[i].date;
      if (d && d !== prev) { dates.push(d); prev = d; }
    }
    return dates;
  }

  function stepTradingDate(inputEl, dir) {
    if (!inputEl) return;
    const dates = getAvailableTradingDates();
    if (!dates.length) return;
    const cur = inputEl.value || state.sessionDate || dates[dates.length - 1];
    let target = "";
    if (dir < 0) {
      for (let i = dates.length - 1; i >= 0; i--) {
        if (dates[i] < cur) { target = dates[i]; break; }
      }
      if (!target) { showToast(`Already at earliest date (${dates[0]})`); return; }
    } else {
      for (let i = 0; i < dates.length; i++) {
        if (dates[i] > cur) { target = dates[i]; break; }
      }
      if (!target) { showToast(`Already at latest date (${dates[dates.length - 1]})`); return; }
    }
    inputEl.value = target;
    inputEl.dispatchEvent(new Event("change", { bubbles: true }));
  }

  document.getElementById("endDatePrevBtn")?.addEventListener("click", () => stepTradingDate(endDateInput, -1));
  document.getElementById("endDateNextBtn")?.addEventListener("click", () => stepTradingDate(endDateInput, +1));
  document.getElementById("goToDatePrevBtn")?.addEventListener("click", () => stepTradingDate(goToDateInput, -1));
  document.getElementById("goToDateNextBtn")?.addEventListener("click", () => stepTradingDate(goToDateInput, +1));

  const goToDateInput = document.getElementById("goToDateInput");
  if (goToDateInput) {
    goToDateInput.addEventListener("change", async () => {
      const target = goToDateInput.value;
      if (!target || !state.candles.length) return;
      // If target is outside loaded range, widen to Max so user can jump anywhere cleanly
      const firstD = state.candles[0].date;
      const lastD = state.candles[state.candles.length - 1].date;
      if (target < firstD || target > lastD) {
        state.range = "Max";
        if (target > lastD) state.endDate = target;
        syncToolbarActive();
        await loadData(false);
      }
      // Find first candle >= target date
      let idx = state.candles.findIndex((c) => c.date >= target);
      if (idx < 0) idx = state.candles.length - 1;
      state.highlightDate = state.candles[idx].date;
      const half = Math.max(40, Math.min(110, (state.viewEnd - state.viewStart) / 2));
      state.viewStart = idx - half * 0.4;
      state.viewEnd = idx + half * 1.6;
      state.yZoom = 1.0;
      state.yPan = 0.0;
      if (typeof window._hnseAutoRefreshPlotOi === "function") window._hnseAutoRefreshPlotOi(state.highlightDate);
      render();
      if (state.candles.length && target < state.candles[0].date) {
        showToast(`${state.symbol} ${state.tf} starts ${state.candles[0].date} — switch to 1D for earlier history`);
      } else {
        showToast(`Jumped to ${state.candles[idx].date}`);
      }
    });
  }

  document.getElementById("zoomInBtn")?.addEventListener("click", () => zoomBy(0.75, 0.5));
  document.getElementById("zoomOutBtn")?.addEventListener("click", () => zoomBy(1.33, 0.5));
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
    if (isFinite(hi)) out.push({ label: "PDH", price: +hi.toFixed(1), color: "rgba(34,211,238,0.95)", bg: "#0891b2", dash: [7, 4], width: 1.5, group: "pd", alpha: 0.92, startTs: hiTs, endDate: target });
    if (isFinite(lo)) out.push({ label: "PDL", price: +lo.toFixed(1), color: "rgba(129,140,248,0.95)", bg: "#4f46e5", dash: [7, 4], width: 1.5, group: "pd", alpha: 0.92, startTs: loTs, endDate: target });
    if (cl != null && isFinite(cl)) out.push({ label: "PDC", price: +cl.toFixed(1), color: "rgba(255,255,255,0.88)", bg: "#475569", dash: [9, 4, 2, 4], width: 1.3, group: "pd", alpha: 0.90, startTs: clTs, endDate: target });
    return out;
  }

  const SL_PCT_KEY = "hnse_sl_pct";
  function getStrategySlPct() {
    try {
      const v = Number(localStorage.getItem(SL_PCT_KEY));
      if (isFinite(v) && v >= 0.02 && v <= 2.0) return v;
    } catch {}
    const inp = document.getElementById("slPctInput");
    const iv = Number(inp?.value);
    return isFinite(iv) && iv >= 0.02 && iv <= 2.0 ? iv : 0.12;
  }
  const slPctInputEl = document.getElementById("slPctInput");
  if (slPctInputEl) {
    slPctInputEl.value = getStrategySlPct().toFixed(2);
    slPctInputEl.addEventListener("change", () => {
      const raw = Number(slPctInputEl.value);
      const clamped = isFinite(raw) ? Math.min(2.0, Math.max(0.02, raw)) : 0.12;
      slPctInputEl.value = clamped.toFixed(2);
      try { localStorage.setItem(SL_PCT_KEY, String(clamped)); } catch {}
      showToast(`Safety Exit SL set to ±${clamped.toFixed(2)}%`);
      plotOiForCurrentDate("", true);
    });
  }

  async function plotOiForCurrentDate(overrideDate = "", silent = false) {
    const btn = document.getElementById("plotOiBtn");
    const sym = state.symbol || "SENSEX";
    const selDate = overrideDate || state.sessionDate || state.endDate || "";
    const maxD = endDateInput?.max || "";
    const todayIso = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const pdSrc = (Array.isArray(state.fullCandles) && state.fullCandles.length) ? state.fullCandles : state.candles;
    const lastBarD = (Array.isArray(pdSrc) && pdSrc.length) ? pdSrc[pdSrc.length - 1].date : "";
    const refLatest = [maxD, lastBarD, todayIso].filter(Boolean).sort().pop() || "";
    const isPastDate = Boolean(selDate && refLatest && selDate < refLatest);
    const origTxt = btn ? btn.textContent : "📍 Plot OI";
    const pdLevels = computePrevDayLevels(pdSrc, selDate);
    // Auto-enable Psych Levels together with Plot OI (unless user explicitly clicked it OFF this session)
    if (!state.ov.psych && (!silent || localStorage.getItem("hnse_pref_psych") !== "0")) {
      state.ov.psych = true;
      const pb = document.getElementById("psychBtn");
      if (pb) {
        pb.classList.add("on");
        pb.textContent = "Psych Levels: ON";
      }
    }
    if (!silent && btn) { btn.disabled = true; btn.textContent = "Loading…"; }
    try {
      const oiPlot = [...pdLevels];
      let p925 = 0;

      // For a past End Date: compute exact 09:25 Close straight from loaded candles (don't overlay today's live OI walls!)
      if (isPastDate) {
        const barTime = (c) => {
          const raw = String(c?.time || "").trim();
          if (/^\d{2}:\d{2}/.test(raw)) return raw.slice(0, 5);
          const m = String(c?.ts || "").match(/\b(\d{2}:\d{2})/);
          return m ? m[1] : "";
        };
        let targetD = selDate || (state.candles?.length ? state.candles[state.candles.length - 1].date : "");
        let dayBars = pdSrc.filter((c) => c.date === targetD);
        if (!dayBars.length && Array.isArray(state.candles)) {
          dayBars = state.candles.filter((c) => c.date === targetD);
        }
        if (!dayBars.length && Array.isArray(state.candles) && state.candles.length) {
          targetD = state.candles[state.candles.length - 1].date;
          dayBars = state.candles.filter((c) => c.date === targetD);
        }
        const bar925 =
          dayBars.find((c) => barTime(c) === "09:25") ||
          dayBars.find((c) => { const t = barTime(c); return t >= "09:25" && t <= "09:29"; }) ||
          dayBars.find((c) => { const t = barTime(c); return t >= "09:20" && t <= "09:35"; }) ||
          (dayBars.length ? dayBars[0] : null);
        if (bar925) p925 = Number(bar925.close || 0);
        if (p925 > 0) {
          const slPct = getStrategySlPct();
          const slLbl = slPct.toFixed(2);
          const slPts = +(p925 * (slPct / 100)).toFixed(1);
          const bTime = barTime(bar925);
          const stratTag = bTime === "09:25" ? `Strategy Level (${targetD})` : `Strategy Level (${bTime || targetD})`;
          oiPlot.push({ label: stratTag, price: p925, color: "#38bdf8", bg: "#0284c7", dash: [], width: 2.0 });
          oiPlot.push({ label: `SL +${slLbl}% (+${slPts} pts)`, price: +(p925 + slPts).toFixed(1), color: "rgba(248,113,113,0.95)", bg: "#dc2626", dash: [4, 4], width: 1.5 });
          oiPlot.push({ label: `SL -${slLbl}% (-${slPts} pts)`, price: +(p925 - slPts).toFixed(1), color: "rgba(248,113,113,0.95)", bg: "#dc2626", dash: [4, 4], width: 1.5 });
          state.oiPlotLevels = oiPlot;
          render();
          if (!silent) showToast(`Plotted ${stratTag} • SL ±${slLbl}% (±${slPts} pts, ${(slPts * 2).toFixed(1)} pts band) & PDH/PDL/PDC`);
        } else if (oiPlot.length) {
          state.oiPlotLevels = oiPlot;
          render();
          if (!silent) showToast(`Plotted PDH/PDL/PDC for ${targetD} (no Strategy Level candle on this TF)`);
        } else {
          state.oiPlotLevels = null;
          render();
          if (!silent) showToast(`No Strategy Level candle found for ${targetD} (try 5m or 1m timeframe)`);
        }
        return;
      }

      const [chRes, refRes] = await Promise.all([
        fetch(`/api/draft/chain?symbol=${encodeURIComponent(sym)}`).then((r) => r.json()).catch(() => null),
        fetch(`/api/draft/ref925?symbol=${encodeURIComponent(sym)}`).then((r) => r.json()).catch(() => null),
      ]);
      if (chRes?.ok && Array.isArray(chRes.rows) && chRes.rows.length) {
        const spot = Number(chRes.spot || 0);
        const rows = chRes.rows;
        const atmIdx = spot > 0
          ? rows.reduce((best, r, i) => (Math.abs(Number(r.strike) - spot) < Math.abs(Number(rows[best].strike) - spot) ? i : best), 0)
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
        // Max Pain across ATM±10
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
        if (resRow?.strike > 0) oiPlot.push({ label: "CE Res", price: Number(resRow.strike), color: "#f97316", bg: "#ea580c", dash: [8, 4], width: 1.8 });
        if (supRow?.strike > 0) oiPlot.push({ label: "PE Sup", price: Number(supRow.strike), color: "#22c55e", bg: "#16a34a", dash: [8, 4], width: 1.8 });
        if (bSup?.strike > 0) oiPlot.push({ label: "Broken Sup (Trap PE)", price: Number(bSup.strike), color: "#ec4899", bg: "#be185d", dash: [5, 3], width: 1.8 });
        if (bRes?.strike > 0) oiPlot.push({ label: "Broken Res (Trap CE)", price: Number(bRes.strike), color: "#ec4899", bg: "#be185d", dash: [5, 3], width: 1.8 });
        if (mpStrike > 0) oiPlot.push({ label: "Max Pain", price: mpStrike, color: "#a855f7", bg: "#9333ea", dash: [3, 3], width: 1.5 });
      }
      p925 = Number(refRes?.ok ? refRes.close925 : 0);
      if (!(p925 > 0) && Array.isArray(state.candles) && state.candles.length) {
        const fbDate = selDate || state.candles[state.candles.length - 1].date;
        let dayBars = state.candles.filter((c) => c.date === fbDate);
        if (!dayBars.length) {
          const lastD = state.candles[state.candles.length - 1].date;
          dayBars = state.candles.filter((c) => c.date === lastD);
        }
        const bar925 = dayBars.find((c) => String(c.time || "").slice(0, 5) === "09:25") ||
          dayBars.find((c) => { const t = String(c.time || "").slice(0, 5); return t >= "09:25" && t <= "09:29"; });
        if (bar925) p925 = Number(bar925.close || 0);
      }
      if (p925 > 0) {
        const slPct = getStrategySlPct();
        const slLbl = slPct.toFixed(2);
        const slPts = +(p925 * (slPct / 100)).toFixed(1);
        oiPlot.push({ label: "Strategy Level", price: p925, color: "#38bdf8", bg: "#0284c7", dash: [], width: 2.0 });
        oiPlot.push({ label: `SL +${slLbl}% (+${slPts} pts)`, price: +(p925 + slPts).toFixed(1), color: "rgba(248,113,113,0.95)", bg: "#dc2626", dash: [4, 4], width: 1.5 });
        oiPlot.push({ label: `SL -${slLbl}% (-${slPts} pts)`, price: +(p925 - slPts).toFixed(1), color: "rgba(248,113,113,0.95)", bg: "#dc2626", dash: [4, 4], width: 1.5 });
      }
      if (oiPlot.length) {
        state.oiPlotLevels = oiPlot;
        render();
        if (!silent) showToast(`Plotted ${oiPlot.length} levels (OI, Strategy SL & PDH/PDL/PDC) for ${sym}`);
      } else if (!silent) {
        showToast(`No live OI levels available for ${sym}`);
      }
    } catch (err) {
      console.error("Plot OI error:", err);
      if (!silent) showToast(`Failed to fetch live OI levels for ${sym}`);
    } finally {
      if (!silent && btn) { btn.disabled = false; btn.textContent = origTxt; }
    }
  }

  window._hnseAutoRefreshPlotOi = (targetDate) => {
    plotOiForCurrentDate(targetDate, true);
  };

  document.getElementById("plotOiBtn")?.addEventListener("click", () => plotOiForCurrentDate("", false));

  document.getElementById("resetViewBtn").addEventListener("click", () => {
    state.highlightDate = null;
    state.oiPlotLevels = null;
    resetView();
    render();
    showToast("Chart view & plotted OI levels reset");
  });

  autoScaleBtn.addEventListener("click", () => {
    state.autoScale = !state.autoScale;
    if (state.autoScale) {
      state.yZoom = 1.0;
      state.yPan = 0.0;
    }
    autoScaleBtn.classList.toggle("active-soft", state.autoScale);
    render();
  });

  const psychBtn = document.getElementById("psychBtn");
  try {
    if (localStorage.getItem("hnse_pref_psych") === "1") {
      state.ov.psych = true;
      psychBtn.classList.add("on");
      psychBtn.textContent = "Psych Levels: ON";
    }
  } catch {}
  psychBtn.addEventListener("click", () => {
    state.ov.psych = !state.ov.psych;
    try { localStorage.setItem("hnse_pref_psych", state.ov.psych ? "1" : "0"); } catch {}
    psychBtn.classList.toggle("on", state.ov.psych);
    psychBtn.textContent = state.ov.psych ? "Psych Levels: ON" : "Psych Levels: OFF";
    render();
  });

  const refTimeInput = document.getElementById("refTimeInput");
  const refPriceSelect = document.getElementById("refPriceSelect");
  const drawRefBtn = document.getElementById("drawRefBtn");
  const clearRefBtn = document.getElementById("clearRefBtn");
  if (drawRefBtn && refTimeInput && refPriceSelect) {
    drawRefBtn.addEventListener("click", () => {
      const t = (refTimeInput.value || "").trim();
      if (!/^\d{2}:\d{2}$/.test(t)) {
        showToast("Use HH:MM format (e.g. 09:25)");
        return;
      }
      state.refLine = { time: t, field: refPriceSelect.value };
      drawRefBtn.classList.add("on");
      showToast(`Ref line drawn at ${t} (${refPriceSelect.value})`);
      render();
    });
  }
  if (clearRefBtn) {
    clearRefBtn.addEventListener("click", () => {
      state.refLine = null;
      state._lastRefPrice = null;
      if (drawRefBtn) drawRefBtn.classList.remove("on");
      showToast("Reference line cleared");
      render();
    });
  }

  compareBtn.addEventListener("click", async () => {
    state.compareMode = !state.compareMode;
    compareBtn.classList.toggle("active", state.compareMode);
    if (state.compareMode) {
      await loadCompareData();
      if (state.compareMode) {
        showToast("Compare mode ON (% return from left edge)");
      }
    } else {
      compareLegend.classList.remove("show");
      showToast("Compare mode OFF");
    }
    state.yZoom = 1.0;
    state.yPan = 0.0;
    render();
  });

  statsToggleBtn.addEventListener("click", () => {
    const open = statsDrawer.classList.toggle("open");
    statsToggleBtn.classList.toggle("active", open);
    if (open) loadStats();
    setTimeout(render, 20);
  });

  document.getElementById("closeStatsBtn").addEventListener("click", () => {
    statsDrawer.classList.remove("open");
    statsToggleBtn.classList.remove("active");
    setTimeout(render, 20);
  });

  const lockAppBtn = document.getElementById("lockAppBtn");
  if (lockAppBtn) {
    lockAppBtn.addEventListener("click", async () => {
      try {
        const res = await fetch("/api/logout", { method: "POST" });
        const d = await res.json().catch(() => ({}));
        if (d.pinConfigured === false) {
          showToast("No APP_PIN set — create .env with APP_PIN=your_pin and restart server");
          return;
        }
      } catch {}
      window.location.href = "/login";
    });
  }

  // Bottom ◀ / ▶ single-candle step buttons (tap = ±1 bar, hold = smooth repeat)
  function stepSingleCandle(dir) {
    if (!Array.isArray(state.candles) || !state.candles.length) return;
    if (state.replayActive) {
      const btnId = dir > 0 ? "rpStepBtn" : "rpBackBtn";
      document.getElementById(btnId)?.click();
      return;
    }
    const span = state.viewEnd - state.viewStart;
    const n = state.candles.length;
    const minS = -span * 0.25;
    const maxE = n + span * 0.25;
    let nextS = state.viewStart + dir;
    let nextE = state.viewEnd + dir;
    if (nextS < minS) { nextS = minS; nextE = nextS + span; }
    if (nextE > maxE) { nextE = maxE; nextS = nextE - span; }
    state.viewStart = nextS;
    state.viewEnd = nextE;
    render();
  }
  function bindCandleHold(el, dir) {
    if (!el) return;
    let holdTimer = null;
    let repTimer = null;
    const stop = () => {
      clearTimeout(holdTimer);
      clearInterval(repTimer);
      holdTimer = null;
      repTimer = null;
    };
    const start = (e) => {
      if (e.cancelable) e.preventDefault();
      stop();
      stepSingleCandle(dir);
      holdTimer = setTimeout(() => {
        repTimer = setInterval(() => stepSingleCandle(dir), 90);
      }, 300);
    };
    el.addEventListener("pointerdown", start);
    el.addEventListener("pointerup", stop);
    el.addEventListener("pointerleave", stop);
    el.addEventListener("pointercancel", stop);
  }
  bindCandleHold(document.getElementById("candlePrevBtn"), -1);
  bindCandleHold(document.getElementById("candleNextBtn"), +1);

  const toolbarFoldBtn = document.getElementById("toolbarFoldBtn");
  const syncFoldUi = () => {
    const hidden = document.body.classList.contains("draw-tools-hidden");
    if (toolbarFoldBtn) {
      toolbarFoldBtn.textContent = hidden ? "▶" : "◀";
      toolbarFoldBtn.title = hidden ? "Show Left Drawing Toolbar" : "Hide Left Drawing Toolbar";
    }
    setTimeout(render, 40);
  };
  try {
    if (localStorage.getItem("hnse_draw_tools_hidden") === "1") {
      document.body.classList.add("draw-tools-hidden");
    }
  } catch {}
  syncFoldUi();
  toolbarFoldBtn?.addEventListener("click", () => {
    const hidden = document.body.classList.toggle("draw-tools-hidden");
    try { localStorage.setItem("hnse_draw_tools_hidden", hidden ? "1" : "0"); } catch {}
    syncFoldUi();
  });

  const chartZenBtn = document.getElementById("chartZenBtn");
  const syncZenUi = () => {
    const isZen = document.body.classList.contains("chart-zen");
    if (chartZenBtn) {
      chartZenBtn.textContent = isZen ? "✕" : "⛶";
      chartZenBtn.title = isZen ? "Exit Full-Screen Chart (Esc)" : "Full-Screen Chart (hide everything else)";
      chartZenBtn.setAttribute("aria-label", chartZenBtn.title);
    }
    const fb = document.getElementById("fullscreenBtn");
    if (fb) {
      fb.classList.toggle("active", isZen);
      fb.textContent = isZen ? "✕ Exit Fullscreen" : "⛶ Fullscreen";
      fb.title = isZen ? "Exit Fullscreen" : "Toggle Fullscreen";
    }
    setTimeout(render, 50);
    setTimeout(render, 220);
  };
  const toggleChartZen = async (forceState) => {
    const next = typeof forceState === "boolean" ? forceState : !document.body.classList.contains("chart-zen");
    document.body.classList.toggle("chart-zen", next);
    try {
      if (next && !document.fullscreenElement && document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen().catch(() => {});
      } else if (!next && document.fullscreenElement && document.exitFullscreen) {
        await document.exitFullscreen().catch(() => {});
      }
    } catch {}
    syncZenUi();
  };
  chartZenBtn?.addEventListener("click", () => toggleChartZen());
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && document.body.classList.contains("chart-zen")) {
      toggleChartZen(false);
    }
  });

  const fullscreenBtn = document.getElementById("fullscreenBtn");
  if (fullscreenBtn) {
    fullscreenBtn.addEventListener("click", () => toggleChartZen());
    document.addEventListener("fullscreenchange", () => {
      if (!document.fullscreenElement && document.body.classList.contains("chart-zen")) {
        // Keep CSS zen mode on mobile; on desktop sync off when user exits native fullscreen via Esc
        if (window.innerWidth > 900) {
          document.body.classList.remove("chart-zen");
        }
      }
      syncZenUi();
    });
  }

  // Overlay checkboxes
  const ovMap = {
    ovEma9: "ema9",
    ovEma21: "ema21",
    ovSma50: "sma50",
    ovVwap: "vwap",
    ovBb: "bb",
    ovSupertrend: "supertrend",
    ovCpr: "cpr",
    ovOrb: "orb",
    ovSr: "sr",
    ovPatterns: "patterns",
    ovRsi: "rsi",
    ovMacd: "macd",
    ovVol: "vol",
  };
  Object.entries(ovMap).forEach(([id, key]) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener("change", (e) => {
      state.ov[key] = e.target.checked;
      if (key === "vol" && e.target.checked && !state.metaBySymbol[state.symbol]?.hasVolume) {
        showToast("Indices have Volume = 0 (real bars appear on stocks/ETFs)");
      }
      if (key === "patterns" && e.target.checked && !["1d", "1w", "1mo"].includes(state.tf)) {
        showToast("Switch Timeframe to 1D (or 1W/1Mo) to view Chart Patterns");
      }
      render();
    });
  });

  // Drawing toolbar
  document.querySelectorAll(".dt-btn[data-tool]").forEach((btn) => {
    btn.addEventListener("click", () => setTool(btn.dataset.tool));
  });

  document.getElementById("undoBtn").addEventListener("click", () => {
    const arr = getDrawings();
    if (arr.length) {
      arr.pop();
      render();
      showToast("Undid last drawing");
    }
  });

  document.getElementById("delLastBtn").addEventListener("click", () => {
    if (deleteSelectedDrawing()) return;
    const arr = getDrawings();
    if (arr.length) {
      arr.pop();
      render();
      showToast("Deleted last drawing");
    }
  });

  // Right-click drawing to delete just that drawing
  canvas.addEventListener("contextmenu", (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const { plotW, plotH } = getLayout();
    const hit = hitTestDrawing(getDrawings(), x, y, plotW, plotH);
    if (hit) {
      e.preventDefault();
      state.selectedDrawIdx = hit.index;
      deleteSelectedDrawing();
    }
  });

  document.getElementById("saveDrawingsBtn").addEventListener("click", async () => {
    try {
      const res = await fetch(`/api/drawings?symbol=${encodeURIComponent(state.symbol)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ drawings: getDrawings() }),
      });
      const data = await res.json();
      showToast(`Saved ${data.count} drawing(s) for ${state.symbol}`);
    } catch {
      showToast("Failed to save drawings");
    }
  });

  document.getElementById("clearDrawingsBtn").addEventListener("click", async () => {
    state.drawingsBySymbol[state.symbol] = [];
    state.oiPlotLevels = null;
    try {
      await fetch(`/api/drawings?symbol=${encodeURIComponent(state.symbol)}`, { method: "DELETE" });
    } catch {}
    render();
    showToast(`Cleared ${state.symbol} drawings & plotted OI levels`);
  });

  // Keyboard shortcuts matching screenshot footer
  window.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === "z") {
      e.preventDefault();
      getDrawings().pop();
      render();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && k === "s") {
      e.preventDefault();
      document.getElementById("saveDrawingsBtn")?.click();
      return;
    }
    if (k === "c" || k === "1") setTool("crosshair");
    else if (k === "m" || k === "2") setTool("range");
    else if (k === "t" || k === "3") setTool("trend");
    else if (k === "h" || k === "4") setTool("hline");
    else if (k === "r" || k === "5") setTool("rect");
    else if (k === "f" || k === "6") setTool("fib");
    else if (k === "v" || k === "7") setTool("vline");
    else if (k === "e" || k === "8") setTool("ray");
    else if (k === "l" || k === "9") setTool("position");
    else if (k === "n" || k === "0") setTool("text");
    else if (k === "p") {
      document.getElementById("psychBtn")?.click();
    } else if (k === "b") {
      const el = document.getElementById("ovBb");
      if (el) { el.checked = !el.checked; el.dispatchEvent(new Event("change")); }
    } else if (k === "s") {
      const el = document.getElementById("ovSr");
      if (el) { el.checked = !el.checked; el.dispatchEvent(new Event("change")); }
    } else if (k === "g") {
      window.location.href = "grid.html";
    } else if (k === "z") {
      getDrawings().pop();
      render();
    } else if (k === "x" || k === "delete" || k === "backspace") {
      if (!deleteSelectedDrawing()) {
        getDrawings().pop();
        render();
      }
    } else if (k === "escape") {
      setTool("crosshair");
      state.activeDrawing = null;
      statsDrawer.classList.remove("open");
      statsToggleBtn.classList.remove("active");
      render();
    } else if (k === "+" || k === "=") {
      zoomBy(0.8, 0.5);
    } else if (k === "-") {
      zoomBy(1.25, 0.5);
    } else if (e.key === "ArrowLeft") {
      const span = state.viewEnd - state.viewStart;
      state.viewStart -= span * 0.12;
      state.viewEnd -= span * 0.12;
      render();
    } else if (e.key === "ArrowRight") {
      const span = state.viewEnd - state.viewStart;
      state.viewStart += span * 0.12;
      state.viewEnd += span * 0.12;
      render();
    }
  });

  window.addEventListener("resize", render);

  // ---------- Symbol Search / On-demand HF Loader ----------
  const symModal = document.getElementById("symModal");
  const searchSymBtn = document.getElementById("searchSymBtn");
  const closeSymModalBtn = document.getElementById("closeSymModalBtn");
  const symSearchInput = document.getElementById("symSearchInput");
  const symTypeFilter = document.getElementById("symTypeFilter");
  const symModalStatus = document.getElementById("symModalStatus");
  const symResults = document.getElementById("symResults");

  let searchTimer = null;
  let fetchingSym = false;
  let kbIdx = -1;

  function highlightKbRow(nextIdx) {
    const rows = Array.from(symResults.querySelectorAll(".sym-row"));
    if (!rows.length) { kbIdx = -1; return; }
    kbIdx = Math.max(0, Math.min(rows.length - 1, nextIdx));
    rows.forEach((r, i) => r.classList.toggle("kb-active", i === kbIdx));
    rows[kbIdx].scrollIntoView({ block: "nearest" });
  }

  async function runCatalogSearch() {
    if (!symResults) return;
    const q = symSearchInput.value.trim();
    const t = symTypeFilter.value;
    symModalStatus.textContent = "Searching catalog…";
    try {
      const res = await fetch(`/api/catalog?q=${encodeURIComponent(q)}&type=${encodeURIComponent(t)}&limit=35`);
      const data = await res.json();
      const rows = data.results || [];
      symModalStatus.textContent = `Showing ${rows.length} of ${data.total.toLocaleString()} NSE symbols (↑/↓ arrows + Enter to select)`;
      if (!rows.length) {
        symResults.innerHTML = `<div class="sym-row-sub" style="padding:12px">No matching symbols found.</div>`;
        kbIdx = -1;
        return;
      }
      const PROTECTED_INDICES = new Set(["SENSEX", "NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"]);
      symResults.innerHTML = rows
        .map(
          (r) => `
          <div class="sym-row" data-sym="${r.symbol}" data-loaded="${r.loaded ? "1" : "0"}" data-type="${r.type}">
            <div class="sym-row-main">
              <div class="sym-row-title">${r.symbol} <span style="color:#64748b;font-weight:500">(${r.type || "EQ"})</span></div>
              <div class="sym-row-sub">${r.name} • ${r.minDate || "—"} → ${r.maxDate || "—"}</div>
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
              ${r.loaded && !PROTECTED_INDICES.has(r.symbol) ? `<button type="button" class="sym-del-btn" data-del-sym="${r.symbol}" title="Delete ${r.symbol} local DB to free disk space" style="background:rgba(239,68,68,0.14);border:1px solid rgba(248,113,113,0.45);color:#f87171;border-radius:6px;padding:3px 7px;font-size:11px;font-weight:600;cursor:pointer;">🗑 Delete</button>` : ""}
              <span class="sym-badge ${r.loaded ? "loaded" : "remote"}">${r.loaded ? "Loaded" : "Fetch HF"}</span>
            </div>
          </div>`
        )
        .join("");
      highlightKbRow(0);
    } catch (e) {
      symModalStatus.textContent = "Failed to search catalog.";
    }
  }

  async function selectOrFetchSymbol(sym) {
    if (fetchingSym) return;
    if (state.metaBySymbol[sym]) {
      const isStock = Boolean(state.metaBySymbol[sym].hasVolume);
      activeGroup = isStock ? "stocks" : "indices";
      if (groupSelect) {
        groupSelect.querySelectorAll("[data-group]").forEach((b) =>
          b.classList.toggle("active", b.dataset.group === activeGroup)
        );
      }
      state.symbol = sym;
      renderSymbolSwitcher();
      applyDateBounds();
      symModal.hidden = true;
      await loadDrawings(sym);
      await loadData(true);
      plotOiForCurrentDate("", true);
      return;
    }

    fetchingSym = true;
    const progressWrap = document.getElementById("symProgressWrap");
    if (progressWrap) progressWrap.hidden = false;

    // Highlight active row & disable clicking other rows while fetching
    symResults.querySelectorAll(".sym-row").forEach((el) => {
      if (el.dataset.sym === sym) {
        el.classList.add("active-fetch");
        const b = el.querySelector(".sym-badge");
        if (b) { b.className = "sym-badge loading"; b.textContent = "Downloading…"; }
      } else {
        el.classList.add("busy");
      }
    });

    const t0 = Date.now();
    const updateStatus = () => {
      const sec = Math.floor((Date.now() - t0) / 1000);
      symModalStatus.textContent = `Downloading & indexing ${sym} from Hugging Face… (${sec}s elapsed — cached locally after)`;
    };
    updateStatus();
    const elapsedTimer = setInterval(updateStatus, 500);

    try {
      const res = await fetch(`/api/fetch?symbol=${encodeURIComponent(sym)}`, { method: "POST" });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      await loadSymbolsMeta();
      const meta = state.metaBySymbol[sym];
      activeGroup = meta?.hasVolume ? "stocks" : "indices";
      if (groupSelect) {
        groupSelect.querySelectorAll("[data-group]").forEach((b) =>
          b.classList.toggle("active", b.dataset.group === activeGroup)
        );
      }
      state.symbol = sym;
      renderSymbolSwitcher();
      applyDateBounds();
      symModal.hidden = true;
      await loadDrawings(sym);
      await loadData(true);
      plotOiForCurrentDate("", true);
      showToast(`Loaded ${sym} (${meta?.tradingDays || ""} days)`);
    } catch (e) {
      symModalStatus.textContent = `Error fetching ${sym}: ${e.message}`;
    } finally {
      clearInterval(elapsedTimer);
      if (progressWrap) progressWrap.hidden = true;
      symResults.querySelectorAll(".sym-row").forEach((el) => {
        el.classList.remove("busy", "active-fetch");
      });
      fetchingSym = false;
    }
  }

  if (searchSymBtn && symModal) {
    const openSearch = () => {
      symModal.hidden = false;
      symSearchInput.focus();
      symSearchInput.select();
      runCatalogSearch();
    };
    searchSymBtn.addEventListener("click", openSearch);
    window.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        openSearch();
      } else if (e.key === "/" && e.target.tagName !== "INPUT" && e.target.tagName !== "SELECT") {
        e.preventDefault();
        openSearch();
      } else if (e.key === "Escape" && !symModal.hidden) {
        symModal.hidden = true;
      }
    });
    closeSymModalBtn.addEventListener("click", () => { symModal.hidden = true; });
    symModal.addEventListener("click", (e) => {
      if (e.target === symModal) symModal.hidden = true;
    });
    symSearchInput.addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(runCatalogSearch, 180);
    });
    symSearchInput.addEventListener("keydown", (e) => {
      const rows = symResults.querySelectorAll(".sym-row");
      if (e.key === "ArrowDown") {
        e.preventDefault();
        highlightKbRow(kbIdx + 1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        highlightKbRow(kbIdx - 1);
      } else if (e.key === "Enter" && rows.length) {
        e.preventDefault();
        const target = rows[kbIdx >= 0 ? kbIdx : 0];
        if (target) selectOrFetchSymbol(target.dataset.sym);
      }
    });
    symTypeFilter.addEventListener("change", runCatalogSearch);
    symResults.addEventListener("click", async (e) => {
      const delBtn = e.target.closest("[data-del-sym]");
      if (delBtn) {
        e.stopPropagation();
        const delSym = delBtn.dataset.delSym;
        if (!delSym) return;
        if (!confirm(`Delete ${delSym} stored data to free disk space?`)) return;
        delBtn.disabled = true;
        delBtn.textContent = "Deleting…";
        try {
          const r = await fetch(`/api/symbol?symbol=${encodeURIComponent(delSym)}`, { method: "DELETE" });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || !j.ok) throw new Error(j.error || `HTTP ${r.status}`);
          delete state.metaBySymbol[delSym];
          if (state.symbol === delSym) {
            state.symbol = "SENSEX";
            renderSymbolSwitcher();
            await loadDrawings("SENSEX");
            await loadData(true);
          } else {
            renderSymbolSwitcher();
          }
          showToast(`Deleted ${delSym} (freed ${j.freedMb ?? 0} MB)`);
          runCatalogSearch();
        } catch (err) {
          showToast(`Delete failed: ${err.message}`);
          delBtn.disabled = false;
          delBtn.textContent = "🗑 Delete";
        }
        return;
      }
      const row = e.target.closest(".sym-row");
      if (row) selectOrFetchSymbol(row.dataset.sym);
    });
  }

  // ---------- 1-Click Check & Update Data ----------
  const updateDataBtn = document.getElementById("updateDataBtn");
  const updateModal = document.getElementById("updateModal");
  const closeUpdateModalBtn = document.getElementById("closeUpdateModalBtn");
  const updateModalStatus = document.getElementById("updateModalStatus");
  const updateProgressWrap = document.getElementById("updateProgressWrap");
  const updateResults = document.getElementById("updateResults");
  const recheckUpdatesBtn = document.getElementById("recheckUpdatesBtn");
  const runUpdateBtn = document.getElementById("runUpdateBtn");
  let outdatedSymbols = [];
  let updatingData = false;

  async function checkForUpdates() {
    if (!updateResults) return;
    updateProgressWrap.hidden = false;
    runUpdateBtn.disabled = true;
    recheckUpdatesBtn.disabled = true;
    updateModalStatus.textContent = "Checking Hugging Face for newer dates…";
    try {
      const res = await fetch("/api/check-updates");
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      const list = data.symbols || [];
      outdatedSymbols = list.filter((s) => s.outdated).map((s) => s.symbol);
      updateModalStatus.textContent = data.outdatedCount
        ? `${data.outdatedCount} symbol(s) have newer data (latest remote: ${data.latestRemoteDate}).`
        : `All ${list.length} local symbols are up to date through ${data.latestRemoteDate}.`;
      updateResults.innerHTML = list
        .map(
          (s) => `
          <div class="sym-row" style="cursor:default">
            <div class="sym-row-main">
              <div class="sym-row-title">${s.label} <span style="color:#64748b;font-weight:500">(${s.symbol})</span></div>
              <div class="sym-row-sub">Local: ${s.localMax || "—"} → Remote: ${s.remoteMax || "—"}</div>
            </div>
            <span class="sym-badge ${s.outdated ? "remote" : "loaded"}">${s.outdated ? "New Data" : "Up to Date"}</span>
          </div>`
        )
        .join("");
      runUpdateBtn.disabled = outdatedSymbols.length === 0;
      runUpdateBtn.textContent = outdatedSymbols.length ? `Update ${outdatedSymbols.length} Outdated` : "All Up to Date";
    } catch (e) {
      updateModalStatus.textContent = `Check failed: ${e.message}`;
    } finally {
      updateProgressWrap.hidden = true;
      recheckUpdatesBtn.disabled = false;
    }
  }

  async function runDataUpdate() {
    if (updatingData || !outdatedSymbols.length) return;
    updatingData = true;
    updateProgressWrap.hidden = false;
    runUpdateBtn.disabled = true;
    recheckUpdatesBtn.disabled = true;
    const t0 = Date.now();
    const syms = [...outdatedSymbols];
    const tick = () => {
      const sec = Math.floor((Date.now() - t0) / 1000);
      updateModalStatus.textContent = `Updating ${syms.join(", ")} from Hugging Face… (${sec}s elapsed)`;
    };
    tick();
    const timer = setInterval(tick, 500);
    try {
      const res = await fetch(`/api/update-data?symbols=${encodeURIComponent(syms.join(","))}`, { method: "POST" });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      await loadSymbolsMeta();
      await loadData(true);
      showToast(`Updated ${data.updated.length} symbol(s)`);
      await checkForUpdates();
    } catch (e) {
      updateModalStatus.textContent = `Update failed: ${e.message}`;
    } finally {
      clearInterval(timer);
      updateProgressWrap.hidden = true;
      recheckUpdatesBtn.disabled = false;
      updatingData = false;
    }
  }

  if (updateDataBtn && updateModal) {
    updateDataBtn.addEventListener("click", () => {
      updateModal.hidden = false;
      checkForUpdates();
    });
    closeUpdateModalBtn.addEventListener("click", () => { if (!updatingData) updateModal.hidden = true; });
    updateModal.addEventListener("click", (e) => {
      if (e.target === updateModal && !updatingData) updateModal.hidden = true;
    });
    recheckUpdatesBtn.addEventListener("click", checkForUpdates);
    runUpdateBtn.addEventListener("click", runDataUpdate);
  }

  // Sync Latest (yfinance) button inside Update modal
  const syncYfBtn = document.getElementById("syncYfBtn");
  if (syncYfBtn) {
    syncYfBtn.addEventListener("click", async () => {
      if (updatingData) return;
      updatingData = true;
      updateProgressWrap.hidden = false;
      syncYfBtn.disabled = true;
      runUpdateBtn.disabled = true;
      recheckUpdatesBtn.disabled = true;
      const t0 = Date.now();
      const tick = () => {
        const sec = Math.floor((Date.now() - t0) / 1000);
        updateModalStatus.textContent = `Syncing all loaded symbols from Yahoo Finance (yfinance)… (${sec}s elapsed)`;
      };
      tick();
      const timer = setInterval(tick, 500);
      try {
        const res = await fetch("/api/sync-yf", { method: "POST" });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
        await loadSymbolsMeta();
        await loadData(true);
        updateModalStatus.textContent = "All local databases synced with latest yfinance data!";
        showToast("Synced latest data from yfinance");
      } catch (e) {
        updateModalStatus.textContent = `yfinance sync failed: ${e.message}`;
      } finally {
        clearInterval(timer);
        updateProgressWrap.hidden = true;
        syncYfBtn.disabled = false;
        recheckUpdatesBtn.disabled = false;
        updatingData = false;
      }
    });
  }

  // Smart Live Quote & Live Candle overlay (polls /api/live every 15s when enabled)
  const liveToggleBtn = document.getElementById("liveToggleBtn");
  let liveOn = false;
  let liveTimer = null;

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

  function setLiveMode(on, notify = true) {
    if (!liveToggleBtn) return;
    liveOn = Boolean(on);
    if (liveTimer) {
      clearInterval(liveTimer);
      liveTimer = null;
    }
    if (liveOn) {
      liveToggleBtn.classList.remove("closed");
      liveToggleBtn.classList.add("on");
      liveToggleBtn.textContent = "● Live…";
      pollLiveQuote();
      liveTimer = setInterval(pollLiveQuote, 3000);
      if (notify) showToast("Live quote polling ON (3s via yfinance)");
    } else {
      liveToggleBtn.classList.remove("on", "closed");
      liveToggleBtn.textContent = "● Live: OFF";
      if (notify) showToast("Live quote polling OFF");
    }
  }

  let liveInFlight = false;
  async function pollLiveQuote(forceOnce = false) {
    if ((!liveOn && !forceOnce) || document.hidden || liveInFlight) return;
    if (state.endDate && endDateInput?.max && state.endDate < endDateInput.max) return;
    liveInFlight = true;
    const reqSym = state.symbol;
    try {
      const res = await fetch(`/api/live?symbol=${encodeURIComponent(reqSym)}`);
      const d = await res.json();
      if (!res.ok || !d.ok) return;
      // Guard against async race if user switched symbols while request was in flight
      if (reqSym !== state.symbol || (d.symbol && d.symbol !== state.symbol)) return;

      liveToggleBtn.classList.toggle("on", Boolean(d.marketOpen));
      liveToggleBtn.classList.toggle("closed", !d.marketOpen);
      liveToggleBtn.textContent = d.marketOpen ? "● LIVE" : "● Closed";

      // Don't overwrite historical backtest header prices/candles with today's live quote
      if (state.candles.length) {
        const lastHist = state.candles[state.candles.length - 1];
        const gapDaysHist = (Date.parse(d.date) - Date.parse(lastHist.date)) / 86400000;
        if (gapDaysHist > 10) return;
      }

      // Update header price & change
      if (d.prevClose != null) {
        state.prevClose = d.prevClose;
        if (prevCloseVal) prevCloseVal.textContent = fmtINR(d.prevClose);
      }
      lastPriceVal.textContent = fmtINR(d.close);
      if (window.HNSE_CHECK_ALERTS) window.HNSE_CHECK_ALERTS(state.symbol, d.close);
      if (d.change != null && d.changePct != null) {
        const sign = d.change >= 0 ? "+" : "";
        changeVal.textContent = `${sign}${fmtNum(d.change)} (${sign}${d.changePct.toFixed(2)}%)`;
        changeVal.className = `chg-pill ${d.change >= 0 ? "up" : "down"}`;
      }

      // Never overwrite or merge live ticks when user is inspecting a historical End Date
      const maxD = endDateInput?.max || "";
      if (state.endDate && maxD && state.endDate < maxD) {
        return;
      }

      // Smartly merge & aggregate today's live bars into the active timeframe (no gaps or 1m-in-5m mismatch)
      if (state.candles.length) {
        const last = state.candles[state.candles.length - 1];
        const gapDays = (Date.parse(d.date) - Date.parse(last.date)) / 86400000;
        if (d.date >= last.date && gapDays <= 10) {
          if (d.date > (state.sessionDate || "")) {
            state.sessionDate = d.date;
            if (endDateInput) {
              if (!endDateInput.max || d.date > endDateInput.max) endDateInput.max = d.date;
              endDateInput.value = d.date;
            }
            if (headerPill) {
              const kind = state.symbol === "SENSEX" || state.symbol.includes("NIFTY") ? "Index" : "Stock";
              headerPill.textContent = `${state.name || state.symbol} ${kind} • ${d.date}`;
            }
          }
          const tfStepMap = { "1m": 1, "5m": 5, "15m": 15, "30m": 30, "1h": 60 };
          const stepMin = tfStepMap[state.tf];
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
                aggMap.set(bTs, {
                  ts: bTs,
                  date: b.date,
                  time: bTime,
                  open: b.open,
                  high: b.high,
                  low: b.low,
                  close: b.close,
                  volume: b.volume || 0,
                });
              } else {
                if (b.high > cur.high) cur.high = b.high;
                if (b.low < cur.low) cur.low = b.low;
                cur.close = b.close;
                cur.volume += b.volume || 0;
              }
            }
            const aggBars = Array.from(aggMap.values()).sort((a, b) => a.ts.localeCompare(b.ts));
            const idxByTs = new Map(state.candles.map((c, i) => [c.ts, i]));
            let added = 0;
            for (const ab of aggBars) {
              const exIdx = idxByTs.get(ab.ts);
              if (exIdx != null) {
                state.candles[exIdx] = ab;
              } else if (ab.ts > state.candles[state.candles.length - 1].ts) {
                idxByTs.set(ab.ts, state.candles.length);
                state.candles.push(ab);
                added += 1;
              }
            }
            if (added > 0) state.viewEnd += added;
          } else if (state.tf === "1d" && d.date === last.date) {
            last.close = d.close;
            if (d.high > last.high) last.high = d.high;
            if (d.low < last.low) last.low = d.low;
            last.volume = Math.max(last.volume || 0, d.volume || 0);
          }
          recomputeIndicators();
          render();
        }
      }
    } catch {}
    finally {
      liveInFlight = false;
    }
  }

  if (liveToggleBtn) {
    liveToggleBtn.addEventListener("click", () => setLiveMode(!liveOn, true));
  }

  // Clean bridge for modular Pro features (Watchlist, Bar Replay, Layouts, Backtest, Screenshot, Alerts)
  window.HNSE_CHART = {
    state,
    canvas,
    render,
    resetView,
    recomputeIndicators,
    showToast,
    ovMap,
    syncToolbarActive,
    loadData,
    switchSymbol: async (sym) => {
      if (!sym) return;
      state.symbol = sym;
      applyDateBounds();
      await loadDrawings(sym);
      await loadData(true);
      plotOiForCurrentDate("", true);
    },
    getSymbols: () => allSymbolsList,
  };

  // Boot (supports deep-link query params from Screener: /?symbol=TCS&tf=5m&date=2026-12-22)
  (async () => {
    await loadSymbolsMeta();
    const urlParams = new URLSearchParams(window.location.search);
    const reqSym = (urlParams.get("symbol") || "").trim().toUpperCase();
    const reqTf = (urlParams.get("tf") || "").trim().toLowerCase();
    const reqDate = (urlParams.get("date") || "").trim();
    if (reqTf && ["1m", "5m", "15m", "30m", "1h", "1d", "1w", "1mo"].includes(reqTf)) {
      state.tf = reqTf;
      if (tfSelect) tfSelect.value = reqTf;
    }
    if (reqSym) {
      const exists = allSymbolsList.some((m) => m.symbol.toUpperCase() === reqSym);
      if (exists) {
        state.symbol = reqSym;
      } else {
        showToast(`Fetching ${reqSym} into full chart…`);
        try {
          const fr = await fetch(`/api/fetch?symbol=${encodeURIComponent(reqSym)}`, { method: "POST" });
          const fd = await fr.json();
          if (fr.ok && fd.ok) {
            await loadSymbolsMeta();
            state.symbol = reqSym;
          } else {
            showToast(fd.error || `${reqSym} not found in catalog`);
          }
        } catch {
          showToast(`Could not fetch ${reqSym}`);
        }
      }
      applyDateBounds();
    }
    if (reqDate && /^\d{4}-\d{2}-\d{2}$/.test(reqDate)) {
      state.endDate = reqDate;
      if (endDateInput) endDateInput.value = reqDate;
    }
    const oiPlot = [];
    const pCe = Number(urlParams.get("ceRes") || 0);
    const pPe = Number(urlParams.get("peSup") || 0);
    const pBSup = Number(urlParams.get("bSup") || 0);
    const pBRes = Number(urlParams.get("bRes") || 0);
    const pMp = Number(urlParams.get("maxPain") || 0);
    const p925 = Number(urlParams.get("r925") || 0);
    if (pCe > 0) oiPlot.push({ label: "CE Res", price: pCe, color: "#ef4444", bg: "#dc2626", dash: [7, 4], width: 1.8 });
    if (pPe > 0) oiPlot.push({ label: "PE Sup", price: pPe, color: "#22c55e", bg: "#16a34a", dash: [7, 4], width: 1.8 });
    if (pBSup > 0) oiPlot.push({ label: "Broken Sup (Trap PE)", price: pBSup, color: "#f59e0b", bg: "#d97706", dash: [5, 3], width: 1.8 });
    if (pBRes > 0) oiPlot.push({ label: "Broken Res (Trap CE)", price: pBRes, color: "#f59e0b", bg: "#d97706", dash: [5, 3], width: 1.8 });
    if (pMp > 0) oiPlot.push({ label: "Max Pain", price: pMp, color: "#a855f7", bg: "#9333ea", dash: [3, 3], width: 1.5 });
    if (p925 > 0) {
      const slPct = getStrategySlPct();
      const slLbl = slPct.toFixed(2);
      const slPts = +(p925 * (slPct / 100)).toFixed(1);
      oiPlot.push({ label: "Strategy Level", price: p925, color: "#38bdf8", bg: "#0284c7", dash: [], width: 2.0 });
      oiPlot.push({ label: `SL +${slLbl}% (+${slPts} pts)`, price: +(p925 + slPts).toFixed(1), color: "rgba(248,113,113,0.95)", bg: "#dc2626", dash: [4, 4], width: 1.5 });
      oiPlot.push({ label: `SL -${slLbl}% (-${slPts} pts)`, price: +(p925 - slPts).toFixed(1), color: "rgba(248,113,113,0.95)", bg: "#dc2626", dash: [4, 4], width: 1.5 });
    }
    if (oiPlot.length) state.oiPlotLevels = oiPlot;
    await loadDrawings(state.symbol);
    await loadData(true);
    plotOiForCurrentDate(state.sessionDate || state.endDate || "", true);
    // Auto-enable Plot OI (OI levels + Strategy Level + PDH/PDL/PDC + Psych Levels) on load
    if (!state.oiPlotLevels || !state.oiPlotLevels.length) {
      plotOiForCurrentDate("", true);
    }
    if (isMarketTimeIST()) {
      setLiveMode(true, false);
    } else {
      // After market close: do a one-time fetch so today's full session (09:15–15:30) is shown
      pollLiveQuote(true);
    }

    // Embedded What-If mode: let clicks on the full interactive chart pick Entry/Exit candles
    if (urlParams.get("whatif") === "1" && window.parent && window.parent !== window) {
      let wiDownX = 0, wiDownY = 0;
      canvas.addEventListener("mousedown", (ev) => { wiDownX = ev.clientX; wiDownY = ev.clientY; });
      canvas.addEventListener("click", (ev) => {
        if (state.tool !== "crosshair") return;
        if (Math.hypot(ev.clientX - wiDownX, ev.clientY - wiDownY) > 5) return;
        const rect = canvas.getBoundingClientRect();
        const { plotW } = getLayout();
        const x = ev.clientX - rect.left;
        if (x < MARGIN.left || x > MARGIN.left + plotW || !state.candles.length) return;
        const frac = (x - MARGIN.left) / Math.max(1, plotW);
        const idx = Math.max(0, Math.min(state.candles.length - 1, Math.round(state.viewStart + frac * (state.viewEnd - state.viewStart))));
        const bar = state.candles[idx];
        if (bar) {
          window.parent.postMessage({ type: "hnse_whatif_pick", date: bar.date, time: bar.time, close: bar.close }, "*");
        }
      });
      window.addEventListener("message", (ev) => {
        const d = ev.data;
        if (!d || d.type !== "hnse_whatif_markers") return;
        state.whatIfMarkers = { entry: d.entry || null, exit: d.exit || null };
        render();
      });
      window.parent.postMessage({ type: "hnse_whatif_ready" }, "*");
    }
  })();
})();
