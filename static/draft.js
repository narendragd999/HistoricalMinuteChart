(() => {
  const LOT_SIZES = {
    NIFTY: 65,
    BANKNIFTY: 30,
    FINNIFTY: 65,
    MIDCPNIFTY: 120,
    SENSEX: 20,
  };
  const LS_KEY = "hnse_draft_portfolios_v1";

  let appState = {
    activeStrategyId: null,
    selectedStrategyIds: [],
    activeSymbol: "NIFTY",
    activeExpiry: "",
    showClosed: true,
    strategies: [],
  };

  // Live option chains cached by "SYMBOL|EXPIRY" -> { spot, dayChange, dayChangePct, expiry, expiries, atmStrike, timestamp, rows, map }
  const chains = new Map();
  const prevLtpMap = new Map(); // legId -> last ltp (for flash animation)
  let pollTimer = null;
  let pollInFlight = false;
  let editingLegId = null;
  let omSide = "BUY";
  let lastPayoffHoverSpot = null;

  const $ = (id) => document.getElementById(id);

  const fmtINR = (n, decimals = 0) => {
    const v = Number(n || 0);
    const sign = v < 0 ? "-" : "";
    return `${sign}₹${Math.abs(v).toLocaleString("en-IN", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
  };
  const fmtSigned = (n, decimals = 0) => {
    const v = Number(n || 0);
    const sign = v > 0 ? "+" : v < 0 ? "-" : "";
    return `${sign}₹${Math.abs(v).toLocaleString("en-IN", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
  };
  const fmtNum = (n, d = 2) => Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: d, maximumFractionDigits: d });
  const fmtShortExp = (iso) => {
    if (!iso || iso.length < 10) return iso || "";
    const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    const d = iso.slice(8, 10);
    const m = months[Number(iso.slice(5, 7)) - 1] || iso.slice(5, 7);
    return `${Number(d)} ${m}`;
  };
  const uid = () => `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const nowStr = () => new Date().toLocaleTimeString("en-IN", { hour12: false });

  let toastTimer = null;
  function showToast(msg) {
    const el = $("dpToast");
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2200);
  }

  // ---------- Black-Scholes helpers (for T+0 payoff & Greeks) ----------
  function normCdf(x) {
    const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
    const sign = x < 0 ? -1 : 1;
    const t = 1 / (1 + p * Math.abs(x) / Math.SQRT2);
    const y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-x * x / 2);
    return 0.5 * (1 + sign * y);
  }
  function normPdf(x) {
    return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
  }
  function yearsToExpiry(expIso) {
    if (!expIso) return 1 / 365;
    const t = Date.parse(`${expIso}T15:30:00+05:30`);
    if (isNaN(t)) return 1 / 365;
    return Math.max(1 / (365 * 24 * 60), (t - Date.now()) / (365 * 86400 * 1000));
  }
  function bsPrice(S, K, T, sigma, type) {
    if (type === "FUT") return S;
    if (T <= 1e-6 || sigma <= 0.001) return type === "CE" ? Math.max(0, S - K) : Math.max(0, K - S);
    const r = 0.065;
    const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * Math.sqrt(T));
    const d2 = d1 - sigma * Math.sqrt(T);
    if (type === "CE") return S * normCdf(d1) - K * Math.exp(-r * T) * normCdf(d2);
    return K * Math.exp(-r * T) * normCdf(-d2) - S * normCdf(-d1);
  }
  function bsGreeks(S, K, T, sigma, type) {
    if (type === "FUT") return { delta: 1, gamma: 0, theta: 0, vega: 0 };
    if (T <= 1e-6 || sigma <= 0.001 || S <= 0 || K <= 0) {
      const itm = type === "CE" ? S > K : S < K;
      return { delta: itm ? (type === "CE" ? 1 : -1) : 0, gamma: 0, theta: 0, vega: 0 };
    }
    const r = 0.065;
    const sqT = Math.sqrt(T);
    const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqT);
    const d2 = d1 - sigma * sqT;
    const pdf = normPdf(d1);
    const delta = type === "CE" ? normCdf(d1) : normCdf(d1) - 1;
    const gamma = pdf / (S * sigma * sqT);
    const thetaYear = type === "CE"
      ? (-(S * pdf * sigma) / (2 * sqT) - r * K * Math.exp(-r * T) * normCdf(d2))
      : (-(S * pdf * sigma) / (2 * sqT) + r * K * Math.exp(-r * T) * normCdf(-d2));
    const vega = (S * pdf * sqT) / 100; // per 1% IV
    return { delta, gamma, theta: thetaYear / 365, vega };
  }

  // ---------- Persistence (localStorage + server JSON) ----------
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
    }, 350);
  }

  function makeDefaultStrategy(sym = "NIFTY") {
    const id = uid();
    return {
      id,
      name: `My Strategy - ${sym}`,
      symbol: sym,
      notes: "",
      legs: [],
      orders: [],
      createdAt: new Date().toISOString(),
    };
  }

  async function loadState() {
    let loaded = null;
    try {
      const r = await fetch("/api/draft/state");
      const j = await r.json();
      if (j.ok && j.state && Array.isArray(j.state.strategies) && j.state.strategies.length) {
        loaded = j.state;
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
    if (loaded) {
      appState = Object.assign(appState, loaded);
    } else {
      const s = makeDefaultStrategy("NIFTY");
      appState.strategies = [s];
      appState.activeStrategyId = s.id;
      appState.selectedStrategyIds = [s.id];
      appState.activeSymbol = "NIFTY";
    }
    if (!appState.activeStrategyId || !getActiveStrat()) {
      appState.activeStrategyId = appState.strategies[0].id;
    }
    if (!Array.isArray(appState.selectedStrategyIds) || !appState.selectedStrategyIds.length) {
      appState.selectedStrategyIds = [appState.activeStrategyId];
    }
    $("showClosedChk").checked = appState.showClosed !== false;
  }

  function getActiveStrat() {
    return appState.strategies.find((s) => s.id === appState.activeStrategyId) || null;
  }

  // ---------- Live Chain Fetching ----------
  function chainKey(sym, exp) { return `${sym}|${exp || "nearest"}`; }

  async function fetchChain(sym, exp = "", force = false) {
    const qs = new URLSearchParams({ symbol: sym });
    if (exp) qs.set("expiry", exp);
    if (force) qs.set("force", "1");
    const r = await fetch(`/api/draft/chain?${qs.toString()}`);
    const d = await r.json();
    if (!d.ok) return null;
    const rowMap = new Map();
    for (const row of (d.rows || [])) rowMap.set(Number(row.strike), row);
    d.map = rowMap;
    chains.set(chainKey(sym, d.expiry), d);
    if (!exp) chains.set(chainKey(sym, ""), d);
    return d;
  }

  function getLegQuote(leg) {
    const exact = chains.get(chainKey(leg.symbol, leg.expiry));
    const ch = exact || chains.get(chainKey(leg.symbol, ""));
    if (!ch) return { ltp: leg.lastLtp ?? leg.avg, iv: leg.lastIv ?? 14, spot: 0 };
    if (leg.type === "FUT") return { ltp: ch.spot || leg.avg, iv: 0, spot: ch.spot || 0 };
    const row = ch.map.get(Number(leg.strike));
    if (!row) return { ltp: leg.lastLtp ?? leg.avg, iv: leg.lastIv ?? 14, spot: ch.spot || 0 };
    const ltp = leg.type === "CE" ? Number(row.ceLtp || 0) : Number(row.peLtp || 0);
    const iv = leg.type === "CE" ? Number(row.ceIv || 0) : Number(row.peIv || 0);
    if (ltp > 0) leg.lastLtp = ltp;
    if (iv > 0) leg.lastIv = iv;
    return { ltp: ltp > 0 ? ltp : (leg.lastLtp ?? leg.avg), iv: iv > 0 ? iv : (leg.lastIv ?? 14), spot: ch.spot || 0 };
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
    for (const leg of (strat.legs || [])) {
      const p = legPnl(leg);
      total += p.total;
      unbooked += p.unbooked;
      booked += p.booked;
      if (leg.openQty !== 0) {
        openCount++;
        const ch = chains.get(chainKey(leg.symbol, leg.expiry)) || chains.get(chainKey(leg.symbol, ""));
        const S = ch ? ch.spot : p.spot;
        if (S > 0) {
          const g = bsGreeks(S, Number(leg.strike), yearsToExpiry(leg.expiry), Math.max(0.05, (p.iv || 14) / 100), leg.type);
          netDelta += g.delta * leg.openQty;
          netTheta += g.theta * leg.openQty;
          netGamma += g.gamma * leg.openQty;
          netVega += g.vega * leg.openQty;
        }
      }
    }
    return { total, unbooked, booked, openCount, totalLegs: (strat.legs || []).length, netDelta, netTheta, netGamma, netVega };
  }

  // ---------- Rendering ----------
  function renderSidebar() {
    const selSet = new Set(appState.selectedStrategyIds);
    let gTot = 0, gUnb = 0, gBk = 0, gTheta = 0;
    for (const s of appState.strategies) {
      if (selSet.has(s.id)) {
        const sm = strategySummary(s);
        gTot += sm.total; gUnb += sm.unbooked; gBk += sm.booked; gTheta += sm.netTheta;
      }
    }
    $("selCountLabel").textContent = `${selSet.size} of ${appState.strategies.length} Strateg${appState.strategies.length === 1 ? "y" : "ies"}`;
    const setColored = (el, val) => {
      el.textContent = fmtSigned(val, 0);
      el.classList.toggle("up", val > 0.01);
      el.classList.toggle("down", val < -0.01);
    };
    setColored($("sideTotalPnl"), gTot);
    setColored($("sideUnbookedPnl"), gUnb);
    setColored($("sideBookedPnl"), gBk);
    $("sideDecay").textContent = fmtSigned(gTheta, 0);
    $("selectAllStratChk").checked = selSet.size === appState.strategies.length && appState.strategies.length > 0;

    $("stratList").innerHTML = appState.strategies.map((s) => {
      const sm = strategySummary(s);
      const isAct = s.id === appState.activeStrategyId;
      const cls = sm.total > 0.01 ? "up" : sm.total < -0.01 ? "down" : "";
      return `
        <div class="dp-strat-item ${isAct ? "active" : ""}" data-id="${s.id}">
          <input type="checkbox" class="si-chk" data-id="${s.id}" ${selSet.has(s.id) ? "checked" : ""} />
          <div class="dp-si-info">
            <div class="dp-si-name">${escapeHtml(s.name)}</div>
            <div class="dp-si-meta">${sm.openCount} of ${sm.totalLegs} positions</div>
          </div>
          <div class="dp-si-pnl ${cls}">${fmtSigned(sm.total, 0)}</div>
        </div>
      `;
    }).join("");

    document.querySelectorAll(".dp-strat-item").forEach((el) => {
      el.addEventListener("click", (e) => {
        if (e.target.classList.contains("si-chk")) return;
        appState.activeStrategyId = el.dataset.id;
        const st = getActiveStrat();
        if (st && st.symbol) appState.activeSymbol = st.symbol;
        $("dpSidebar").classList.remove("open");
        saveState();
        renderAll();
        refreshVisibleChains(false);
      });
    });
    document.querySelectorAll(".si-chk").forEach((cb) => {
      cb.addEventListener("change", (e) => {
        e.stopPropagation();
        const id = cb.dataset.id;
        const s = new Set(appState.selectedStrategyIds);
        if (cb.checked) s.add(id); else s.delete(id);
        appState.selectedStrategyIds = Array.from(s);
        saveState();
        renderSidebar();
      });
    });
  }

  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function renderMetricsBar(strat, sm) {
    const sym = appState.activeSymbol;
    document.querySelectorAll("#symPills .dp-pill").forEach((b) => {
      b.classList.toggle("active", b.dataset.sym === sym);
    });
    const ch = chains.get(chainKey(sym, appState.activeExpiry)) || chains.get(chainKey(sym, ""));
    $("spotSymLabel").textContent = sym;
    if (ch && ch.spot) {
      $("spotPriceLabel").textContent = fmtNum(ch.spot, 2);
      const sg = ch.dayChangePct >= 0 ? "+" : "";
      $("spotChgLabel").textContent = `${sg}${ch.dayChangePct.toFixed(2)}%`;
      $("spotChgLabel").className = `dp-chg ${ch.dayChangePct >= 0 ? "up" : "down"}`;
      const sel = $("expirySelect");
      const exps = ch.expiries || [];
      if (exps.length && sel.dataset.sym !== `${sym}:${exps.join(",")}`) {
        sel.innerHTML = exps.map((e) => `<option value="${e}">${fmtShortExp(e)} (${e})</option>`).join("");
        sel.dataset.sym = `${sym}:${exps.join(",")}`;
      }
      if (!appState.activeExpiry || !exps.includes(appState.activeExpiry)) {
        appState.activeExpiry = ch.expiry || exps[0] || "";
      }
      sel.value = appState.activeExpiry;
    }

    // Payoff metrics (computed for active strategy open legs of active symbol)
    const openLegs = (strat?.legs || []).filter((l) => l.openQty !== 0 && l.symbol === sym);
    const spot = ch?.spot || 0;
    if (openLegs.length && spot > 0) {
      const lo = spot * 0.85, hi = spot * 1.15;
      const steps = 300;
      let maxP = -Infinity, minP = Infinity;
      const pts = [];
      for (let i = 0; i <= steps; i++) {
        const s = lo + (hi - lo) * (i / steps);
        let pnl = 0;
        for (const l of openLegs) {
          const expV = l.type === "FUT" ? s : (l.type === "CE" ? Math.max(0, s - l.strike) : Math.max(0, l.strike - s));
          pnl += (expV - l.avg) * l.openQty;
        }
        pts.push({ s, pnl });
        if (pnl > maxP) maxP = pnl;
        if (pnl < minP) minP = pnl;
      }
      // Check unlimited tails
      const slopeHi = (pts[steps].pnl - pts[steps - 5].pnl);
      const slopeLo = (pts[0].pnl - pts[5].pnl);
      const bes = [];
      for (let i = 1; i < pts.length; i++) {
        if ((pts[i - 1].pnl <= 0 && pts[i].pnl >= 0) || (pts[i - 1].pnl >= 0 && pts[i].pnl <= 0)) {
          const frac = Math.abs(pts[i - 1].pnl) / Math.max(1e-6, Math.abs(pts[i].pnl - pts[i - 1].pnl));
          bes.push(Math.round(pts[i - 1].s + frac * (pts[i].s - pts[i - 1].s)));
        }
      }
      $("statBE").textContent = bes.length ? bes.slice(0, 2).join(" / ") : "—";
      $("statMaxP").textContent = (slopeHi > 1 || slopeLo > 1) ? "Unlimited" : fmtSigned(maxP, 0);
      $("statMaxL").textContent = (slopeHi < -1 || slopeLo < -1) ? "Unlimited" : fmtSigned(minP, 0);
      // Rough POP using average IV
      const avgIv = Math.max(0.08, openLegs.reduce((a, l) => a + ((getLegQuote(l).iv || 14) / 100), 0) / openLegs.length);
      const T = yearsToExpiry(openLegs[0].expiry);
      const sd = spot * avgIv * Math.sqrt(T);
      let pop = 0;
      for (let i = 0; i < pts.length - 1; i++) {
        if (pts[i].pnl > 0) {
          pop += normCdf((pts[i + 1].s - spot) / sd) - normCdf((pts[i].s - spot) / sd);
        }
      }
      $("statPOP").textContent = `${Math.round(Math.max(0, Math.min(100, pop * 100)))}%`;
    } else {
      $("statBE").textContent = "—";
      $("statMaxP").textContent = "—";
      $("statMaxL").textContent = "—";
      $("statPOP").textContent = "—";
    }
    $("statDelta").textContent = sm.netDelta.toFixed(1);
    $("statTheta").textContent = fmtSigned(sm.netTheta, 0);
    $("statGamma").textContent = sm.netGamma.toFixed(3);
    $("statVega").textContent = fmtSigned(sm.netVega, 0);
  }

  function renderPositions(strat) {
    const body = $("positionsBody");
    const legs = (strat?.legs || []).filter((l) => appState.showClosed || l.openQty !== 0);
    if (!legs.length) {
      body.innerHTML = `<tr><td colspan="9" class="empty-cell">No positions yet. Click <strong>+ Add Orders</strong> or switch to <strong>Option Chain</strong> for 1-click build!</td></tr>`;
      return;
    }
    body.innerHTML = legs.map((l) => {
      const p = legPnl(l);
      const prev = prevLtpMap.get(l.id);
      const flash = (prev != null && p.ltp !== prev) ? (p.ltp > prev ? "dp-flash-up" : "dp-flash-dn") : "";
      prevLtpMap.set(l.id, p.ltp);
      const isClosed = l.openQty === 0;
      const sideCls = l.initialSide === "SELL" || l.openQty < 0 ? "s" : "b";
      const sideTxt = l.initialSide === "SELL" || l.openQty < 0 ? "S" : "B";
      const lotSize = l.lotSize || LOT_SIZES[l.symbol] || 1;
      const lots = (l.openQty / lotSize);
      const lotsStr = Number.isInteger(lots) ? lots : lots.toFixed(1);
      const inst = l.type === "FUT"
        ? `${fmtShortExp(l.expiry)} ${l.symbol} FUT`
        : `${fmtShortExp(l.expiry)} ${l.strike} ${l.type}`;
      const clsT = p.total > 0.01 ? "up" : p.total < -0.01 ? "down" : "";
      const clsU = p.unbooked > 0.01 ? "up" : p.unbooked < -0.01 ? "down" : "";
      const clsB = p.booked > 0.01 ? "up" : p.booked < -0.01 ? "down" : "";
      return `
        <tr class="${isClosed ? "closed-row" : ""}">
          <td><input type="checkbox" class="leg-chk" data-id="${l.id}" checked /></td>
          <td><span class="dp-bs ${sideCls}">${sideTxt}</span><strong>${inst}</strong> <span style="color:var(--muted);font-size:11px;">${l.symbol}</span></td>
          <td class="num">${l.openQty} <span style="color:var(--muted);font-size:11px;">(${lotsStr}L)</span></td>
          <td class="num">${fmtNum(l.avg, 2)}</td>
          <td class="num ${flash}"><strong>${fmtNum(p.ltp, 2)}</strong></td>
          <td class="num ${clsT}"><strong>${fmtSigned(p.total, 0)}</strong></td>
          <td class="num ${clsU}">${fmtSigned(p.unbooked, 0)}</td>
          <td class="num ${clsB}">${fmtSigned(p.booked, 0)}</td>
          <td class="num">
            ${!isClosed ? `<button class="dp-act-btn" data-act="addlot" data-id="${l.id}" title="Add 1 lot at LTP">+1L</button>` : ""}
            <button class="dp-act-btn" data-act="edit" data-id="${l.id}" title="Edit avg/qty">Edit</button>
            ${!isClosed ? `<button class="dp-act-btn exit" data-act="exit" data-id="${l.id}" title="Exit at live LTP">Exit</button>` : ""}
            <button class="dp-act-btn del" data-act="del" data-id="${l.id}" title="Delete leg">×</button>
          </td>
        </tr>
      `;
    }).join("");

    body.querySelectorAll(".dp-act-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.id;
        const act = btn.dataset.act;
        if (act === "addlot") addLotToLeg(id);
        else if (act === "edit") openEditLeg(id);
        else if (act === "exit") exitLeg(id);
        else if (act === "del") deleteLeg(id);
      });
    });
  }

  function renderChain() {
    const strat = getActiveStrat();
    $("chainStratLabel").textContent = strat ? strat.name : "—";
    const sym = appState.activeSymbol;
    $("chainLotSizeInput").value = LOT_SIZES[sym] || 50;
    const ch = chains.get(chainKey(sym, appState.activeExpiry)) || chains.get(chainKey(sym, ""));
    const body = $("chainBody");
    if (!ch || !ch.rows || !ch.rows.length) {
      body.innerHTML = `<tr><td colspan="9" class="empty-cell">Loading live ${sym} option chain…</td></tr>`;
      return;
    }
    const atm = ch.atmStrike;
    const rows = ch.rows;
    const atmIdx = rows.findIndex((r) => Number(r.strike) === Number(atm));
    const lo = Math.max(0, (atmIdx >= 0 ? atmIdx : Math.floor(rows.length / 2)) - 14);
    const hi = Math.min(rows.length, lo + 29);
    body.innerHTML = rows.slice(lo, hi).map((r) => {
      const isAtm = Number(r.strike) === Number(atm);
      return `
        <tr class="${isAtm ? "atm-row" : ""}">
          <td class="num">${(r.ceOi || 0).toLocaleString("en-IN")}</td>
          <td class="num">${r.ceIv ? r.ceIv.toFixed(1) : "—"}</td>
          <td class="num"><strong>${fmtNum(r.ceLtp, 2)}</strong></td>
          <td class="ctr">
            <button class="dp-oc-btn buy" data-side="BUY" data-type="CE" data-k="${r.strike}" data-ltp="${r.ceLtp}" data-iv="${r.ceIv || 14}">B</button>
            <button class="dp-oc-btn sell" data-side="SELL" data-type="CE" data-k="${r.strike}" data-ltp="${r.ceLtp}" data-iv="${r.ceIv || 14}">S</button>
          </td>
          <td class="ctr strike-col">${r.strike}</td>
          <td class="ctr">
            <button class="dp-oc-btn buy" data-side="BUY" data-type="PE" data-k="${r.strike}" data-ltp="${r.peLtp}" data-iv="${r.peIv || 14}">B</button>
            <button class="dp-oc-btn sell" data-side="SELL" data-type="PE" data-k="${r.strike}" data-ltp="${r.peLtp}" data-iv="${r.peIv || 14}">S</button>
          </td>
          <td class="num"><strong>${fmtNum(r.peLtp, 2)}</strong></td>
          <td class="num">${r.peIv ? r.peIv.toFixed(1) : "—"}</td>
          <td class="num">${(r.peOi || 0).toLocaleString("en-IN")}</td>
        </tr>
      `;
    }).join("");

    body.querySelectorAll(".dp-oc-btn").forEach((b) => {
      b.addEventListener("click", () => {
        const lots = Math.max(1, Number($("chainLotsInput").value || 1));
        const lotSize = Math.max(1, Number($("chainLotSizeInput").value || LOT_SIZES[sym] || 50));
        placeOrder({
          symbol: sym,
          expiry: ch.expiry,
          strike: Number(b.dataset.k),
          type: b.dataset.type,
          side: b.dataset.side,
          lots,
          lotSize,
          price: Number(b.dataset.ltp || 0),
          iv: Number(b.dataset.iv || 14),
        });
      });
    });
  }

  function renderOrderbook(strat) {
    const orders = strat?.orders || [];
    $("obCount").textContent = String(orders.length);
    const body = $("orderbookBody");
    if (!orders.length) {
      body.innerHTML = `<tr><td colspan="7" class="empty-cell">No paper orders placed yet.</td></tr>`;
      return;
    }
    body.innerHTML = [...orders].reverse().map((o) => {
      const cls = o.side === "BUY" ? "b" : "s";
      const pCls = o.realizedPnl > 0.01 ? "up" : o.realizedPnl < -0.01 ? "down" : "";
      return `
        <tr>
          <td class="dp-mono">${escapeHtml(o.time)}</td>
          <td><span class="dp-bs ${cls}">${o.side[0]}</span>${o.side}</td>
          <td><strong>${escapeHtml(o.instrument)}</strong></td>
          <td class="num">${o.qty}</td>
          <td class="num">${fmtNum(o.price, 2)}</td>
          <td class="num ${pCls}">${o.realizedPnl != null ? fmtSigned(o.realizedPnl, 0) : "—"}</td>
          <td style="color:var(--muted);">${escapeHtml(o.note || "")}</td>
        </tr>
      `;
    }).join("");
  }

  function renderPayoffChart() {
    const canvas = $("payoffCanvas");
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
    const strat = getActiveStrat();
    const sym = appState.activeSymbol;
    const openLegs = (strat?.legs || []).filter((l) => l.openQty !== 0 && l.symbol === sym);
    const ch = chains.get(chainKey(sym, appState.activeExpiry)) || chains.get(chainKey(sym, ""));
    const spot = ch?.spot || 0;
    if (!openLegs.length || !spot) {
      ctx.fillStyle = isLight ? "#64748b" : "#8b9bb4";
      ctx.font = "13px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("Add open positions to view live Payoff Diagram", W / 2, H / 2);
      return;
    }

    const pad = { l: 64, r: 22, t: 22, b: 30 };
    const pW = W - pad.l - pad.r, pH = H - pad.t - pad.b;
    const lo = spot * 0.94, hi = spot * 1.06;
    const N = 160;
    const pts = [];
    let yMin = Infinity, yMax = -Infinity;
    for (let i = 0; i <= N; i++) {
      const s = lo + (hi - lo) * (i / N);
      let expP = 0, t0P = 0;
      for (const l of openLegs) {
        const expV = l.type === "FUT" ? s : (l.type === "CE" ? Math.max(0, s - l.strike) : Math.max(0, l.strike - s));
        const iv = Math.max(0.05, (getLegQuote(l).iv || 14) / 100);
        const t0V = bsPrice(s, Number(l.strike), yearsToExpiry(l.expiry), iv, l.type);
        expP += (expV - l.avg) * l.openQty;
        t0P += (t0V - l.avg) * l.openQty;
      }
      pts.push({ s, expP, t0P });
      yMin = Math.min(yMin, expP, t0P);
      yMax = Math.max(yMax, expP, t0P);
    }
    const yPad = Math.max(500, (yMax - yMin) * 0.14);
    yMin -= yPad; yMax += yPad;
    const sx = (s) => pad.l + ((s - lo) / (hi - lo)) * pW;
    const sy = (v) => pad.t + ((yMax - v) / (yMax - yMin)) * pH;
    const y0 = sy(0);

    // Grid
    ctx.strokeStyle = isLight ? "#e2e8f0" : "#1e293b";
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const yy = pad.t + (pH * i) / 4;
      const val = yMax - ((yMax - yMin) * i) / 4;
      ctx.beginPath(); ctx.moveTo(pad.l, yy); ctx.lineTo(W - pad.r, yy); ctx.stroke();
      ctx.fillStyle = isLight ? "#64748b" : "#8b9bb4";
      ctx.font = "11px ui-monospace, monospace";
      ctx.textAlign = "right";
      ctx.fillText(fmtINR(val, 0), pad.l - 6, yy + 4);
    }
    for (let i = 0; i <= 6; i++) {
      const xx = pad.l + (pW * i) / 6;
      const sVal = lo + ((hi - lo) * i) / 6;
      ctx.fillStyle = isLight ? "#64748b" : "#8b9bb4";
      ctx.textAlign = "center";
      ctx.fillText(Math.round(sVal).toLocaleString("en-IN"), xx, H - 10);
    }

    // Zero line
    ctx.strokeStyle = isLight ? "#94a3b8" : "#475569";
    ctx.beginPath(); ctx.moveTo(pad.l, y0); ctx.lineTo(W - pad.r, y0); ctx.stroke();

    // Profit / Loss fills
    ctx.save();
    ctx.beginPath(); ctx.rect(pad.l, pad.t, pW, Math.max(0, y0 - pad.t)); ctx.clip();
    ctx.beginPath(); ctx.moveTo(sx(pts[0].s), y0);
    for (const p of pts) ctx.lineTo(sx(p.s), sy(p.expP));
    ctx.lineTo(sx(pts[N].s), y0); ctx.closePath();
    ctx.fillStyle = "rgba(22, 163, 74, 0.22)"; ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.beginPath(); ctx.rect(pad.l, y0, pW, Math.max(0, pad.t + pH - y0)); ctx.clip();
    ctx.beginPath(); ctx.moveTo(sx(pts[0].s), y0);
    for (const p of pts) ctx.lineTo(sx(p.s), sy(p.expP));
    ctx.lineTo(sx(pts[N].s), y0); ctx.closePath();
    ctx.fillStyle = "rgba(239, 68, 68, 0.22)"; ctx.fill();
    ctx.restore();

    // Expiry line
    ctx.strokeStyle = "#16a34a";
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    pts.forEach((p, i) => i ? ctx.lineTo(sx(p.s), sy(p.expP)) : ctx.moveTo(sx(p.s), sy(p.expP)));
    ctx.stroke();

    // T+0 BS line
    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 1.8;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    pts.forEach((p, i) => i ? ctx.lineTo(sx(p.s), sy(p.t0P)) : ctx.moveTo(sx(p.s), sy(p.t0P)));
    ctx.stroke();
    ctx.setLineDash([]);

    // Spot line
    const spX = sx(spot);
    ctx.strokeStyle = "#f59e0b";
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(spX, pad.t); ctx.lineTo(spX, pad.t + pH); ctx.stroke();
    ctx.fillStyle = "#f59e0b";
    ctx.font = "bold 10.5px ui-monospace, monospace";
    ctx.textAlign = "center";
    ctx.fillText(`Spot ${Math.round(spot)}`, spX, pad.t - 6);

    // Hover marker
    if (lastPayoffHoverSpot != null && lastPayoffHoverSpot >= lo && lastPayoffHoverSpot <= hi) {
      let expP = 0, t0P = 0;
      for (const l of openLegs) {
        const expV = l.type === "FUT" ? lastPayoffHoverSpot : (l.type === "CE" ? Math.max(0, lastPayoffHoverSpot - l.strike) : Math.max(0, l.strike - lastPayoffHoverSpot));
        const iv = Math.max(0.05, (getLegQuote(l).iv || 14) / 100);
        const t0V = bsPrice(lastPayoffHoverSpot, Number(l.strike), yearsToExpiry(l.expiry), iv, l.type);
        expP += (expV - l.avg) * l.openQty;
        t0P += (t0V - l.avg) * l.openQty;
      }
      const hx = sx(lastPayoffHoverSpot);
      ctx.strokeStyle = isLight ? "#334155" : "#94a3b8";
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(hx, pad.t); ctx.lineTo(hx, pad.t + pH); ctx.stroke();
      ctx.setLineDash([]);
      $("payoffHover").textContent = `Spot ${Math.round(lastPayoffHoverSpot)} | Expiry: ${fmtSigned(expP, 0)} | Today: ${fmtSigned(t0P, 0)}`;
    }
  }

  function renderAll() {
    const strat = getActiveStrat();
    if (!strat) return;
    const sm = strategySummary(strat);
    $("activeStratName").textContent = strat.name;
    $("activeStratSub").textContent = `${sm.openCount} of ${sm.totalLegs} Positions`;
    const setKpi = (el, val) => {
      el.textContent = fmtSigned(val, 0);
      el.classList.toggle("up", val > 0.01);
      el.classList.toggle("down", val < -0.01);
    };
    setKpi($("mainTotalPnl"), sm.total);
    setKpi($("mainUnbookedPnl"), sm.unbooked);
    setKpi($("mainBookedPnl"), sm.booked);

    renderSidebar();
    renderMetricsBar(strat, sm);
    renderPositions(strat);
    renderChain();
    renderOrderbook(strat);
    if ($("tab-payoff").classList.contains("active")) renderPayoffChart();
  }

  // ---------- Order Operations ----------
  function placeOrder({ symbol, expiry, strike, type, side, lots, lotSize, price, iv }) {
    const strat = getActiveStrat();
    if (!strat) return;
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
        const dir = existing.openQty > 0 ? 1 : -1;
        realized = (price - existing.avg) * closed * dir;
        existing.booked = (existing.booked || 0) + realized;
        const rem = existing.openQty + signedQty;
        if (rem === 0) {
          existing.openQty = 0;
        } else if ((rem > 0) !== (existing.openQty > 0)) {
          existing.openQty = rem;
          existing.avg = price;
          existing.initialSide = rem > 0 ? "BUY" : "SELL";
        } else {
          existing.openQty = rem;
        }
      }
    } else {
      strat.legs.push({
        id: uid(),
        symbol,
        expiry,
        strike: Number(strike),
        type,
        initialSide: side,
        openQty: signedQty,
        lotSize,
        avg: price,
        lastLtp: price,
        lastIv: iv || 14,
        booked: 0,
      });
    }
    strat.orders.push({
      time: nowStr(),
      side,
      instrument: `${symbol} ${inst}`,
      qty: Math.abs(signedQty),
      price,
      realizedPnl: realized,
      note: `${lots}L × ${lotSize}`,
    });
    saveState();
    renderAll();
    showToast(`${side} ${Math.abs(signedQty)} ${inst} @ ₹${fmtNum(price, 2)}`);
  }

  function addLotToLeg(legId) {
    const strat = getActiveStrat();
    const leg = strat?.legs.find((l) => l.id === legId);
    if (!leg || leg.openQty === 0) return;
    const q = getLegQuote(leg);
    placeOrder({
      symbol: leg.symbol,
      expiry: leg.expiry,
      strike: leg.strike,
      type: leg.type,
      side: leg.openQty > 0 ? "BUY" : "SELL",
      lots: 1,
      lotSize: leg.lotSize || LOT_SIZES[leg.symbol] || 1,
      price: q.ltp,
      iv: q.iv,
    });
  }

  function exitLeg(legId) {
    const strat = getActiveStrat();
    const leg = strat?.legs.find((l) => l.id === legId);
    if (!leg || leg.openQty === 0) return;
    const q = getLegQuote(leg);
    const side = leg.openQty > 0 ? "SELL" : "BUY";
    const lotSize = leg.lotSize || LOT_SIZES[leg.symbol] || 1;
    placeOrder({
      symbol: leg.symbol,
      expiry: leg.expiry,
      strike: leg.strike,
      type: leg.type,
      side,
      lots: Math.abs(leg.openQty) / lotSize,
      lotSize,
      price: q.ltp,
      iv: q.iv,
    });
  }

  function deleteLeg(legId) {
    const strat = getActiveStrat();
    if (!strat) return;
    strat.legs = strat.legs.filter((l) => l.id !== legId);
    saveState();
    renderAll();
  }

  // ---------- Modals ----------
  async function syncOrderModalChain() {
    const sym = $("omSymbol").value;
    const expSel = $("omExpiry");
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
    const sym = $("omSymbol").value;
    const exp = $("omExpiry").value;
    const type = $("omType").value;
    const k = Number($("omStrike").value || 0);
    const ch = chains.get(chainKey(sym, exp)) || chains.get(chainKey(sym, ""));
    if (!ch) return;
    let ltp = 0;
    if (type === "FUT") ltp = ch.spot;
    else {
      const row = ch.map.get(k);
      if (row) ltp = type === "CE" ? row.ceLtp : row.peLtp;
    }
    $("omLiveHint").textContent = `Spot: ${fmtNum(ch.spot, 2)} | Live LTP: ₹${fmtNum(ltp, 2)}`;
    if (!editingLegId && ltp > 0) $("omPrice").value = ltp.toFixed(2);
  }

  function openAddOrder() {
    editingLegId = null;
    $("orderModalTitle").textContent = "Add Option / Futures Order";
    $("omSaveBtn").textContent = "Add Order";
    $("omSymbol").value = appState.activeSymbol;
    $("omType").value = "CE";
    $("omStrike").value = "";
    $("omLots").value = 1;
    $("omPrice").value = "";
    omSide = "BUY";
    $("omBuyBtn").classList.add("active");
    $("omSellBtn").classList.remove("active");
    $("orderModal").hidden = false;
    syncOrderModalChain();
  }

  function openEditLeg(legId) {
    const strat = getActiveStrat();
    const leg = strat?.legs.find((l) => l.id === legId);
    if (!leg) return;
    editingLegId = legId;
    $("orderModalTitle").textContent = "Edit Position";
    $("omSaveBtn").textContent = "Save Changes";
    $("omSymbol").value = leg.symbol;
    $("omType").value = leg.type;
    $("omStrike").value = leg.strike;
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
      const needed = new Set();
      needed.add(chainKey(appState.activeSymbol, appState.activeExpiry));
      for (const s of appState.strategies) {
        for (const l of (s.legs || [])) {
          if (l.openQty !== 0) needed.add(chainKey(l.symbol, l.expiry));
        }
      }
      await Promise.all(Array.from(needed).map((k) => {
        const [sym, exp] = k.split("|");
        return fetchChain(sym, exp === "nearest" ? "" : exp, force);
      }));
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
    if (ms > 0) {
      pollTimer = setInterval(() => {
        if (!document.hidden) refreshVisibleChains(false);
      }, ms);
    }
  }

  // ---------- Wire Events ----------
  function bindEvents() {
    $("pollSelect").addEventListener("change", startPolling);
    $("refreshNowBtn").addEventListener("click", () => refreshVisibleChains(true));
    $("themeBtn").addEventListener("click", () => {
      const isL = document.documentElement.dataset.theme === "light";
      document.documentElement.dataset.theme = isL ? "" : "light";
      try { localStorage.setItem("hnse_theme", isL ? "dark" : "light"); } catch {}
      $("themeBtn").textContent = isL ? "☀" : "🌙";
      renderPayoffChart();
    });
    $("themeBtn").textContent = document.documentElement.dataset.theme === "light" ? "🌙" : "☀";

    $("mobSidebarBtn").addEventListener("click", () => $("dpSidebar").classList.add("open"));
    $("closeSidebarBtn").addEventListener("click", () => $("dpSidebar").classList.remove("open"));

    $("showClosedChk").addEventListener("change", (e) => {
      appState.showClosed = e.target.checked;
      saveState();
      renderPositions(getActiveStrat());
    });
    $("selectAllStratChk").addEventListener("change", (e) => {
      appState.selectedStrategyIds = e.target.checked ? appState.strategies.map((s) => s.id) : [];
      saveState();
      renderSidebar();
    });

    $("newStratBtn").addEventListener("click", () => {
      const name = prompt("New strategy name:", `Strategy ${appState.strategies.length + 1}`);
      if (!name || !name.trim()) return;
      const st = makeDefaultStrategy(appState.activeSymbol);
      st.name = name.trim();
      appState.strategies.push(st);
      appState.activeStrategyId = st.id;
      appState.selectedStrategyIds.push(st.id);
      saveState();
      renderAll();
    });

    const renameFn = () => {
      const st = getActiveStrat();
      if (!st) return;
      const name = prompt("Rename strategy:", st.name);
      if (name && name.trim()) { st.name = name.trim(); saveState(); renderAll(); }
    };
    $("renameStratBtn").addEventListener("click", renameFn);
    $("activeStratName").addEventListener("click", renameFn);

    $("deleteStratBtn").addEventListener("click", () => {
      if (appState.strategies.length <= 1) { showToast("Keep at least 1 strategy"); return; }
      const st = getActiveStrat();
      if (!st || !confirm(`Delete "${st.name}"?`)) return;
      appState.strategies = appState.strategies.filter((s) => s.id !== st.id);
      appState.selectedStrategyIds = appState.selectedStrategyIds.filter((id) => id !== st.id);
      appState.activeStrategyId = appState.strategies[0].id;
      saveState();
      renderAll();
    });

    $("exitAllBtn").addEventListener("click", () => {
      const st = getActiveStrat();
      if (!st) return;
      const open = st.legs.filter((l) => l.openQty !== 0);
      if (!open.length) { showToast("No open positions"); return; }
      if (!confirm(`Exit all ${open.length} open position(s) at live LTP?`)) return;
      open.forEach((l) => exitLeg(l.id));
    });

    document.querySelectorAll("#symPills .dp-pill").forEach((b) => {
      b.addEventListener("click", () => {
        appState.activeSymbol = b.dataset.sym;
        appState.activeExpiry = "";
        const st = getActiveStrat();
        if (st) st.symbol = b.dataset.sym;
        saveState();
        refreshVisibleChains(false);
      });
    });

    $("expirySelect").addEventListener("change", () => {
      appState.activeExpiry = $("expirySelect").value;
      refreshVisibleChains(false);
    });

    document.querySelectorAll(".dp-tab").forEach((t) => {
      t.addEventListener("click", () => {
        document.querySelectorAll(".dp-tab").forEach((x) => x.classList.remove("active"));
        document.querySelectorAll(".dp-tab-pane").forEach((x) => x.classList.remove("active"));
        t.classList.add("active");
        $(`tab-${t.dataset.tab}`).classList.add("active");
        if (t.dataset.tab === "payoff") requestAnimationFrame(renderPayoffChart);
      });
    });

    // Order Modal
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
      const sym = $("omSymbol").value;
      const exp = $("omExpiry").value;
      const type = $("omType").value;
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

    // Notes Modal
    $("notesBtn").addEventListener("click", () => {
      $("notesTextarea").value = getActiveStrat()?.notes || "";
      $("notesModal").hidden = false;
    });
    $("closeNotesModal").addEventListener("click", () => { $("notesModal").hidden = true; });
    $("saveNotesBtn").addEventListener("click", () => {
      const st = getActiveStrat();
      if (st) { st.notes = $("notesTextarea").value; saveState(); showToast("Notes saved"); }
      $("notesModal").hidden = true;
    });

    // Payoff hover
    const pc = $("payoffCanvas");
    const onHover = (clientX) => {
      const rect = pc.getBoundingClientRect();
      const ch = chains.get(chainKey(appState.activeSymbol, appState.activeExpiry)) || chains.get(chainKey(appState.activeSymbol, ""));
      if (!ch || !ch.spot) return;
      const frac = Math.max(0, Math.min(1, (clientX - rect.left - 64) / Math.max(1, rect.width - 86)));
      lastPayoffHoverSpot = ch.spot * (0.94 + frac * 0.12);
      renderPayoffChart();
    };
    pc.addEventListener("mousemove", (e) => onHover(e.clientX));
    pc.addEventListener("touchmove", (e) => { if (e.touches[0]) onHover(e.touches[0].clientX); }, { passive: true });
    pc.addEventListener("mouseleave", () => { lastPayoffHoverSpot = null; renderPayoffChart(); });
    window.addEventListener("resize", () => { if ($("tab-payoff").classList.contains("active")) renderPayoffChart(); });
  }

  (async () => {
    await loadState();
    bindEvents();
    renderAll();
    await refreshVisibleChains(false);
    startPolling();
  })();
})();
