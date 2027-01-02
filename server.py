"""Local web server for HistoricalNSEData (dynamic multi-symbol NSE chart & analysis app)."""

from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import hmac
import json
import math
import os
import re
import secrets
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.cookiejar import CookieJar
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlparse

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
REGISTRY_PATH = DATA_DIR / "registry.json"
SYMBOLS_CSV_PATH = DATA_DIR / "symbols.csv"
STATIC_DIR = BASE_DIR / "static"

_CATALOG_CACHE: list[dict] | None = None
_AUTH_SESSIONS: set[str] = set()
_AUTH_REVOKED: set[str] = set()
_SESSION_TTL_SEC = 365 * 86400  # 1 year (persistent across restarts & rebuilds on trusted devices)
_TG_LOCK = threading.Lock()
_TG_DEDUPE: dict[str, float] = {}
_TG_RECENT_TS: list[float] = []
_TG_BURST_NOTICE_TS = 0.0


def _tg_allow_send(dedupe_key: str, priority: str, cooldown_sec: float) -> tuple[bool, str, bool]:
    """Thread-safe server-side anti-flood guard shared across all tabs/devices.
    Returns (allowed, reason, send_burst_notice).
    """
    global _TG_BURST_NOTICE_TS
    now = time.time()
    prio = (priority or "routine").strip().lower()
    with _TG_LOCK:
        # Prune stale entries
        cutoff_dedupe = now - 3600
        for k in [k for k, ts in _TG_DEDUPE.items() if ts < cutoff_dedupe]:
            _TG_DEDUPE.pop(k, None)
        _TG_RECENT_TS[:] = [ts for ts in _TG_RECENT_TS if now - ts < 120]

        # Same-key deduplication (fixes PC + Mobile + multi-tab duplicates)
        last_ts = _TG_DEDUPE.get(dedupe_key)
        if last_ts is not None and (now - last_ts) < cooldown_sec:
            return False, "deduped", False

        # Global burst cap for non-critical messages (max 5 per 2 minutes)
        if prio != "critical" and len(_TG_RECENT_TS) >= 5:
            should_notify = (now - _TG_BURST_NOTICE_TS) >= 300
            if should_notify:
                _TG_BURST_NOTICE_TS = now
            return False, "rate_limited", should_notify

        _TG_DEDUPE[dedupe_key] = now
        if prio != "critical":
            _TG_RECENT_TS.append(now)
        return True, "ok", False


def _make_auth_token() -> str:
    """Create a stateless HMAC-SHA256 session cookie bound to APP_PIN."""
    exp = int(time.time()) + _SESSION_TTL_SEC
    nonce = secrets.token_hex(8)
    payload = f"{exp}.{nonce}"
    sig = hmac.new(APP_PIN.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()
    return f"{payload}.{sig}"


def _verify_auth_token(tok: str) -> bool:
    if not tok or tok in _AUTH_REVOKED:
        return False
    if tok in _AUTH_SESSIONS:
        return True
    parts = tok.split(".")
    if len(parts) != 3:
        return False
    exp_s, nonce, sig = parts
    try:
        exp = int(exp_s)
    except ValueError:
        return False
    if exp < int(time.time()):
        return False
    payload = f"{exp_s}.{nonce}"
    expected = hmac.new(APP_PIN.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()
    return hmac.compare_digest(sig, expected)
_LIVE_CACHE: dict[str, tuple[float, dict]] = {}
_OC_CACHE: dict[str, tuple[float, dict]] = {}
_OC_LAST_FETCH = 0.0
_SYNC_LOCK = threading.Lock()
SETTINGS_PATH = DATA_DIR / "settings.json"
IST = ZoneInfo("Asia/Kolkata")

NSE_INDICES = {"NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "NIFTYNXT50"}


def _compute_max_pain(rows: list[dict]) -> float | None:
    if not rows:
        return None
    strikes = [r["strike"] for r in rows]
    best_strike = None
    best_loss = float("inf")
    for s in strikes:
        loss = 0.0
        for r in rows:
            k = r["strike"]
            if s > k:
                loss += (s - k) * r["ceOi"]
            elif s < k:
                loss += (k - s) * r["peOi"]
        if loss < best_loss:
            best_loss = loss
            best_strike = s
    return best_strike


def _norm_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def _bs_implied_vol(spot: float, strike: float, t_years: float, price: float, is_call: bool, r: float = 0.065) -> float:
    """Fast bisection Black-Scholes implied volatility (%). Returns 0.0 if out of bounds."""
    if spot <= 0 or strike <= 0 or t_years <= 0 or price <= 0:
        return 0.0
    disc = math.exp(-r * t_years)
    intrinsic = max(0.0, spot - strike * disc) if is_call else max(0.0, strike * disc - spot)
    if price <= intrinsic + 0.05:
        return 0.0
    lo, hi = 0.01, 3.0
    sqrt_t = math.sqrt(t_years)
    for _ in range(28):
        mid = 0.5 * (lo + hi)
        d1 = (math.log(spot / strike) + (r + 0.5 * mid * mid) * t_years) / (mid * sqrt_t)
        d2 = d1 - mid * sqrt_t
        theo = (spot * _norm_cdf(d1) - strike * disc * _norm_cdf(d2)) if is_call else (strike * disc * _norm_cdf(-d2) - spot * _norm_cdf(-d1))
        if theo > price:
            hi = mid
        else:
            lo = mid
    return round(0.5 * (lo + hi) * 100.0, 1)


_GROWW_OC_SLUGS = {
    "SENSEX": "sp-bse-sensex",
    "NIFTY": "nifty",
    "BANKNIFTY": "nifty-bank",
    "FINNIFTY": "nifty-financial-services",
    "MIDCPNIFTY": "nifty-midcap-select",
}
_DRAFT_OC_CACHE: dict[str, tuple[float, dict]] = {}
# Rolling 1-min intraday OI snapshots per (symbol, expiry) for 5m/10m/15m/30m/1h OI Change deltas
_OI_SNAPSHOTS: dict[str, list[dict]] = {}
OI_SNAPSHOTS_PATH = DATA_DIR / "oi_snapshots.json"
DRAFT_STATE_PATH = DATA_DIR / "draft_portfolios.json"
DRAFT_DB_PATH = DATA_DIR / "drafts.db"
_DRAFT_DB_LOCK = threading.Lock()


def _today_ist_str() -> str:
    return datetime.now(IST).strftime("%Y-%m-%d")


def _strat_entry_date(s: dict) -> str:
    if not isinstance(s, dict):
        return ""
    ca = str(s.get("createdAt") or "").strip()
    if len(ca) >= 10 and ca[4:5] == "-" and ca[7:8] == "-":
        return ca[:10]
    dates: list[str] = []
    for o in (s.get("orders") or []):
        t = str((o or {}).get("time") or "").strip()
        if len(t) >= 10 and t[4:5] == "-" and t[7:8] == "-":
            dates.append(t[:10])
    for l in (s.get("legs") or []):
        t = str((l or {}).get("entryTime") or "").strip()
        if len(t) >= 10 and t[4:5] == "-" and t[7:8] == "-":
            dates.append(t[:10])
    return min(dates) if dates else ""


def _filter_today_draft_state(state_obj, today_str: str):
    if not isinstance(state_obj, dict):
        return state_obj
    out = dict(state_obj)
    strats = out.get("strategies")
    if isinstance(strats, list):
        kept = []
        for s in strats:
            sd = _strat_entry_date(s)
            if not sd or sd == today_str:
                kept.append(s)
        out["strategies"] = kept
        active_id = out.get("activeId")
        if active_id and kept and not any(x.get("id") == active_id for x in kept if isinstance(x, dict)):
            out["activeId"] = kept[0].get("id")
        elif not kept:
            out["activeId"] = None
    return out


def _draft_db_init_and_prune(conn: sqlite3.Connection, today_str: str) -> int:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS draft_state (
            user_id    TEXT NOT NULL,
            trade_date TEXT NOT NULL,
            payload    TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (user_id, trade_date)
        )
        """
    )
    cur = conn.execute("DELETE FROM draft_state WHERE trade_date < ?", (today_str,))
    conn.commit()
    return cur.rowcount or 0


_VIX_HIST_CACHE: dict = {"ts": 0.0, "byDate": {}}


def fetch_india_vix_history() -> dict:
    """Fetch & cache daily ^INDIAVIX close prices (6h in-memory TTL, zero disk bloat)."""
    now = time.time()
    if _VIX_HIST_CACHE["byDate"] and (now - float(_VIX_HIST_CACHE["ts"] or 0.0)) < 21600:
        return {"ok": True, "byDate": _VIX_HIST_CACHE["byDate"], "cached": True}
    try:
        import yfinance as yf
        df = yf.Ticker("^INDIAVIX").history(period="5y", interval="1d", auto_adjust=False)
        by_date: dict[str, float] = {}
        if df is not None and not df.empty:
            for idx, row in df.iterrows():
                try:
                    d_str = idx.strftime("%Y-%m-%d")
                    val = float(row.get("Close", 0) or 0)
                    if val > 0:
                        by_date[d_str] = round(val, 2)
                except Exception:
                    continue
        if by_date:
            _VIX_HIST_CACHE["ts"] = now
            _VIX_HIST_CACHE["byDate"] = by_date
            return {"ok": True, "byDate": by_date, "cached": False}
    except Exception as exc:
        if _VIX_HIST_CACHE["byDate"]:
            return {"ok": True, "byDate": _VIX_HIST_CACHE["byDate"], "cached": True}
        return {"ok": False, "error": str(exc), "byDate": {}}
    return {"ok": False, "byDate": {}}


def _draft_db_load(user_id: str = "default"):
    today_str = _today_ist_str()
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with _DRAFT_DB_LOCK:
        conn = sqlite3.connect(str(DRAFT_DB_PATH), timeout=5)
        try:
            pruned = _draft_db_init_and_prune(conn, today_str)
            if pruned > 0:
                conn.execute("VACUUM")
            row = conn.execute(
                "SELECT payload FROM draft_state WHERE user_id = ? AND trade_date = ?",
                (user_id, today_str),
            ).fetchone()
            if row and row[0]:
                return json.loads(row[0])
            # One-time seamless fallback/migration from legacy JSON (today's strategies only)
            if DRAFT_STATE_PATH.exists():
                legacy = json.loads(DRAFT_STATE_PATH.read_text(encoding="utf-8"))
                filtered = _filter_today_draft_state(legacy, today_str)
                return filtered
            return None
        finally:
            conn.close()


def _draft_db_save(state_obj, user_id: str = "default") -> dict:
    today_str = _today_ist_str()
    filtered = _filter_today_draft_state(state_obj, today_str)
    now_iso = datetime.now(IST).isoformat(timespec="seconds")
    raw_json = json.dumps(filtered, separators=(",", ":"))
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with _DRAFT_DB_LOCK:
        conn = sqlite3.connect(str(DRAFT_DB_PATH), timeout=5)
        try:
            pruned = _draft_db_init_and_prune(conn, today_str)
            conn.execute(
                """
                INSERT INTO draft_state (user_id, trade_date, payload, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(user_id, trade_date) DO UPDATE SET
                    payload = excluded.payload,
                    updated_at = excluded.updated_at
                """,
                (user_id, today_str, raw_json, now_iso),
            )
            conn.commit()
            if pruned > 0:
                conn.execute("VACUUM")
        finally:
            conn.close()
    return {"tradeDate": today_str, "prunedRows": pruned, "bytes": len(raw_json)}


def _load_oi_snapshots() -> None:
    try:
        if OI_SNAPSHOTS_PATH.exists():
            raw = json.loads(OI_SNAPSHOTS_PATH.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                today_str = datetime.now(IST).strftime("%Y-%m-%d")
                for k, arr in raw.items():
                    if isinstance(arr, list):
                        _OI_SNAPSHOTS[k] = [s for s in arr if isinstance(s, dict) and s.get("date") == today_str][-400:]
    except Exception:
        pass


def _save_oi_snapshots() -> None:
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        OI_SNAPSHOTS_PATH.write_text(json.dumps(_OI_SNAPSHOTS), encoding="utf-8")
    except Exception:
        pass


_REF925_ALERT_TS: dict[str, float] = {}
# Per-symbol intraday 09:25 Break/Retest/Momentum state machine (auto-resets each trading day)
_REF925_STATE: dict[str, dict] = {}
_VIX_CACHE: tuple[float, float | None, float | None] = (0.0, None, None)


def fetch_india_vix() -> dict:
    """Lightweight 30s-cached INDIA VIX fetch for Draft Portfolios header strip."""
    global _VIX_CACHE
    now_ts = time.time()
    if _VIX_CACHE[0] > 0 and (now_ts - _VIX_CACHE[0]) < 30.0:
        return {"ok": _VIX_CACHE[1] is not None, "value": _VIX_CACHE[1], "chgPct": _VIX_CACHE[2]}
    try:
        import yfinance as yf
        fi = yf.Ticker("^INDIAVIX").fast_info
        last = float(fi.get("lastPrice") or fi.get("regularMarketPrice") or 0)
        prev = float(fi.get("previousClose") or fi.get("regularMarketPreviousClose") or 0)
        pct = ((last - prev) / prev * 100.0) if (last > 0 and prev > 0) else 0.0
        if last > 0:
            _VIX_CACHE = (now_ts, round(last, 2), round(pct, 2))
            return {"ok": True, "value": round(last, 2), "chgPct": round(pct, 2)}
    except Exception:
        pass
    _VIX_CACHE = (now_ts, _VIX_CACHE[1], _VIX_CACHE[2])
    return {"ok": _VIX_CACHE[1] is not None, "value": _VIX_CACHE[1], "chgPct": _VIX_CACHE[2]}


def _fmt_oi_short(v: float) -> str:
    a = abs(float(v or 0))
    sgn = "-" if v < 0 else ""
    if a >= 1e7:
        return f"{sgn}{a / 1e7:.2f}Cr"
    if a >= 1e5:
        return f"{sgn}{a / 1e5:.2f}L"
    if a >= 1e3:
        return f"{sgn}{a / 1e3:.1f}k"
    return f"{sgn}{int(round(a))}"


_PSYCH_STEP = {
    "SENSEX": 1000,
    "BANKNIFTY": 1000,
    "NIFTY": 500,
    "FINNIFTY": 500,
    "MIDCPNIFTY": 250,
}


def _evaluate_925_state(sym: str, spot: float, c925: float, date_str: str, oi_bias: str) -> tuple[str, str]:
    """3-stage disciplined 09:25 Break -> Watch -> Confirmed / Failed (Exit/Flip) engine.
    Returns (state_code, alert_title_or_empty).
    """
    st = _REF925_STATE.get(sym)
    if not st or st.get("date") != date_str:
        st = {
            "date": date_str,
            "state": "CHOP",
            "armed": None,          # "BULL" | "BEAR"
            "in_retest": False,     # True once price enters ±0.12% zone after break
            "retest_alerted": None,
            "mom_alerted": set(),
        }
        _REF925_STATE[sym] = st

    pct = ((spot - c925) / c925) * 100.0
    abs_pct = abs(pct)
    alert_title = ""

    # 1. Fresh breakout arms the direction
    if pct >= 0.20 and st["armed"] != "BULL":
        was_bear_fail = st["armed"] == "BEAR" and st.get("in_retest")
        st["armed"] = "BULL"
        st["in_retest"] = False
        st["state"] = "BEAR_FAILED" if was_bear_fail else "BULL_BREAK"
        if was_bear_fail:
            alert_title = f"🚨 BEAR RETEST FAILED — EXIT / FLIP BULLISH"
        return st["state"], alert_title

    if pct <= -0.20 and st["armed"] != "BEAR":
        was_bull_fail = st["armed"] == "BULL" and st.get("in_retest")
        st["armed"] = "BEAR"
        st["in_retest"] = False
        st["state"] = "BULL_FAILED" if was_bull_fail else "BEAR_BREAK"
        if was_bull_fail:
            alert_title = f"🚨 BULL RETEST FAILED — EXIT / FLIP BEARISH"
        return st["state"], alert_title

    # 2. If a break is armed, track Watch -> Confirmed -> Failed
    if st["armed"] == "BULL":
        if abs_pct <= 0.12:
            if st["state"] != "BULL_WATCH":
                st["in_retest"] = True
                st["state"] = "BULL_WATCH"
                alert_title = "⏳ BULLISH RETEST WATCH (Wait — don't enter on touch!)"
        elif st.get("in_retest") and pct >= 0.13 and st["state"] in ("BULL_WATCH",):
            st["state"] = "BULL_RETEST"
            oi_tag = "OI Confirmed" if oi_bias == "BULL" else ("OI Mixed" if oi_bias == "FLAT" else "OI Caution")
            alert_title = f"✅ BULLISH RETEST CONFIRMED ({oi_tag})"
        elif st.get("in_retest") and pct <= -0.12 and st["state"] in ("BULL_WATCH", "BULL_RETEST"):
            st["state"] = "BULL_FAILED"
            st["armed"] = "BEAR"
            st["in_retest"] = False
            oi_tag = "OI Bearish" if oi_bias == "BEAR" else ("OI Mixed" if oi_bias == "FLAT" else "OI Caution")
            alert_title = f"🚨 BULL RETEST FAILED — EXIT / FLIP BEARISH ({oi_tag})"
    elif st["armed"] == "BEAR":
        if abs_pct <= 0.12:
            if st["state"] != "BEAR_WATCH":
                st["in_retest"] = True
                st["state"] = "BEAR_WATCH"
                alert_title = "⏳ BEARISH RETEST WATCH (Wait — don't enter on touch!)"
        elif st.get("in_retest") and pct <= -0.13 and st["state"] in ("BEAR_WATCH",):
            st["state"] = "BEAR_RETEST"
            oi_tag = "OI Confirmed" if oi_bias == "BEAR" else ("OI Mixed" if oi_bias == "FLAT" else "OI Caution")
            alert_title = f"✅ BEARISH RETEST CONFIRMED ({oi_tag})"
        elif st.get("in_retest") and pct >= 0.12 and st["state"] in ("BEAR_WATCH", "BEAR_RETEST"):
            st["state"] = "BEAR_FAILED"
            st["armed"] = "BULL"
            st["in_retest"] = False
            oi_tag = "OI Bullish" if oi_bias == "BULL" else ("OI Mixed" if oi_bias == "FLAT" else "OI Caution")
            alert_title = f"🚨 BEAR RETEST FAILED — EXIT / FLIP BULLISH ({oi_tag})"
    elif abs_pct <= 0.12:
        st["state"] = "CHOP"

    return st["state"], alert_title


def _check_925_telegram_alert(sym: str, chain: dict, symbols: dict[str, dict]) -> None:
    """Auto-ON server-side alert for all 5 indices:
    - Case A: Retest into ±0.12% of 09:25 Close after a confirmed break (>= ±0.20%)
    - Case B: Runaway Momentum continuation (>= ±0.40%) with confirming OI when price doesn't retest
    """
    if not chain or not chain.get("ok"):
        return
    spot = float(chain.get("spot") or 0)
    if spot <= 0:
        return
    now_ist = datetime.now(IST)
    today_str = now_ist.strftime("%Y-%m-%d")
    hm = now_ist.strftime("%H:%M")
    if not is_nse_market_open() or not ("09:30" <= hm <= "15:30"):
        return
    ref = fetch_ref_925_level(symbols, sym)
    if not ref.get("ok") or ref.get("date") != today_str:
        return
    c925 = float(ref.get("close925") or 0)
    if c925 <= 0:
        return

    rows = chain.get("rows") or []
    atm_idx = min(range(len(rows)), key=lambda i: abs(float(rows[i]["strike"]) - spot)) if rows else 0
    win = rows[max(0, atm_idx - 10): min(len(rows), atm_idx + 11)] if rows else []
    # Match OI Analysis tab exactly (ATM ±10 strikes, not deep OTM/ITM across 250+ strikes)
    tot_ce_chg = sum(int(r.get("ceChgOi") or 0) for r in win)
    tot_pe_chg = sum(int(r.get("peChgOi") or 0) for r in win)
    oi_diff = tot_pe_chg - tot_ce_chg
    oi_scale = max(1e4, (abs(tot_pe_chg) + abs(tot_ce_chg)) * 0.05)
    if oi_diff > oi_scale:
        oi_code, bias = "BULL", "▲ BULLISH (Put writing dominates)"
    elif oi_diff < -oi_scale:
        oi_code, bias = "BEAR", "▼ BEARISH (Call writing dominates)"
    else:
        oi_code, bias = "FLAT", "◆ BALANCED / WAIT"

    state_code, alert_title = _evaluate_925_state(sym, spot, c925, today_str, oi_code)
    if not alert_title:
        return

    st = load_settings()
    if not (st.get("telegramBotToken") and st.get("telegramChatId")):
        return

    now_ts = time.time()
    alert_key = f"{sym}:{state_code}"
    if (now_ts - _REF925_ALERT_TS.get(alert_key, 0.0)) < 900.0:
        return
    _REF925_ALERT_TS[alert_key] = now_ts

    diff = spot - c925
    pct = (diff / c925) * 100.0
    buf_pts = c925 * 0.0012
    below = [r for r in win if float(r["strike"]) <= spot]
    above = [r for r in win if float(r["strike"]) >= spot]
    raw_pe = max(win, key=lambda r: int(r.get("peOi") or 0)) if win else None
    raw_ce = max(win, key=lambda r: int(r.get("ceOi") or 0)) if win else None
    sup_row = max(below, key=lambda r: int(r.get("peOi") or 0)) if below else raw_pe
    res_row = max(above, key=lambda r: int(r.get("ceOi") or 0)) if above else raw_ce
    sup = sup_row["strike"] if sup_row else None
    res = res_row["strike"] if res_row else None
    b_sup = raw_pe if (raw_pe and sup_row and float(raw_pe["strike"]) > spot and raw_pe["strike"] != sup_row["strike"]) else None
    b_res = raw_ce if (raw_ce and res_row and float(raw_ce["strike"]) < spot and raw_ce["strike"] != res_row["strike"]) else None

    # Step 1: Market Mood / Weather (India VIX + ATM Straddle in plain English)
    vix_d = fetch_india_vix() or {}
    vix_val = float(vix_d.get("value") or 0)
    vix_chg = float(vix_d.get("chgPct") or 0)
    if vix_val > 0:
        vix_note = "Market is calm (good for option sellers)" if vix_val < 16 else ("Big swings possible — keep hedges on" if vix_val < 20 else "High fear / wild moves — trade small!")
        vix_line = f"VIX: <b>{vix_val:.2f}</b> ({vix_chg:+.1f}%) — {vix_note}"
    else:
        vix_line = "VIX: <b>—</b>"
    atm_row = rows[atm_idx] if rows else None
    strad_line = ""
    if atm_row and (float(atm_row.get("ceLtp") or 0) > 0 or float(atm_row.get("peLtp") or 0) > 0):
        strad_sum = float(atm_row.get("ceLtp") or 0) + float(atm_row.get("peLtp") or 0)
        strad_line = f"Straddle ({int(atm_row['strike'])}): <b>₹{strad_sum:.1f}</b> — Falling = sideways · Rising = big move"

    lines = [
        f"<b>{alert_title} • {sym}</b>",
        "━━━━━━━━━━━━━━━━━━━━",
        "<b>1️⃣ MARKET MOOD (WEATHER)</b>",
        vix_line,
    ]
    if strad_line:
        lines.append(strad_line)
    lines.extend([
        "",
        "<b>2️⃣ PRICE RULE (MOST IMPORTANT)</b>",
        f"Now: <b>₹{spot:,.2f}</b> | Strategy Level: <b>₹{c925:,.2f}</b> ({diff:+.1f} pts, {pct:+.2f}%)",
    ])
    if state_code == "BULL_RETEST":
        lines.append(f"What to do: <b>If a 5m green candle closes ABOVE ₹{c925:,.0f}, BUY/BULLISH is valid.</b>")
        lines.append(f"Safety Exit (SL): <b>₹{c925 * (1 - 0.0012):,.0f}</b> (exit if it drops here)")
    elif state_code == "BEAR_RETEST":
        lines.append(f"What to do: <b>If a 5m red candle closes BELOW ₹{c925:,.0f}, SELL/BEARISH is valid.</b>")
        lines.append(f"Safety Exit (SL): <b>₹{c925 * (1 + 0.0012):,.0f}</b> (exit if it rises here)")
    elif state_code in ("BULL_FAILED", "BEAR_FAILED"):
        lines.append("What to do: <b>Setup FAILED — EXIT immediately!</b> Don't wait or average down.")
        lines.append("Next: Only take the opposite trade if OI below agrees.")
    elif state_code in ("BULL_WATCH", "BEAR_WATCH"):
        lines.append("What to do: <b>WAIT — don't buy/sell just on touch!</b> Let the 5m candle close first.")
    p_step = _PSYCH_STEP.get(sym)
    if p_step:
        near_wall = round(spot / p_step) * p_step
        if abs(spot - near_wall) / spot <= 0.0020:
            lines.append(f"⚠ Big Round Number Near: <b>{near_wall:,.0f}</b> (price often stops/reverses here!)")

    top_ce = sorted(win, key=lambda r: int(r.get("ceChgOi") or 0), reverse=True)[:2]
    top_pe = sorted(win, key=lambda r: int(r.get("peChgOi") or 0), reverse=True)[:2]
    ce_str = ", ".join(f"{int(r['strike'])} (+{_fmt_oi_short(int(r.get('ceChgOi') or 0))})" for r in top_ce if int(r.get("ceChgOi") or 0) > 0) or "—"
    pe_str = ", ".join(f"{int(r['strike'])} (+{_fmt_oi_short(int(r.get('peChgOi') or 0))})" for r in top_pe if int(r.get("peChgOi") or 0) > 0) or "—"
    simple_oi = "Put sellers stronger (supports UP)" if oi_code == "BULL" else ("Call sellers stronger (pushes DOWN)" if oi_code == "BEAR" else "No clear side yet (mixed)")
    lines.extend([
        "",
        "<b>3️⃣ OI CHECK (EXTRA CONFIRMATION ONLY)</b>",
        f"Calls Added: <b>{'+' if tot_ce_chg > 0 else ''}{_fmt_oi_short(tot_ce_chg)}</b> | Puts Added: <b>{'+' if tot_pe_chg > 0 else ''}{_fmt_oi_short(tot_pe_chg)}</b> <i>(ATM±10)</i>",
        f"Strongest Call Walls: <b>{ce_str}</b>",
        f"Strongest Put Walls: <b>{pe_str}</b>",
        f"Meaning: <b>{simple_oi}</b>",
        f"Ceiling (Res): <b>{res or '—'}</b> | Floor (Sup): <b>{sup or '—'}</b>",
    ])
    if b_sup:
        st_lbl = "Sellers panicking — can fall faster" if int(b_sup.get("peChgOi") or 0) < 0 else "Put sellers trapped here — watch closely"
        lines.append(f"⚠ Broken Floor: <b>{int(b_sup['strike'])}</b> ({st_lbl})")
    if b_res:
        st_lbl = "Sellers panicking — can rise faster" if int(b_res.get("ceChgOi") or 0) < 0 else "Call sellers trapped here — watch closely"
        lines.append(f"⚠ Broken Ceiling: <b>{int(b_res['strike'])}</b> ({st_lbl})")
    lines.extend([
        "━━━━━━━━━━━━━━━━━━━━",
        "<i>Golden Rule: Mood (VIX/Straddle) → Price (Strategy Level + 5m close) → OI check → Exit fast at SL.</i>",
        f"🕒 {now_ist.strftime('%H:%M:%S')} IST",
    ])
    dedupe_key = f"925:{sym}:{hashlib.sha256(lines[0].encode('utf-8')).hexdigest()[:10]}"
    allowed, _, send_notice = _tg_allow_send(dedupe_key, "warning", 600.0)
    if allowed:
        send_telegram_message("\n".join(lines), silent=False)
    elif send_notice:
        send_telegram_message(
            "🔇 <b>Alert Flood Paused (2 min)</b>\n"
            "Too many 09:25 / OI alerts in a short burst.\n"
            "Critical <b>SL HIT / TGT HIT / Price Alert</b> messages remain <b>ACTIVE</b>.",
            silent=True,
        )


def _oi_recorder_loop() -> None:
    """Capture 1-min OI snapshots & auto-alert near 09:25 close (±0.12%) for all 5 indices during market hours."""
    _load_oi_snapshots()
    while True:
        try:
            if is_nse_market_open():
                syms = load_symbols()
                for sym in ("NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX"):
                    try:
                        chain = fetch_live_draft_chain(sym, expiry="", force=True)
                        _check_925_telegram_alert(sym, chain, syms)
                    except Exception:
                        pass
                    time.sleep(0.6)
                _save_oi_snapshots()
        except Exception:
            pass
        time.sleep(58)


def _record_oi_snapshot(sym_u: str, exp: str, spot: float, rows: list[dict], ts_sec: float) -> None:
    if not exp or not rows:
        return
    key = f"{sym_u}:{exp}"
    buf = _OI_SNAPSHOTS.setdefault(key, [])
    # Record at most 1 snapshot per 55 seconds so 400 entries cover a full 09:15-15:30 session
    if buf and (ts_sec - buf[-1]["epoch"]) < 55.0:
        return
    dt_i = datetime.fromtimestamp(ts_sec, tz=IST)
    strikes = {str(r["strike"]): [int(r.get("ceOi") or 0), int(r.get("peOi") or 0)] for r in rows}
    buf.append({
        "epoch": ts_sec,
        "date": dt_i.strftime("%Y-%m-%d"),
        "ts": dt_i.strftime("%H:%M"),
        "spot": round(spot, 2),
        "strikes": strikes,
    })
    if len(buf) > 400:
        del buf[:-400]


def fetch_oi_window_diff(sym: str, expiry: str = "", minutes: int = 5) -> dict:
    """Compute strike-level Call/Put OI change over the last N minutes using rolling snapshots."""
    chain = fetch_live_draft_chain(sym, expiry=expiry, force=False)
    if not chain.get("ok"):
        return chain
    sym_u = chain["symbol"]
    exp = chain["expiry"]
    if minutes <= 0:
        return {"ok": True, "symbol": sym_u, "expiry": exp, "minutes": 0, "mode": "fullday"}

    buf = _OI_SNAPSHOTS.get(f"{sym_u}:{exp}") or []
    if not buf:
        return {"ok": True, "symbol": sym_u, "expiry": exp, "minutes": minutes, "collecting": True, "deltas": {}}

    now_epoch = time.time()
    target_epoch = now_epoch - minutes * 60.0
    # Pick snapshot closest to target_epoch (if server started recently, use earliest snapshot)
    base = min(buf, key=lambda s: abs(s["epoch"] - target_epoch))
    elapsed_min = max(0, round((now_epoch - base["epoch"]) / 60.0))

    deltas = {}
    tot_ce_chg = 0
    tot_pe_chg = 0
    for r in chain.get("rows") or []:
        k_str = str(r["strike"])
        b_pair = base["strikes"].get(k_str)
        if not b_pair:
            continue
        d_ce = int(r.get("ceOi") or 0) - b_pair[0]
        d_pe = int(r.get("peOi") or 0) - b_pair[1]
        deltas[k_str] = [d_ce, d_pe]
        tot_ce_chg += d_ce
        tot_pe_chg += d_pe

    return {
        "ok": True,
        "symbol": sym_u,
        "expiry": exp,
        "minutes": minutes,
        "elapsedMin": elapsed_min,
        "fromTs": base["ts"],
        "toTs": datetime.now(IST).strftime("%H:%M"),
        "fromSpot": base["spot"],
        "toSpot": chain["spot"],
        "totCeChg": tot_ce_chg,
        "totPeChg": tot_pe_chg,
        "snapshots": len(buf),
        "deltas": deltas,
    }


_MCX_OC_CONFIG = {
    "CRUDEOIL": {"base_slug": "mcx_crudeoil", "step": 50, "lot_size": 100, "search_q": "crude oil call"},
    "CRUDEOILM": {"base_slug": "mcx_crudeoilm", "step": 50, "lot_size": 10, "search_q": "crude oil mini call"},
}
_MCX_NEXT_DATA_RE = re.compile(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', re.S)
_MCX_EXPIRY_CACHE: dict[str, tuple[float, list[str]]] = {}
_MCX_CHART_CACHE: dict[str, tuple[float, dict]] = {}


def fetch_mcx_intraday_chart(sym_u: str, force: bool = False) -> dict:
    """Real 5m intraday candlestick chart for MCX CRUDEOIL / CRUDEOILM in INR.
    Fetches live 5m WTI Crude (CL=F) + USD/INR (INR=X) from Yahoo Finance and anchors the basis
    to Groww's live MCX INR spot so candles match MCX ₹ prices accurately. Cached 15s.
    """
    sym_u = (sym_u or "CRUDEOIL").strip().upper()
    if sym_u not in _MCX_OC_CONFIG:
        return {"ok": False, "error": f"Not an MCX symbol: {sym_u}"}
    now_ts = time.time()
    cached = _MCX_CHART_CACHE.get(sym_u)
    if cached and (now_ts - cached[0]) < 15.0 and not force:
        out = dict(cached[1])
        out["cached"] = True
        return out

    cfg = _MCX_OC_CONFIG[sym_u]
    headers = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}
    try:
        cl_raw = json.loads(urllib.request.urlopen(urllib.request.Request(
            "https://query1.finance.yahoo.com/v8/finance/chart/CL=F?interval=5m&range=1d", headers=headers
        ), timeout=7).read().decode("utf-8"))
        fx_raw = json.loads(urllib.request.urlopen(urllib.request.Request(
            "https://query1.finance.yahoo.com/v8/finance/chart/INR=X?interval=5m&range=1d", headers=headers
        ), timeout=7).read().decode("utf-8"))
    except Exception as exc:
        if cached:
            out = dict(cached[1])
            out["cached"] = True
            return out
        return {"ok": False, "error": f"Chart feed unavailable: {exc}"}

    try:
        cl_res = cl_raw["chart"]["result"][0]
        fx_res = fx_raw["chart"]["result"][0]
        cl_price = float(cl_res["meta"].get("regularMarketPrice") or 0)
        fx_price = float(fx_res["meta"].get("regularMarketPrice") or 0)
        ts_list = cl_res.get("timestamp") or []
        quote_d = (cl_res.get("indicators", {}).get("quote") or [{}])[0]
        opens = quote_d.get("open") or []
        highs = quote_d.get("high") or []
        lows = quote_d.get("low") or []
        closes = quote_d.get("close") or []
    except Exception as exc:
        return {"ok": False, "error": f"Malformed chart feed: {exc}"}

    # Anchor basis factor to live Groww MCX INR spot
    base = _fetch_groww_mcx_page(cfg["base_slug"], timeout=6.0)
    lp = (base or {}).get("livePriceDetails") or {}
    mcx_spot = float(lp.get("ltp") or 0)
    mcx_prev = float(lp.get("close") or 0)
    mcx_open = float(lp.get("open") or 0)
    mcx_high = float(lp.get("high") or 0)
    mcx_low = float(lp.get("low") or 0)
    mcx_chg = float(lp.get("dayChange") or (mcx_spot - mcx_prev if mcx_prev else 0))
    mcx_chg_pct = round((mcx_chg / mcx_prev) * 100.0, 2) if mcx_prev > 0 else 0.0

    raw_inr_last = cl_price * fx_price
    basis = (mcx_spot / raw_inr_last) if (mcx_spot > 0 and raw_inr_last > 0) else 1.0
    mult = fx_price * basis

    bars = []
    for i, ts in enumerate(ts_list):
        if i >= len(opens) or opens[i] is None or highs[i] is None or lows[i] is None or closes[i] is None:
            continue
        dt_i = datetime.fromtimestamp(ts, tz=IST)
        bars.append({
            "t": int(ts),
            "time": dt_i.strftime("%H:%M"),
            "o": round(float(opens[i]) * mult, 1),
            "h": round(float(highs[i]) * mult, 1),
            "l": round(float(lows[i]) * mult, 1),
            "c": round(float(closes[i]) * mult, 1),
        })

    if mcx_spot > 0 and bars:
        # Snap latest close to exact MCX live LTP
        bars[-1]["c"] = round(mcx_spot, 1)
        bars[-1]["h"] = max(bars[-1]["h"], round(mcx_spot, 1))
        bars[-1]["l"] = min(bars[-1]["l"], round(mcx_spot, 1))

    payload = {
        "ok": True,
        "symbol": sym_u,
        "exchange": "MCX",
        "source": "CL=F×INR anchored to Groww MCX",
        "spot": round(mcx_spot or (bars[-1]["c"] if bars else 0), 2),
        "prevClose": round(mcx_prev, 2),
        "dayOpen": round(mcx_open, 2),
        "dayHigh": round(mcx_high, 2),
        "dayLow": round(mcx_low, 2),
        "dayChange": round(mcx_chg, 2),
        "dayChangePct": mcx_chg_pct,
        "basis": round(basis, 4),
        "usdInr": round(fx_price, 2),
        "wtiUsd": round(cl_price, 2),
        "timestamp": datetime.now(IST).strftime("%H:%M:%S"),
        "bars": bars,
    }
    _MCX_CHART_CACHE[sym_u] = (now_ts, payload)
    return payload


_MCX_CANDLES_CACHE: dict[str, tuple[float, dict]] = {}


def fetch_mcx_candles_payload(sym_u: str, tf: str = "5m", rng: str = "Max") -> dict:
    """Return index.html-compatible candles payload for MCX CRUDEOIL / CRUDEOILM.
    Fetches live multi-day CL=F (WTI Crude) x INR=X candles from Yahoo Finance anchored to
    Groww's live MCX INR spot so ALL index.html drawing tools, indicators, replay, zoom,
    and OI S/R overlays work identically for Crude Oil.
    """
    sym_u = sym_u.upper()
    tf_norm = (tf or "5m").strip().lower()
    yf_int_map = {
        "1m": ("1m", "5d"),
        "5m": ("5m", "1mo"),
        "15m": ("15m", "1mo"),
        "30m": ("30m", "1mo"),
        "1h": ("60m", "3mo"),
        "1d": ("1d", "2y"),
        "1w": ("1wk", "5y"),
        "1mo": ("1mo", "5y"),
    }
    yf_int, yf_rng = yf_int_map.get(tf_norm, ("5m", "1mo"))
    now_ts = time.time()
    ckey = f"{sym_u}:{tf_norm}"
    cached = _MCX_CANDLES_CACHE.get(ckey)
    if cached and (now_ts - cached[0]) < 25.0:
        return cached[1]

    cfg = _MCX_OC_CONFIG[sym_u]
    headers = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}
    try:
        cl_raw = json.loads(urllib.request.urlopen(urllib.request.Request(
            f"https://query1.finance.yahoo.com/v8/finance/chart/CL=F?interval={yf_int}&range={yf_rng}", headers=headers
        ), timeout=8).read().decode("utf-8"))
        fx_raw = json.loads(urllib.request.urlopen(urllib.request.Request(
            "https://query1.finance.yahoo.com/v8/finance/chart/INR=X?interval=1d&range=5d", headers=headers
        ), timeout=7).read().decode("utf-8"))
        cl_res = cl_raw["chart"]["result"][0]
        fx_res = fx_raw["chart"]["result"][0]
        cl_price = float(cl_res["meta"].get("regularMarketPrice") or 0)
        fx_price = float(fx_res["meta"].get("regularMarketPrice") or 85.0)
        ts_list = cl_res.get("timestamp") or []
        qd = (cl_res.get("indicators", {}).get("quote") or [{}])[0]
        opens, highs, lows, closes, vols = qd.get("open") or [], qd.get("high") or [], qd.get("low") or [], qd.get("close") or [], qd.get("volume") or []
    except Exception:
        if cached:
            return cached[1]
        return {"symbol": sym_u, "label": sym_u, "name": f"MCX {sym_u}", "hasVolume": False, "tf": tf_norm, "range": rng, "startDate": "", "sessionDate": "", "prevClose": None, "count": 0, "candles": []}

    base = _fetch_groww_mcx_page(cfg["base_slug"], timeout=6.0)
    lp = (base or {}).get("livePriceDetails") or {}
    mcx_spot = float(lp.get("ltp") or 0)
    mcx_prev = float(lp.get("close") or 0)
    raw_last = cl_price * fx_price
    basis = (mcx_spot / raw_last) if (mcx_spot > 0 and raw_last > 0) else 1.0
    mult = fx_price * basis

    candles = []
    is_intraday = tf_norm not in ("1d", "1w", "1mo")
    for i, ts in enumerate(ts_list):
        if i >= len(opens) or opens[i] is None or highs[i] is None or lows[i] is None or closes[i] is None:
            continue
        dt_i = datetime.fromtimestamp(ts, tz=IST)
        if is_intraday:
            # Strict MCX India session hours: Mon-Fri 09:00 AM - 11:30 PM IST
            if dt_i.weekday() >= 5:
                continue
            t_s = dt_i.strftime("%H:%M")
            if not ("09:00" <= t_s <= "23:30"):
                continue
        else:
            t_s = "00:00"
        d_s = dt_i.strftime("%Y-%m-%d")
        ts_s = d_s if not is_intraday else f"{d_s} {t_s}"
        candles.append({
            "ts": ts_s,
            "date": d_s,
            "time": t_s,
            "open": round(float(opens[i]) * mult, 2),
            "high": round(float(highs[i]) * mult, 2),
            "low": round(float(lows[i]) * mult, 2),
            "close": round(float(closes[i]) * mult, 2),
            "volume": int(vols[i] or 0) if i < len(vols) and vols[i] is not None else 0,
        })

    if mcx_spot > 0 and candles:
        candles[-1]["close"] = round(mcx_spot, 2)
        candles[-1]["high"] = max(candles[-1]["high"], round(mcx_spot, 2))
        candles[-1]["low"] = min(candles[-1]["low"], round(mcx_spot, 2))

    label = "MCX CRUDE OIL" if sym_u == "CRUDEOIL" else "MCX CRUDE OIL MINI"
    name = "MCX Crude Oil (100 bbl, INR)" if sym_u == "CRUDEOIL" else "MCX Crude Oil Mini (10 bbl, INR)"
    payload = {
        "symbol": sym_u,
        "label": label,
        "name": name,
        "hasVolume": True,
        "tf": tf_norm,
        "range": rng,
        "startDate": candles[0]["date"] if candles else "",
        "sessionDate": candles[-1]["date"] if candles else "",
        "prevClose": round(mcx_prev, 2) if mcx_prev > 0 else None,
        "count": len(candles),
        "candles": candles,
    }
    _MCX_CANDLES_CACHE[ckey] = (now_ts, payload)
    return payload


def fetch_mcx_meta(sym_u: str) -> dict:
    p = fetch_mcx_candles_payload(sym_u, tf="1d", rng="Max")
    cs = p.get("candles") or []
    lo = min((c["low"] for c in cs), default=0)
    hi = max((c["high"] for c in cs), default=0)
    return {
        "symbol": sym_u,
        "label": p["label"],
        "name": p["name"],
        "color": "#f59e0b" if sym_u == "CRUDEOIL" else "#fb923c",
        "hasVolume": True,
        "minDate": p["startDate"],
        "maxDate": p["sessionDate"],
        "tradingDays": len(cs),
        "total1mRows": len(cs),
        "allTimeLow": round(float(lo), 2),
        "allTimeHigh": round(float(hi), 2),
        "latestClose": cs[-1]["close"] if cs else None,
        "prevClose": p["prevClose"],
    }


_MCX_LIVE_CACHE: dict[str, tuple[float, dict]] = {}


def fetch_mcx_live(sym_u: str) -> dict:
    """Real-time MCX live quote matching fetch_live_quote() schema exactly.
    Pulls Groww's live MCX INR price directly (3s cache, no Yahoo 10-min delay) so
    index.html displays live Price, Change, Change%, and updates the current candle in real time.
    """
    sym_u = (sym_u or "CRUDEOIL").strip().upper()
    if sym_u not in _MCX_OC_CONFIG:
        return {"ok": False, "error": f"Not an MCX symbol: {sym_u}"}
    now_ts = time.time()
    cached = _MCX_LIVE_CACHE.get(sym_u)
    if cached and (now_ts - cached[0]) < 3.0:
        return cached[1]

    cfg = _MCX_OC_CONFIG[sym_u]
    base = _fetch_groww_mcx_page(cfg["base_slug"], timeout=5.5)
    lp = (base or {}).get("livePriceDetails") or {}
    if not lp or not lp.get("ltp"):
        if cached:
            return cached[1]
        return {"ok": False, "error": f"{sym_u} live MCX price unavailable"}

    spot = round(float(lp.get("ltp") or 0), 2)
    prev_c = round(float(lp.get("close") or 0), 2)
    day_o = round(float(lp.get("open") or spot), 2)
    day_h = round(float(lp.get("high") or spot), 2)
    day_l = round(float(lp.get("low") or spot), 2)
    chg = round(float(lp.get("dayChange") if lp.get("dayChange") is not None else (spot - prev_c)), 2)
    chg_pct = round((chg / prev_c) * 100.0, 2) if prev_c > 0 else 0.0
    vol = int(lp.get("volume") or 0)

    now_ist = datetime.now(IST)
    today_str = now_ist.strftime("%Y-%m-%d")
    time_str = now_ist.strftime("%H:%M")
    # Snap current candle bucket to 1m ts
    ts_str = f"{today_str} {time_str}"
    is_open = (now_ist.weekday() < 5) and ("09:00" <= time_str <= "23:30")

    live_bar = {
        "ts": ts_str,
        "date": today_str,
        "time": time_str,
        "open": spot,
        "high": spot,
        "low": spot,
        "close": spot,
        "volume": 0,
    }
    payload = {
        "ok": True,
        "symbol": sym_u,
        "source": "groww-mcx",
        "marketOpen": is_open,
        "ts": ts_str,
        "date": today_str,
        "time": time_str,
        "open": day_o,
        "high": day_h,
        "low": day_l,
        "close": spot,
        "price": spot,
        "volume": vol,
        "prevClose": prev_c if prev_c > 0 else None,
        "change": chg,
        "changePct": chg_pct,
        "recentBars": [live_bar],
    }
    _MCX_LIVE_CACHE[sym_u] = (now_ts, payload)
    return payload


def _fetch_groww_mcx_page(slug: str, timeout: float = 6.0) -> dict | None:
    """Fetch public Groww MCX commodity/option page and extract embedded staticData JSON."""
    url = f"https://groww.in/commodities/{slug}"
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml",
    }
    try:
        resp = urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=timeout)
        html = resp.read().decode("utf-8", errors="ignore")
        m = _MCX_NEXT_DATA_RE.search(html)
        if not m:
            return None
        data = json.loads(m.group(1))
        return (data.get("props") or {}).get("pageProps", {}).get("staticData") or None
    except Exception:
        return None


def _discover_mcx_option_expiries(sym_u: str) -> list[str]:
    """Discover upcoming MCX option expiry dates (YYYY-MM-DD) via Groww public search API."""
    now_ts = time.time()
    cached = _MCX_EXPIRY_CACHE.get(sym_u)
    if cached and (now_ts - cached[0]) < 1800.0 and cached[1]:
        return cached[1]
    cfg = _MCX_OC_CONFIG[sym_u]
    today_str = datetime.now(IST).strftime("%Y-%m-%d")
    found: set[str] = set()
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        "Accept": "application/json",
        "Referer": "https://groww.in/",
    }
    for q in (cfg["search_q"], f"{sym_u.lower()} ce", f"{sym_u.lower()} pe"):
        try:
            url = f"https://groww.in/v1/api/search/v3/query/global/st_p_query?page=0&query={quote(q)}&size=15"
            raw = json.loads(urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=5).read().decode("utf-8"))
            for item in (raw.get("data") or {}).get("content") or []:
                if (item.get("exchange") or "").upper() != "MCX":
                    continue
                exp = str(item.get("expiry") or "")
                sid = str(item.get("search_id") or "").lower()
                if len(exp) == 10 and exp >= today_str and sid.startswith(cfg["base_slug"]):
                    found.add(exp)
        except Exception:
            continue
    exps = sorted(found)
    if exps:
        _MCX_EXPIRY_CACHE[sym_u] = (now_ts, exps)
    return exps


def fetch_mcx_option_chain(sym_u: str, expiry: str = "", force: bool = False) -> dict:
    """Live MCX option chain for CRUDEOIL / CRUDEOILM using Groww public commodity pages.
    Returns the exact same schema as Groww index option chains so all Draft features work identically.
    Cached for 12s per symbol+expiry to keep live polling instant and respectful.
    """
    cfg = _MCX_OC_CONFIG[sym_u]
    now_ts = time.time()
    cache_key = f"{sym_u}:{expiry or 'nearest'}"
    cached = _DRAFT_OC_CACHE.get(cache_key)
    if cached and (now_ts - cached[0]) < 12.0 and not force:
        out = dict(cached[1])
        out["cached"] = True
        return out

    base = _fetch_groww_mcx_page(cfg["base_slug"], timeout=7.0)
    if not base or not base.get("livePriceDetails"):
        if cached:
            out = dict(cached[1])
            out["cached"] = True
            return out
        return {"ok": False, "error": f"{sym_u} live MCX feed unavailable"}

    live = base["livePriceDetails"]
    spot = float(live.get("ltp") or live.get("close") or 0)
    prev_c = float(live.get("close") or 0)
    day_chg = float(live.get("dayChange") or 0)
    if day_chg == 0 and prev_c > 0 and spot > 0:
        day_chg = spot - prev_c
    day_chg_pct = round((day_chg / prev_c) * 100.0, 2) if prev_c > 0 else 0.0

    expiries = _discover_mcx_option_expiries(sym_u)
    selected_exp = expiry if (expiry and expiry in expiries) else (expiries[0] if expiries else "")
    if not selected_exp:
        return {"ok": False, "error": f"{sym_u} option expiry not found"}

    try:
        exp_dt = datetime.strptime(selected_exp, "%Y-%m-%d").replace(hour=23, minute=30, tzinfo=IST)
        exp_code = exp_dt.strftime("%d%b%y").lower()  # e.g. 15jan27
        diff_sec = max(60.0, (exp_dt - datetime.now(IST)).total_seconds())
        t_years = diff_sec / (365.0 * 86400.0)
    except Exception:
        return {"ok": False, "error": f"{sym_u} invalid expiry {selected_exp}"}

    step = int(cfg["step"])
    atm = int(round(spot / step) * step) if spot > 0 else 0
    strikes = [atm + i * step for i in range(-8, 9) if atm + i * step > 0]
    tasks = []
    for k in strikes:
        tasks.append((k, "CE", f"{cfg['base_slug']}{exp_code}{k}ce"))
        tasks.append((k, "PE", f"{cfg['base_slug']}{exp_code}{k}pe"))

    def _worker(item):
        k, typ, slug = item
        sd = _fetch_groww_mcx_page(slug, timeout=5.5)
        lp = (sd or {}).get("livePriceDetails") or {}
        if not lp:
            return k, typ, None
        return k, typ, lp

    by_strike: dict[int, dict] = {k: {"ce": {}, "pe": {}} for k in strikes}
    with ThreadPoolExecutor(max_workers=12) as ex:
        for k, typ, lp in ex.map(_worker, tasks):
            if lp:
                by_strike[k][typ.lower()] = lp

    rows = []
    for k in sorted(by_strike.keys()):
        ce = by_strike[k]["ce"]
        pe = by_strike[k]["pe"]
        if not ce and not pe:
            continue
        ce_ltp = round(float(ce.get("ltp") or 0), 2)
        pe_ltp = round(float(pe.get("ltp") or 0), 2)
        ce_oi = int(ce.get("openInterest") or 0)
        pe_oi = int(pe.get("openInterest") or 0)
        ce_prev_oi = int(ce.get("prevOpenInterest") or 0)
        pe_prev_oi = int(pe.get("prevOpenInterest") or 0)
        ce_chg_oi = int(ce.get("oiDayChange") if ce.get("oiDayChange") is not None else (ce_oi - ce_prev_oi))
        pe_chg_oi = int(pe.get("oiDayChange") if pe.get("oiDayChange") is not None else (pe_oi - pe_prev_oi))
        ce_iv = _bs_implied_vol(spot, float(k), t_years, ce_ltp, True) if (t_years > 0 and ce_ltp > 0) else 0.0
        pe_iv = _bs_implied_vol(spot, float(k), t_years, pe_ltp, False) if (t_years > 0 and pe_ltp > 0) else 0.0
        rows.append({
            "strike": float(k),
            "ceLtp": ce_ltp,
            "ceChg": round(float(ce.get("dayChange") or 0), 2),
            "ceIv": ce_iv,
            "ceOi": ce_oi,
            "ceChgOi": ce_chg_oi,
            "peLtp": pe_ltp,
            "peChg": round(float(pe.get("dayChange") or 0), 2),
            "peIv": pe_iv,
            "peOi": pe_oi,
            "peChgOi": pe_chg_oi,
        })

    if not rows:
        if cached:
            out = dict(cached[1])
            out["cached"] = True
            return out
        return {"ok": False, "error": f"{sym_u} option chain returned no strikes"}

    atm_row = min(rows, key=lambda r: abs(r["strike"] - spot)) if spot else rows[len(rows) // 2]
    ts_in = live.get("tsInMillis")
    ts_str = datetime.fromtimestamp(ts_in, tz=IST).strftime("%H:%M:%S") if ts_in else datetime.now(IST).strftime("%H:%M:%S")
    payload = {
        "ok": True,
        "symbol": sym_u,
        "exchange": "MCX",
        "source": "groww-mcx",
        "cached": False,
        "spot": round(spot, 2),
        "dayChange": round(day_chg, 2),
        "dayChangePct": round(day_chg_pct, 2),
        "expiry": selected_exp,
        "expiries": expiries[:6],
        "atmStrike": atm_row["strike"] if atm_row else 0,
        "timestamp": ts_str,
        "rows": rows,
    }
    _DRAFT_OC_CACHE[cache_key] = (now_ts, payload)
    _DRAFT_OC_CACHE[f"{sym_u}:{selected_exp}"] = (now_ts, payload)
    _record_oi_snapshot(sym_u, selected_exp, spot, rows, now_ts)
    return payload


def fetch_live_draft_chain(sym: str, expiry: str = "", force: bool = False) -> dict:
    """Fast live option chain for Paper Trade / Draft Portfolios (2s cache per symbol+expiry).
    Uses Groww public endpoint for the 5 indices (all strikes incl. deep OTM), MCX public pages for CRUDEOIL/CRUDEOILM, and NSE fallback for stocks.
    """
    sym_u = (sym or "NIFTY").strip().upper()
    if sym_u in _MCX_OC_CONFIG:
        return fetch_mcx_option_chain(sym_u, expiry=expiry, force=force)
    slug = _GROWW_OC_SLUGS.get(sym_u)
    if not slug:
        res = fetch_nse_option_chain(sym_u, expiry=expiry, force=force)
        if not res.get("ok"):
            return res
        return {
            "ok": True,
            "symbol": sym_u,
            "source": "nse",
            "cached": res.get("cached", False),
            "spot": float(res.get("underlying") or 0),
            "dayChange": 0.0,
            "dayChangePct": 0.0,
            "expiry": res.get("expiry") or "",
            "expiries": res.get("expiries") or [],
            "atmStrike": res.get("atmStrike") or 0,
            "timestamp": res.get("timestamp") or "",
            "rows": res.get("rows") or [],
        }

    now_ts = time.time()
    cache_key = f"{sym_u}:{expiry or 'nearest'}"
    cached = _DRAFT_OC_CACHE.get(cache_key)
    if cached and (now_ts - cached[0]) < 2.0 and not force:
        out = dict(cached[1])
        out["cached"] = True
        return out

    url = f"https://groww.in/v1/api/option_chain_service/v1/option_chain/derivatives/{slug}"
    if expiry:
        url += f"?expiry={quote(expiry)}"
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        "Accept": "application/json",
    }
    try:
        resp = urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=8)
        raw_data = json.loads(resp.read().decode("utf-8"))
    except Exception as exc:
        if cached:
            out = dict(cached[1])
            out["cached"] = True
            return out
        return {"ok": False, "error": f"{sym_u} live chain unavailable ({exc})"}

    oc = raw_data.get("optionChain") or {}
    exp_dto = oc.get("expiryDetailsDto") or {}
    expiries = exp_dto.get("expiryDates") or []
    selected_exp = exp_dto.get("currentExpiry") or (expiry if expiry in expiries else (expiries[0] if expiries else ""))
    live = raw_data.get("livePrice") or {}
    spot = float(live.get("value") or live.get("close") or 0)
    day_chg = float(live.get("dayChange") or 0)
    day_chg_pct = float(live.get("dayChangePerc") or 0)
    if day_chg == 0 and live.get("close") and spot:
        prev_c = float(live.get("close") or 0)
        if prev_c > 0 and abs(prev_c - spot) > 1e-6:
            day_chg = round(spot - prev_c, 2)
            day_chg_pct = round((day_chg / prev_c) * 100.0, 2)

    t_years = 0.0
    try:
        exp_dt = datetime.strptime(selected_exp, "%Y-%m-%d").replace(hour=15, minute=30, tzinfo=IST)
        diff_sec = max(60.0, (exp_dt - datetime.now(IST)).total_seconds())
        t_years = diff_sec / (365.0 * 86400.0)
    except Exception:
        t_years = 0.0

    rows = []
    for item in (oc.get("optionChains") or []):
        ce = item.get("callOption") or {}
        pe = item.get("putOption") or {}
        strike_raw = ce.get("strikePrice") or pe.get("strikePrice") or 0
        k = float(strike_raw) / 100.0 if strike_raw else 0.0
        if k <= 0:
            continue
        ce_oi = int(ce.get("openInterest") or 0)
        pe_oi = int(pe.get("openInterest") or 0)
        ce_prev_oi = int(ce.get("prevOpenInterest") or 0)
        pe_prev_oi = int(pe.get("prevOpenInterest") or 0)
        ce_ltp = round(float(ce.get("ltp") or 0), 2)
        pe_ltp = round(float(pe.get("ltp") or 0), 2)
        ce_iv_raw = float(ce.get("impliedVolatility") or 0)
        pe_iv_raw = float(pe.get("impliedVolatility") or 0)
        ce_iv = round(ce_iv_raw, 1) if ce_iv_raw > 0 else (_bs_implied_vol(spot, k, t_years, ce_ltp, True) if (t_years > 0 and ce_ltp > 0) else 0.0)
        pe_iv = round(pe_iv_raw, 1) if pe_iv_raw > 0 else (_bs_implied_vol(spot, k, t_years, pe_ltp, False) if (t_years > 0 and pe_ltp > 0) else 0.0)
        rows.append({
            "strike": k,
            "ceLtp": ce_ltp,
            "ceChg": round(float(ce.get("dayChange") or 0), 2),
            "ceIv": ce_iv,
            "ceOi": ce_oi,
            "ceChgOi": ce_oi - ce_prev_oi,
            "peLtp": pe_ltp,
            "peChg": round(float(pe.get("dayChange") or 0), 2),
            "peIv": pe_iv,
            "peOi": pe_oi,
            "peChgOi": pe_oi - pe_prev_oi,
        })

    rows.sort(key=lambda r: r["strike"])
    atm_row = min(rows, key=lambda r: abs(r["strike"] - spot)) if (rows and spot) else (rows[len(rows) // 2] if rows else None)
    ts_in = live.get("tsInMillis")
    ts_str = datetime.fromtimestamp(ts_in, tz=IST).strftime("%H:%M:%S") if ts_in else datetime.now(IST).strftime("%H:%M:%S")
    payload = {
        "ok": True,
        "symbol": sym_u,
        "source": "groww",
        "cached": False,
        "spot": round(spot, 2),
        "dayChange": round(day_chg, 2),
        "dayChangePct": round(day_chg_pct, 2),
        "expiry": selected_exp,
        "expiries": expiries[:10],
        "atmStrike": atm_row["strike"] if atm_row else 0,
        "timestamp": ts_str,
        "rows": rows,
    }
    _DRAFT_OC_CACHE[cache_key] = (now_ts, payload)
    _DRAFT_OC_CACHE[f"{sym_u}:{selected_exp}"] = (now_ts, payload)
    _record_oi_snapshot(sym_u, selected_exp, spot, rows, now_ts)
    return payload


_REF925_CACHE: dict[str, tuple[str, float, str]] = {}


def fetch_ref_925_level(symbols: dict[str, dict], sym: str) -> dict:
    """Return today's (or latest session's) 09:25 5m candle close as a major directional reference level."""
    sym_u = (sym or "NIFTY").strip().upper()
    if sym_u in _MCX_OC_CONFIG:
        return {"ok": False, "symbol": sym_u, "error": "MCX session starts 09:00 IST — no NSE 09:25 candle"}
    today_str = datetime.now(IST).strftime("%Y-%m-%d")
    cached = _REF925_CACHE.get(sym_u)
    if cached and cached[0] == today_str:
        return {"ok": True, "symbol": sym_u, "date": cached[0], "close925": cached[1], "source": cached[2]}

    # 1. Try today's live intraday bars first
    try:
        live = fetch_live_quote(sym_u)
        if live.get("ok") and live.get("date") == today_str:
            bars = live.get("recentBars") or []
            # Find 09:25..09:29 1m bars -> close of 09:29 (or last available >=09:25 & <=09:29)
            cands = [b for b in bars if b.get("date") == today_str and "09:25" <= (b.get("time") or "") <= "09:29"]
            if cands:
                val = round(float(cands[-1]["close"]), 2)
                _REF925_CACHE[sym_u] = (today_str, val, "live")
                return {"ok": True, "symbol": sym_u, "date": today_str, "close925": val, "source": "live"}
            exact = [b for b in bars if b.get("date") == today_str and (b.get("time") or "") == "09:25"]
            if exact:
                val = round(float(exact[-1]["close"]), 2)
                _REF925_CACHE[sym_u] = (today_str, val, "live")
                return {"ok": True, "symbol": sym_u, "date": today_str, "close925": val, "source": "live"}
    except Exception:
        pass

    # 2. Fallback to SQLite candles_5m latest 09:25 candle
    if sym_u in symbols:
        conn = None
        try:
            conn = get_conn(symbols, sym_u)
            row = conn.execute(
                "SELECT date, close FROM candles_5m WHERE time = '09:25' ORDER BY date DESC LIMIT 1"
            ).fetchone()
            if row and row[1] is not None:
                return {"ok": True, "symbol": sym_u, "date": row[0], "close925": round(float(row[1]), 2), "source": "db"}
        except Exception:
            pass
        finally:
            if conn:
                conn.close()
    return {"ok": False, "symbol": sym_u, "error": "09:25 candle not available yet"}


def fetch_bse_sensex_option_chain(expiry: str = "", force: bool = False) -> dict:
    """Respectful, strictly cached (5 min) BSE SENSEX option-chain reader via Groww public endpoint."""
    global _OC_LAST_FETCH
    now_ts = time.time()
    cache_key = f"SENSEX:{expiry or 'nearest'}"
    cached = _OC_CACHE.get(cache_key)
    raw_data = None
    from_cache = False

    if cached and (now_ts - cached[0]) < 300.0 and not force:
        raw_data = cached[1]
        from_cache = True
    else:
        if (now_ts - _OC_LAST_FETCH) < 5.0 and cached:
            raw_data = cached[1]
            from_cache = True
        else:
            _OC_LAST_FETCH = now_ts
            url = "https://groww.in/v1/api/option_chain_service/v1/option_chain/derivatives/sp-bse-sensex"
            if expiry:
                url += f"?expiry={quote(expiry)}"
            headers = {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
                "Accept": "application/json",
            }
            try:
                resp = urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=12)
                raw_data = json.loads(resp.read().decode("utf-8"))
                oc = raw_data.get("optionChain") or {}
                if not oc.get("optionChains"):
                    return {"ok": False, "error": "No SENSEX option chain rows returned."}
                exp_cur = (oc.get("expiryDetailsDto") or {}).get("currentExpiry") or expiry or "nearest"
                _OC_CACHE[cache_key] = (now_ts, raw_data)
                _OC_CACHE[f"SENSEX:{exp_cur}"] = (now_ts, raw_data)
            except Exception as exc:
                if cached:
                    raw_data = cached[1]
                    from_cache = True
                else:
                    return {"ok": False, "error": f"BSE SENSEX option chain unavailable ({exc})."}

    oc = raw_data.get("optionChain") or {}
    exp_dto = oc.get("expiryDetailsDto") or {}
    expiries = exp_dto.get("expiryDates") or []
    selected_exp = exp_dto.get("currentExpiry") or (expiry if expiry in expiries else (expiries[0] if expiries else ""))
    live = raw_data.get("livePrice") or {}
    underlying = float(live.get("value") or live.get("close") or 0)
    raw_items = oc.get("optionChains") or []

    # Time to expiry in years for Black-Scholes IV (expiry close 15:30 IST)
    t_years = 0.0
    try:
        exp_dt = datetime.strptime(selected_exp, "%Y-%m-%d").replace(hour=15, minute=30, tzinfo=IST)
        diff_sec = max(60.0, (exp_dt - datetime.now(IST)).total_seconds())
        t_years = diff_sec / (365.0 * 86400.0)
    except Exception:
        t_years = 0.0

    all_rows = []
    tot_ce_oi = 0
    tot_pe_oi = 0
    for item in raw_items:
        ce = item.get("callOption") or {}
        pe = item.get("putOption") or {}
        strike_raw = ce.get("strikePrice") or pe.get("strikePrice") or 0
        k = float(strike_raw) / 100.0 if strike_raw else 0.0
        if k <= 0:
            continue
        ce_oi = int(ce.get("openInterest") or 0)
        pe_oi = int(pe.get("openInterest") or 0)
        ce_prev_oi = int(ce.get("prevOpenInterest") or 0)
        pe_prev_oi = int(pe.get("prevOpenInterest") or 0)
        ce_ltp = round(float(ce.get("ltp") or 0), 2)
        pe_ltp = round(float(pe.get("ltp") or 0), 2)
        ce_iv_raw = float(ce.get("impliedVolatility") or 0)
        pe_iv_raw = float(pe.get("impliedVolatility") or 0)
        ce_iv = round(ce_iv_raw, 1) if ce_iv_raw > 0 else (_bs_implied_vol(underlying, k, t_years, ce_ltp, True) if t_years > 0 else 0.0)
        pe_iv = round(pe_iv_raw, 1) if pe_iv_raw > 0 else (_bs_implied_vol(underlying, k, t_years, pe_ltp, False) if t_years > 0 else 0.0)
        tot_ce_oi += ce_oi
        tot_pe_oi += pe_oi
        all_rows.append({
            "strike": k,
            "ceOi": ce_oi,
            "ceChgOi": ce_oi - ce_prev_oi,
            "ceIv": ce_iv,
            "ceLtp": ce_ltp,
            "peOi": pe_oi,
            "peChgOi": pe_oi - pe_prev_oi,
            "peIv": pe_iv,
            "peLtp": pe_ltp,
        })

    all_rows.sort(key=lambda r: r["strike"])
    if not all_rows:
        return {"ok": False, "error": f"No SENSEX strike rows ({selected_exp})."}

    atm_row = min(all_rows, key=lambda r: abs(r["strike"] - underlying)) if underlying else all_rows[len(all_rows) // 2]
    atm_idx = all_rows.index(atm_row)
    lo_i = max(0, atm_idx - 12)
    hi_i = min(len(all_rows), atm_idx + 13)
    window_rows = all_rows[lo_i:hi_i]

    top_ce = max(all_rows, key=lambda r: r["ceOi"])
    top_pe = max(all_rows, key=lambda r: r["peOi"])
    pcr = round(tot_pe_oi / tot_ce_oi, 2) if tot_ce_oi > 0 else None
    max_pain = _compute_max_pain(all_rows)
    ts_in = live.get("tsInMillis")
    ts_str = datetime.fromtimestamp(ts_in, tz=IST).strftime("%d-%b-%Y %H:%M:%S") if ts_in else datetime.now(IST).strftime("%d-%b-%Y %H:%M:%S")

    return {
        "ok": True,
        "symbol": "SENSEX",
        "cached": from_cache,
        "underlying": round(underlying, 2),
        "expiry": selected_exp,
        "expiries": expiries[:8],
        "atmStrike": atm_row["strike"],
        "pcr": pcr,
        "maxPain": max_pain,
        "topCeOiStrike": top_ce["strike"],
        "topPeOiStrike": top_pe["strike"],
        "totalCeOi": tot_ce_oi,
        "totalPeOi": tot_pe_oi,
        "timestamp": ts_str,
        "rows": window_rows,
    }


def fetch_nse_option_chain(sym: str, expiry: str = "", force: bool = False) -> dict:
    """Respectful, strictly cached (5 min) NSE public option-chain reader.
    Does not auto-poll, does not bypass blocks/challenges, and enforces a 5s global cooldown.
    """
    global _OC_LAST_FETCH
    sym_u = sym.strip().upper()
    if sym_u == "SENSEX":
        return fetch_bse_sensex_option_chain(expiry=expiry, force=force)

    now_ts = time.time()
    cache_key = f"{sym_u}:{expiry or 'nearest'}"
    cached = _OC_CACHE.get(cache_key)
    raw_data = None
    from_cache = False
    expiries_list = []

    if cached and (now_ts - cached[0]) < 300.0 and not force:
        raw_data, expiries_list = cached[1]
        from_cache = True
    else:
        # Respectful global cooldown (5 seconds between upstream NSE requests)
        if (now_ts - _OC_LAST_FETCH) < 5.0 and cached:
            raw_data, expiries_list = cached[1]
            from_cache = True
        else:
            _OC_LAST_FETCH = now_ts
            cj = CookieJar()
            opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
            headers = {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
                "Accept": "application/json, text/plain, */*",
                "Accept-Language": "en-US,en;q=0.9",
                "Referer": "https://www.nseindia.in/option-chain",
            }
            try:
                opener.open(urllib.request.Request("https://www.nseindia.in/option-chain", headers=headers), timeout=10).read()
                info_url = f"https://www.nseindia.in/api/option-chain-contract-info?symbol={quote(sym_u)}"
                info = json.loads(opener.open(urllib.request.Request(info_url, headers=headers), timeout=10).read().decode("utf-8"))
                expiries_list = info.get("expiryDates") or []
                target_exp = expiry if (expiry and expiry in expiries_list) else (expiries_list[0] if expiries_list else "")
                if not target_exp:
                    return {"ok": False, "error": f"No active F&O expiries found on NSE for {sym_u}."}
                oc_type = "Indices" if sym_u in NSE_INDICES else "Equity"
                api_url = f"https://www.nseindia.in/api/option-chain-v3?type={oc_type}&symbol={quote(sym_u)}&expiry={quote(target_exp)}"
                resp = opener.open(urllib.request.Request(api_url, headers=headers), timeout=12)
                raw_data = json.loads(resp.read().decode("utf-8"))
                if not raw_data.get("records"):
                    return {"ok": False, "error": f"No F&O option chain returned by NSE for {sym_u}."}
                _OC_CACHE[cache_key] = (now_ts, (raw_data, expiries_list))
                _OC_CACHE[f"{sym_u}:{target_exp}"] = (now_ts, (raw_data, expiries_list))
            except Exception as exc:
                if cached:
                    raw_data, expiries_list = cached[1]
                    from_cache = True
                else:
                    return {
                        "ok": False,
                        "error": f"NSE public endpoint unavailable/throttled ({exc}). Please wait a moment and try again manually.",
                    }

    records = raw_data.get("records", {})
    expiries = expiries_list or records.get("expiryDates") or []
    selected_exp = expiry if (expiry and expiry in expiries) else (expiries[0] if expiries else "")
    underlying = float(records.get("underlyingValue") or 0)
    raw_items = records.get("data") or []

    by_strike: dict[float, dict] = {}
    tot_ce_oi = 0
    tot_pe_oi = 0
    for item in raw_items:
        # option-chain-v3 already filters server-side by expiry (expiryDate may be omitted or named expiryDates)
        item_exp = item.get("expiryDate") or item.get("expiryDates")
        if selected_exp and item_exp and item_exp != selected_exp:
            continue
        k = float(item.get("strikePrice") or 0)
        if k <= 0:
            continue
        ce = item.get("CE") or {}
        pe = item.get("PE") or {}
        ce_oi = int(ce.get("openInterest") or 0)
        pe_oi = int(pe.get("openInterest") or 0)
        tot_ce_oi += ce_oi
        tot_pe_oi += pe_oi
        by_strike[k] = {
            "strike": k,
            "ceOi": ce_oi,
            "ceChgOi": int(ce.get("changeinOpenInterest") or 0),
            "ceIv": round(float(ce.get("impliedVolatility") or 0), 1),
            "ceLtp": round(float(ce.get("lastPrice") or 0), 2),
            "peOi": pe_oi,
            "peChgOi": int(pe.get("changeinOpenInterest") or 0),
            "peIv": round(float(pe.get("impliedVolatility") or 0), 1),
            "peLtp": round(float(pe.get("lastPrice") or 0), 2),
        }

    all_rows = sorted(by_strike.values(), key=lambda r: r["strike"])
    if not all_rows:
        return {"ok": False, "error": f"No strike rows for {sym_u} ({selected_exp})."}

    atm_row = min(all_rows, key=lambda r: abs(r["strike"] - underlying)) if underlying else all_rows[len(all_rows) // 2]
    atm_idx = all_rows.index(atm_row)
    lo_i = max(0, atm_idx - 12)
    hi_i = min(len(all_rows), atm_idx + 13)
    window_rows = all_rows[lo_i:hi_i]

    top_ce = max(all_rows, key=lambda r: r["ceOi"])
    top_pe = max(all_rows, key=lambda r: r["peOi"])
    pcr = round(tot_pe_oi / tot_ce_oi, 2) if tot_ce_oi > 0 else None
    max_pain = _compute_max_pain(all_rows)

    return {
        "ok": True,
        "symbol": sym_u,
        "cached": from_cache,
        "underlying": round(underlying, 2),
        "expiry": selected_exp,
        "expiries": expiries[:8],
        "atmStrike": atm_row["strike"],
        "pcr": pcr,
        "maxPain": max_pain,
        "topCeOiStrike": top_ce["strike"],
        "topPeOiStrike": top_pe["strike"],
        "totalCeOi": tot_ce_oi,
        "totalPeOi": tot_pe_oi,
        "timestamp": records.get("timestamp") or datetime.now(IST).strftime("%Y-%m-%d %H:%M"),
        "rows": window_rows,
    }


def load_settings() -> dict:
    defaults = {
        "telegramEnabled": False,
        "telegramBotToken": "",
        "telegramChatId": "",
    }
    if not SETTINGS_PATH.exists():
        return defaults
    try:
        raw = json.loads(SETTINGS_PATH.read_text(encoding="utf-8"))
        return {**defaults, **raw}
    except Exception:
        return defaults


def save_settings(cfg: dict) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    SETTINGS_PATH.write_text(json.dumps(cfg, indent=2), encoding="utf-8")


def send_telegram_message(text: str, token: str = "", chat_id: str = "", silent: bool = False) -> tuple[bool, str]:
    st = load_settings()
    bot_token = (token or st.get("telegramBotToken") or "").strip()
    target_chat = (chat_id or st.get("telegramChatId") or "").strip()
    if not bot_token or not target_chat:
        return False, "Telegram Bot Token and Chat ID are required."
    url = f"https://api.telegram.org/bot{bot_token}/sendMessage"
    payload = json.dumps({
        "chat_id": target_chat,
        "text": text,
        "parse_mode": "HTML",
        "disable_notification": bool(silent),
    }).encode("utf-8")
    req = urllib.request.Request(url, data=payload, headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
            body = json.loads(resp.read().decode("utf-8"))
            if body.get("ok"):
                return True, "Sent"
            return False, str(body.get("description") or "Telegram API error")
    except Exception as exc:
        return False, str(exc)


def _auto_sync_loop() -> None:
    """Background daemon: runs fetch_yf.py once per weekday after 15:45 IST."""
    last_synced_date = ""
    while True:
        time.sleep(60)
        try:
            now = datetime.now(IST)
            if now.weekday() >= 5:  # Sat/Sun
                continue
            today_str = now.strftime("%Y-%m-%d")
            if last_synced_date == today_str:
                continue
            if (now.hour * 60 + now.minute) < (15 * 60 + 45):
                continue
            if not _SYNC_LOCK.acquire(blocking=False):
                continue
            try:
                print(f"[AutoSync] Running daily post-market yfinance sync for {today_str}...")
                proc = subprocess.run(
                    [sys.executable, "-u", str(BASE_DIR / "fetch_yf.py")],
                    cwd=str(BASE_DIR),
                    capture_output=True,
                    text=True,
                    timeout=300,
                )
                if proc.returncode == 0:
                    last_synced_date = today_str
                    _LIVE_CACHE.clear()
                    print(f"[AutoSync] Completed successfully for {today_str}.")
                else:
                    print(f"[AutoSync] Failed (will retry next minute): {(proc.stderr or proc.stdout)[-200:]}")
            finally:
                _SYNC_LOCK.release()
        except Exception as exc:
            print(f"[AutoSync] Error: {exc}")


def is_nse_market_open() -> bool:
    now = datetime.now(IST)
    if now.weekday() >= 5:
        return False
    hm = now.hour * 60 + now.minute
    return (9 * 60 + 15) <= hm <= (15 * 60 + 30)


def fetch_live_sensex_groww() -> dict | None:
    """Real-time (0-delay) BSE SENSEX 1m candles from Groww public charting endpoint."""
    try:
        end_ms = int(time.time() * 1000)
        start_ms = end_ms - 8 * 3600 * 1000
        url = (
            f"https://groww.in/v1/api/charting_service/v2/chart/exchange/BSE/segment/CASH/SENSEX"
            f"?endTimeInMillis={end_ms}&intervalInMinutes=1&startTimeInMillis={start_ms}"
        )
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"})
        data = json.loads(urllib.request.urlopen(req, timeout=8).read().decode("utf-8"))
        candles = data.get("candles") or []
        if not candles:
            return None
        today_str = datetime.now(IST).strftime("%Y-%m-%d")
        recent_bars = []
        for row in candles:
            if not row or len(row) < 5:
                continue
            ts_sec, o, h, l, c = row[0], row[1], row[2], row[3], row[4]
            if o is None or h is None or l is None or c is None:
                continue
            dt_i = datetime.fromtimestamp(float(ts_sec), tz=IST)
            d_i = dt_i.strftime("%Y-%m-%d")
            if d_i != today_str:
                continue
            t_i = dt_i.strftime("%H:%M")
            if not ("09:15" <= t_i <= "15:29"):
                continue
            o_f, h_f, l_f, c_f = float(o), float(h), float(l), float(c)
            v_f = int(row[5]) if len(row) > 5 and row[5] is not None else 0
            recent_bars.append({
                "ts": dt_i.strftime("%Y-%m-%d %H:%M"),
                "date": d_i,
                "time": t_i,
                "open": round(o_f, 2),
                "high": round(max(o_f, h_f, l_f, c_f), 2),
                "low": round(min(o_f, h_f, l_f, c_f), 2),
                "close": round(c_f, 2),
                "volume": max(0, v_f),
            })
        if not recent_bars:
            return None
        last = recent_bars[-1]
        prev_close = None
        db_path = DATA_DIR / "sensex.db"
        if db_path.exists():
            conn = sqlite3.connect(db_path)
            r_1d = conn.execute(
                "SELECT date, close FROM candles_1d WHERE date < ? ORDER BY date DESC LIMIT 1",
                (today_str,),
            ).fetchone()
            r_5m = conn.execute(
                "SELECT date, close FROM candles_5m WHERE date < ? ORDER BY ts DESC LIMIT 1",
                (today_str,),
            ).fetchone()
            conn.close()
            best = None
            if r_1d and r_1d[1] is not None:
                best = (r_1d[0], float(r_1d[1]))
            if r_5m and r_5m[1] is not None and (best is None or r_5m[0] > best[0]):
                best = (r_5m[0], float(r_5m[1]))
            if best:
                prev_close = round(best[1], 2)
        chg = round(last["close"] - prev_close, 2) if prev_close else None
        chg_pct = round((last["close"] - prev_close) / prev_close * 100.0, 2) if prev_close else None
        return {
            "ok": True,
            "symbol": "SENSEX",
            "yfTicker": "^BSESN",
            "source": "groww",
            "marketOpen": is_nse_market_open(),
            "ts": last["ts"],
            "date": last["date"],
            "time": last["time"],
            "open": last["open"],
            "high": last["high"],
            "low": last["low"],
            "close": last["close"],
            "volume": last["volume"],
            "prevClose": prev_close,
            "change": chg,
            "changePct": chg_pct,
            "recentBars": recent_bars,
        }
    except Exception:
        return None


def fetch_live_quote(sym: str) -> dict:
    now_ts = time.time()
    cached = _LIVE_CACHE.get(sym)
    if cached and (now_ts - cached[0]) < 2.5:
        return cached[1]

    if sym.strip().upper() == "SENSEX":
        g_payload = fetch_live_sensex_groww()
        if g_payload:
            _LIVE_CACHE[sym] = (now_ts, g_payload)
            return g_payload

    import yfinance as yf
    from fetch_yf import clean_closing_spikes, to_yf_ticker

    yf_sym = to_yf_ticker(sym)
    tkr = yf.Ticker(yf_sym)
    df = tkr.history(period="2d", interval="1m", auto_adjust=False)
    if df is None or df.empty:
        return {"ok": False, "error": f"No live data for {yf_sym}"}

    last_idx = df.index[-1]
    dt = last_idx.to_pydatetime()
    dt = dt.replace(tzinfo=IST) if dt.tzinfo is None else dt.astimezone(IST)

    cols = df.columns
    def g(row, name):
        if hasattr(cols, "nlevels") and cols.nlevels > 1:
            for c in cols:
                if str(c[0]).lower() == name:
                    return row[c]
        return row[name.capitalize()]

    row = df.iloc[-1]
    o, h, l, c = float(g(row, "open")), float(g(row, "high")), float(g(row, "low")), float(g(row, "close"))
    vol_raw = g(row, "volume")
    vol = int(vol_raw) if vol_raw == vol_raw else 0

    # Previous day close
    prev_close = None
    try:
        fi = tkr.fast_info
        prev_close = round(float(fi.get("previousClose") or fi.get("regularMarketPreviousClose")), 2)
    except Exception:
        pass

    chg = round(c - prev_close, 2) if prev_close else None
    chg_pct = round((c - prev_close) / prev_close * 100.0, 2) if prev_close else None

    # Include today's recent 1m bars so frontend can fill gaps & aggregate into 5m/15m/30m/1h properly
    today_str = dt.strftime("%Y-%m-%d")
    recent_bars = []
    try:
        for idx_i, r_i in df.iterrows():
            dt_i = idx_i.to_pydatetime()
            dt_i = dt_i.replace(tzinfo=IST) if dt_i.tzinfo is None else dt_i.astimezone(IST)
            d_i = dt_i.strftime("%Y-%m-%d")
            if d_i != today_str:
                continue
            oi = float(g(r_i, "open"))
            hi = float(g(r_i, "high"))
            li = float(g(r_i, "low"))
            ci = float(g(r_i, "close"))
            vi_raw = g(r_i, "volume")
            vi = int(vi_raw) if vi_raw == vi_raw else 0
            if not (oi == oi and hi == hi and li == li and ci == ci):
                continue
            recent_bars.append({
                "ts": dt_i.strftime("%Y-%m-%d %H:%M"),
                "date": d_i,
                "time": dt_i.strftime("%H:%M"),
                "open": round(oi, 2),
                "high": round(max(oi, hi, li, ci), 2),
                "low": round(min(oi, hi, li, ci), 2),
                "close": round(ci, 2),
                "volume": max(0, vi),
            })
        if recent_bars:
            tuples = [(b["ts"], b["date"], b["time"], b["open"], b["high"], b["low"], b["close"], b["volume"]) for b in recent_bars]
            tuples, _ = clean_closing_spikes(tuples, sym)
            recent_bars = [
                {"ts": t[0], "date": t[1], "time": t[2], "open": t[3], "high": t[4], "low": t[5], "close": t[6], "volume": t[7]}
                for t in tuples
            ]
    except Exception:
        recent_bars = []

    payload = {
        "ok": True,
        "symbol": sym,
        "yfTicker": yf_sym,
        "marketOpen": is_nse_market_open(),
        "ts": dt.strftime("%Y-%m-%d %H:%M"),
        "date": today_str,
        "time": dt.strftime("%H:%M"),
        "open": round(o, 2),
        "high": round(max(o, h, l, c), 2),
        "low": round(min(o, h, l, c), 2),
        "close": round(c, 2),
        "volume": max(0, vol),
        "prevClose": prev_close,
        "change": chg,
        "changePct": chg_pct,
        "recentBars": recent_bars,
    }
    _LIVE_CACHE[sym] = (now_ts, payload)
    return payload


def load_pin() -> str:
    pin = os.environ.get("APP_PIN", "").strip()
    if pin:
        return pin
    env_path = BASE_DIR / ".env"
    if env_path.exists():
        for line in env_path.read_text(encoding="utf-8").splitlines():
            s = line.strip()
            if s.startswith("APP_PIN=") and not s.startswith("#"):
                return s.split("=", 1)[1].strip().strip('"').strip("'")
    return ""


APP_PIN = load_pin()


def load_catalog() -> list[dict]:
    global _CATALOG_CACHE
    if _CATALOG_CACHE is not None:
        return _CATALOG_CACHE
    if not SYMBOLS_CSV_PATH.exists():
        return []
    items = []
    with SYMBOLS_CSV_PATH.open("r", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            sym = (row.get("symbol") or "").strip()
            if not sym:
                continue
            items.append({
                "symbol": sym,
                "name": (row.get("name") or sym).strip(),
                "type": (row.get("type") or "").strip(),
                "listed": (row.get("listed") or "").strip(),
                "minDate": (row.get("minute_first") or "").strip(),
                "maxDate": (row.get("minute_last") or "").strip(),
            })
    _CATALOG_CACHE = items
    return items

ALLOWED_TFS = {"1m", "5m", "15m", "30m", "1h", "1d", "1w", "1mo"}
RANGE_TRADING_DAYS = {"1D": 1, "2D": 2, "3D": 3, "5D": 5, "10D": 10}
RANGE_CALENDAR_DAYS = {"1M": 31, "3M": 92, "6M": 183, "1Y": 366, "3Y": 1096}

MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
}


def load_symbols() -> dict[str, dict]:
    if not REGISTRY_PATH.exists():
        return {}
    try:
        raw = json.loads(REGISTRY_PATH.read_text(encoding="utf-8"))
        out = {}
        for k, v in raw.items():
            db_path = DATA_DIR / v["dbFile"]
            if db_path.exists():
                out[k] = {**v, "db": db_path}
        return out
    except Exception:
        return {}


def resolve_symbol(symbols: dict[str, dict], raw: str | None) -> str:
    if raw:
        u = raw.strip().upper()
        if u in symbols:
            return u
    if "NIFTY" in symbols:
        return "NIFTY"
    return next(iter(symbols.keys()), "")


def get_conn(symbols: dict[str, dict], sym: str) -> sqlite3.Connection:
    conn = sqlite3.connect(symbols[sym]["db"], check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


def drawings_path(sym: str, slug: str) -> Path:
    return DATA_DIR / f"drawings_{slug}.json"


def resolve_end_date(conn: sqlite3.Connection, requested_end: str | None) -> str:
    cur = conn.cursor()
    if requested_end:
        row = cur.execute("SELECT MAX(date) FROM candles_1d WHERE date <= ?", (requested_end,)).fetchone()
        if row and row[0]:
            return row[0]
    row = cur.execute("SELECT MAX(date) FROM candles_1d").fetchone()
    return row[0] if row and row[0] else ""


def fetch_candles(conn: sqlite3.Connection, cfg: dict, tf: str, rng: str, end_param: str | None) -> dict:
    if tf not in ALLOWED_TFS:
        tf = "5m"
    rng = rng if rng in (*RANGE_TRADING_DAYS, *RANGE_CALENDAR_DAYS, "Max") else "Max"
    table = f"candles_{tf}"
    cur = conn.cursor()

    end_date = resolve_end_date(conn, end_param)
    if not end_date:
        return {"symbol": cfg["symbol"], "name": cfg["name"], "candles": [], "prevClose": None, "sessionDate": "", "tf": tf, "range": rng}

    start_date: str | None = None
    if rng in RANGE_TRADING_DAYS:
        n_days = RANGE_TRADING_DAYS[rng]
        rows_d = cur.execute(
            "SELECT date FROM candles_1d WHERE date <= ? ORDER BY date DESC LIMIT ?",
            (end_date, n_days),
        ).fetchall()
        if rows_d:
            start_date = rows_d[-1][0]
    elif rng in RANGE_CALENDAR_DAYS:
        end_dt = datetime.strptime(end_date, "%Y-%m-%d")
        start_date = (end_dt - timedelta(days=RANGE_CALENDAR_DAYS[rng])).strftime("%Y-%m-%d")

    if start_date:
        rows = cur.execute(
            f"SELECT ts, date, time, open, high, low, close, volume FROM {table} "
            f"WHERE date >= ? AND date <= ? ORDER BY ts ASC",
            (start_date, end_date),
        ).fetchall()
    else:
        rows = cur.execute(
            f"SELECT ts, date, time, open, high, low, close, volume FROM {table} "
            f"WHERE date <= ? ORDER BY ts ASC",
            (end_date,),
        ).fetchall()

    prev_row = cur.execute(
        "SELECT date, close FROM candles_1d WHERE date < ? ORDER BY date DESC LIMIT 1",
        (end_date,),
    ).fetchone()
    prev_close = float(prev_row["close"]) if prev_row else None

    candles = [
        {
            "ts": r["ts"],
            "date": r["date"],
            "time": r["time"],
            "open": round(float(r["open"]), 2),
            "high": round(float(r["high"]), 2),
            "low": round(float(r["low"]), 2),
            "close": round(float(r["close"]), 2),
            "volume": int(r["volume"] or 0),
        }
        for r in rows
    ]

    return {
        "symbol": cfg["symbol"],
        "label": cfg["label"],
        "name": cfg["name"],
        "hasVolume": bool(cfg.get("hasVolume")),
        "tf": tf,
        "range": rng,
        "startDate": candles[0]["date"] if candles else start_date,
        "sessionDate": end_date,
        "prevClose": round(prev_close, 2) if prev_close is not None else None,
        "count": len(candles),
        "candles": candles,
    }


def compute_stats(payload: dict) -> dict:
    candles = payload["candles"]
    if not candles:
        return {"count": 0}
    first_open = candles[0]["open"]
    last_close = candles[-1]["close"]
    abs_chg = last_close - first_open
    pct_chg = (abs_chg / first_open * 100.0) if first_open else 0.0
    hi_c = max(candles, key=lambda c: c["high"])
    lo_c = min(candles, key=lambda c: c["low"])
    rng_pts = hi_c["high"] - lo_c["low"]
    rng_pct = (rng_pts / lo_c["low"] * 100.0) if lo_c["low"] else 0.0

    peak = candles[0]["high"]
    max_dd = 0.0
    max_dd_pct = 0.0
    up_cnt = down_cnt = 0
    returns, trs = [], []
    for i, c in enumerate(candles):
        if c["high"] > peak:
            peak = c["high"]
        dd = peak - c["low"]
        dd_pct = (dd / peak * 100.0) if peak else 0.0
        if dd_pct > max_dd_pct:
            max_dd_pct = dd_pct
            max_dd = dd
        if c["close"] > c["open"]:
            up_cnt += 1
        elif c["close"] < c["open"]:
            down_cnt += 1
        if i > 0:
            pc = candles[i - 1]["close"]
            if pc and c["close"] > 0:
                returns.append(math.log(c["close"] / pc))
            trs.append(max(c["high"] - c["low"], abs(c["high"] - pc), abs(c["low"] - pc)))
        else:
            trs.append(c["high"] - c["low"])

    avg_range = sum(c["high"] - c["low"] for c in candles) / len(candles)
    atr14 = sum(trs[-14:]) / min(14, len(trs))
    rsi14 = None
    if len(candles) >= 15:
        gains = [max(candles[i]["close"] - candles[i - 1]["close"], 0.0) for i in range(1, len(candles))]
        losses = [max(candles[i - 1]["close"] - candles[i]["close"], 0.0) for i in range(1, len(candles))]
        ag, al = sum(gains[:14]) / 14.0, sum(losses[:14]) / 14.0
        for g, l in zip(gains[14:], losses[14:]):
            ag = (ag * 13 + g) / 14.0
            al = (al * 13 + l) / 14.0
        rsi14 = 100.0 if al == 0 else 100.0 - 100.0 / (1.0 + ag / al)

    bpy = {"1m": 252*375, "5m": 252*75, "15m": 252*25, "30m": 252*13, "1h": 252*7, "1d": 252, "1w": 52, "1mo": 12}.get(payload["tf"], 252)
    ann_vol = None
    if len(returns) >= 2:
        mr = sum(returns) / len(returns)
        vr = sum((r - mr) ** 2 for r in returns) / (len(returns) - 1)
        ann_vol = math.sqrt(vr) * math.sqrt(bpy) * 100.0

    cagr = None
    try:
        days = (datetime.strptime(candles[-1]["date"], "%Y-%m-%d") - datetime.strptime(candles[0]["date"], "%Y-%m-%d")).days
        if days >= 180 and first_open > 0 and last_close > 0:
            cagr = ((last_close / first_open) ** (1.0 / (days / 365.25)) - 1.0) * 100.0
    except ValueError:
        pass

    ranked = sorted(
        ({"ts": c["ts"], "pct": round(((c["close"] - c["open"]) / c["open"] * 100.0) if c["open"] else 0.0, 2)} for c in candles),
        key=lambda x: x["pct"],
    )
    return {
        "symbol": payload["symbol"],
        "count": len(candles),
        "absChange": round(abs_chg, 2),
        "pctChange": round(pct_chg, 2),
        "high": round(hi_c["high"], 2),
        "highTs": hi_c["ts"],
        "low": round(lo_c["low"], 2),
        "lowTs": lo_c["ts"],
        "rangePts": round(rng_pts, 2),
        "rangePct": round(rng_pct, 2),
        "maxDrawdownPts": round(max_dd, 2),
        "maxDrawdownPct": round(max_dd_pct, 2),
        "upCount": up_cnt,
        "downCount": down_cnt,
        "winRate": round(up_cnt / (up_cnt + down_cnt) * 100.0, 1) if (up_cnt + down_cnt) else 0.0,
        "avgRange": round(avg_range, 2),
        "atr14": round(atr14, 2),
        "rsi14": round(rsi14, 2) if rsi14 is not None else None,
        "annVol": round(ann_vol, 2) if ann_vol is not None else None,
        "cagr": round(cagr, 2) if cagr is not None else None,
        "best": list(reversed(ranked[-3:])),
        "worst": ranked[:3],
    }


def fetch_symbol_meta(symbols: dict[str, dict], sym: str) -> dict | None:
    cfg = symbols.get(sym)
    if not cfg:
        return None
    conn = get_conn(symbols, sym)
    try:
        min_d, max_d, n_days, min_p, max_p = conn.execute(
            "SELECT MIN(date), MAX(date), COUNT(*), MIN(low), MAX(high) FROM candles_1d"
        ).fetchone()
        n_1m = conn.execute("SELECT COUNT(*) FROM candles_1m").fetchone()[0]
        last2 = conn.execute("SELECT close FROM candles_1d ORDER BY date DESC LIMIT 2").fetchall()
        latest = round(float(last2[0][0]), 2) if last2 else None
        prev = round(float(last2[1][0]), 2) if len(last2) > 1 else None
        return {
            "symbol": sym,
            "label": cfg["label"],
            "name": cfg["name"],
            "color": cfg["color"],
            "hasVolume": bool(cfg.get("hasVolume")),
            "minDate": min_d,
            "maxDate": max_d,
            "tradingDays": n_days,
            "total1mRows": n_1m,
            "allTimeLow": round(float(min_p), 2),
            "allTimeHigh": round(float(max_p), 2),
            "latestClose": latest,
            "prevClose": prev,
        }
    finally:
        conn.close()


def fetch_compare(symbols: dict[str, dict], base_sym: str, tf: str, rng: str, end_param: str | None) -> dict:
    if tf not in ALLOWED_TFS:
        tf = "5m"
    conn = get_conn(symbols, base_sym)
    try:
        base_payload = fetch_candles(conn, symbols[base_sym], tf, rng, end_param)
    finally:
        conn.close()
    if not base_payload["candles"]:
        return {"series": [], "tf": tf, "range": rng}

    start_date = base_payload["candles"][0]["date"]
    end_date = base_payload["candles"][-1]["date"]
    base_ts = [c["ts"] for c in base_payload["candles"]]
    table = f"candles_{tf}"

    series_list = []
    for sym, cfg in symbols.items():
        c = get_conn(symbols, sym)
        try:
            rows = c.execute(
                f"SELECT ts, close FROM {table} WHERE date >= ? AND date <= ? ORDER BY ts ASC",
                (start_date, end_date),
            ).fetchall()
        finally:
            c.close()
        if not rows:
            continue
        lookup = {r["ts"]: float(r["close"]) for r in rows}
        first_val = next((lookup[t] for t in base_ts if t in lookup), None)
        if not first_val:
            continue
        pts = []
        last_pct = None
        for t in base_ts:
            if t in lookup:
                last_pct = round((lookup[t] - first_val) / first_val * 100.0, 3)
            pts.append(last_pct)
        series_list.append({
            "symbol": sym,
            "label": cfg["label"],
            "name": cfg["name"],
            "color": cfg["color"],
            "lastPct": last_pct,
            "points": pts,
        })
    return {"tf": tf, "range": rng, "startDate": start_date, "endDate": end_date, "series": series_list}


class NSEHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args) -> None:
        pass

    def _send_json(self, data: object, status: int = 200) -> None:
        body = json.dumps(data, separators=(",", ":")).encode("utf-8")
        use_gzip = len(body) > 2048 and "gzip" in (self.headers.get("Accept-Encoding") or "").lower()
        if use_gzip:
            body = gzip.compress(body, compresslevel=5)
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        if use_gzip:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _serve_static(self, rel_path: str) -> None:
        if rel_path in ("", "/"):
            rel_path = "/index.html"
        fp = (STATIC_DIR / rel_path.lstrip("/")).resolve()
        if not str(fp).startswith(str(STATIC_DIR.resolve())) or not fp.is_file():
            self.send_error(404, "Not Found")
            return
        data = fp.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", MIME_TYPES.get(fp.suffix.lower(), "application/octet-stream"))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _get_session_token(self) -> str:
        raw = self.headers.get("Cookie", "")
        if not raw:
            return ""
        jar = SimpleCookie()
        try:
            jar.load(raw)
            morsel = jar.get("nse_auth")
            return morsel.value if morsel else ""
        except Exception:
            return ""

    def _is_authenticated(self) -> bool:
        if not APP_PIN:
            return True
        tok = self._get_session_token()
        return _verify_auth_token(tok)

    def _redirect(self, loc: str) -> None:
        self.send_response(302)
        self.send_header("Location", loc)
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        if path in ("/login", "/login.html"):
            if self._is_authenticated():
                self._redirect("/")
                return
            self._serve_static("/login.html")
            return

        if path == "/health":
            self._send_json({"ok": True})
            return

        # Public PWA manifest, service worker, and app icons (needed before PIN login on iOS/Android)
        if path in ("/manifest.json", "/sw.js") or path.startswith("/icons/"):
            self._serve_static(path)
            return

        if not self._is_authenticated():
            if path.startswith("/api/"):
                self._send_json({"error": "PIN required"}, status=401)
                return
            if path in ("", "/", "/index.html", "/grid.html", "/draft.html") or path in _SCREENER_HTML_ROUTES or path.endswith(".html"):
                self._redirect("/login")
                return
            self._send_json({"error": "PIN required"}, status=401)
            return

        if _is_screener_route(path):
            self._proxy_screener("GET", path, parsed.query)
            return

        symbols = load_symbols()
        req_sym_raw = (qs.get("symbol", [""])[0] or "").strip().upper()
        sym = resolve_symbol(symbols, qs.get("symbol", [None])[0])

        if path == "/api/settings":
            st = load_settings()
            tok = st.get("telegramBotToken", "")
            self._send_json({
                "telegramEnabled": bool(st.get("telegramEnabled")),
                "telegramChatId": st.get("telegramChatId", ""),
                "hasBotToken": bool(tok),
                "botTokenMasked": (tok[:6] + "…" + tok[-4:]) if len(tok) > 10 else ("••••" if tok else ""),
            })
            return

        if path == "/api/symbols":
            items = [m for k in symbols if (m := fetch_symbol_meta(symbols, k)) is not None]
            for mcx_s in ("CRUDEOIL", "CRUDEOILM"):
                items.append({
                    "symbol": mcx_s,
                    "label": "MCX CRUDE OIL" if mcx_s == "CRUDEOIL" else "MCX CRUDE OIL MINI",
                    "name": "MCX Crude Oil (100 bbl, INR)" if mcx_s == "CRUDEOIL" else "MCX Crude Oil Mini (10 bbl, INR)",
                    "color": "#f59e0b" if mcx_s == "CRUDEOIL" else "#fb923c",
                    "hasVolume": True,
                })
            self._send_json({"symbols": items})
            return

        if path == "/api/option-chain":
            exp = (qs.get("expiry", [""])[0] or "").strip()
            force = (qs.get("force", ["0"])[0] == "1")
            if not sym:
                self._send_json({"ok": False, "error": "Missing symbol"}, status=400)
                return
            self._send_json(fetch_nse_option_chain(sym, expiry=exp, force=force))
            return

        if path == "/api/draft/chain":
            req_sym = (qs.get("symbol", ["NIFTY"])[0] or "NIFTY").strip().upper()
            exp = (qs.get("expiry", [""])[0] or "").strip()
            force = (qs.get("force", ["0"])[0] == "1")
            self._send_json(fetch_live_draft_chain(req_sym, expiry=exp, force=force))
            return

        if path == "/api/draft/mcx-chart":
            req_sym = (qs.get("symbol", ["CRUDEOIL"])[0] or "CRUDEOIL").strip().upper()
            force = (qs.get("force", ["0"])[0] == "1")
            self._send_json(fetch_mcx_intraday_chart(req_sym, force=force))
            return

        if path == "/api/draft/signal925":
            req_sym = (qs.get("symbol", [""])[0] or "").strip().upper()
            vix = fetch_india_vix()
            out_states = {}
            for k, v in _REF925_STATE.items():
                out_states[k] = {"state": v.get("state"), "armed": v.get("armed"), "date": v.get("date")}
            if req_sym:
                self._send_json({"ok": True, "symbol": req_sym, "state": out_states.get(req_sym), "allStates": out_states, "vix": vix})
            else:
                self._send_json({"ok": True, "allStates": out_states, "vix": vix})
            return

        if path == "/api/draft/ref925":
            req_sym = (qs.get("symbol", ["NIFTY"])[0] or "NIFTY").strip().upper()
            self._send_json(fetch_ref_925_level(symbols, req_sym))
            return

        if path == "/api/draft/oi-window":
            req_sym = (qs.get("symbol", ["NIFTY"])[0] or "NIFTY").strip().upper()
            exp = (qs.get("expiry", [""])[0] or "").strip()
            try:
                mins = int(qs.get("minutes", ["5"])[0] or "5")
            except ValueError:
                mins = 5
            self._send_json(fetch_oi_window_diff(req_sym, expiry=exp, minutes=mins))
            return

        if path == "/api/draft/vix-history":
            self._send_json(fetch_india_vix_history())
            return

        if path == "/api/draft/state":
            try:
                data = _draft_db_load("default")
                self._send_json({"ok": True, "state": data, "storage": "sqlite", "tradeDate": _today_ist_str()})
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=500)
            return

        if path == "/api/pattern-scanner":
            req_date = (qs.get("date", [""])[0] or "").strip()
            results = []
            for s_key, cfg in symbols.items():
                conn = get_conn(symbols, s_key)
                try:
                    if req_date:
                        raw = conn.execute(
                            "SELECT date, open, high, low, close, volume FROM candles_1d WHERE date <= ? ORDER BY date DESC LIMIT 90",
                            (req_date,),
                        ).fetchall()
                    else:
                        raw = conn.execute(
                            "SELECT date, open, high, low, close, volume FROM candles_1d ORDER BY date DESC LIMIT 90"
                        ).fetchall()
                finally:
                    conn.close()
                if len(raw) < 5:
                    continue
                bars = [{"date": r[0], "open": float(r[1]), "high": float(r[2]), "low": float(r[3]), "close": float(r[4]), "volume": int(r[5] or 0)} for r in reversed(raw)]
                c, p1, p2 = bars[-1], bars[-2], bars[-3]
                body = lambda b: abs(b["close"] - b["open"])
                rng = lambda b: max(0.0001, b["high"] - b["low"])
                is_bull = lambda b: b["close"] > b["open"]
                is_bear = lambda b: b["close"] < b["open"]
                uw = lambda b: b["high"] - max(b["open"], b["close"])
                lw = lambda b: min(b["open"], b["close"]) - b["low"]

                patterns = []
                # Gap Up / Down
                gap_pct = (c["open"] - p1["close"]) / p1["close"] * 100.0 if p1["close"] else 0.0
                if abs(gap_pct) >= 0.6:
                    patterns.append({"name": f"Gap {'Up' if gap_pct > 0 else 'Down'} ({gap_pct:+.2f}%)", "dir": "bull" if gap_pct > 0 else "bear"})
                # Candlestick patterns on latest bar
                if is_bear(p2) and body(p2) / rng(p2) > 0.5 and body(p1) / rng(p1) < 0.35 and is_bull(c) and c["close"] > (p2["open"] + p2["close"]) / 2:
                    patterns.append({"name": "Morning Star", "dir": "bull"})
                if is_bull(p2) and body(p2) / rng(p2) > 0.5 and body(p1) / rng(p1) < 0.35 and is_bear(c) and c["close"] < (p2["open"] + p2["close"]) / 2:
                    patterns.append({"name": "Evening Star", "dir": "bear"})
                if is_bear(p1) and is_bull(c) and c["open"] <= p1["close"] and c["close"] >= p1["open"] and body(c) > body(p1) * 1.1:
                    patterns.append({"name": "Bullish Engulfing", "dir": "bull"})
                if is_bull(p1) and is_bear(c) and c["open"] >= p1["close"] and c["close"] <= p1["open"] and body(c) > body(p1) * 1.1:
                    patterns.append({"name": "Bearish Engulfing", "dir": "bear"})
                if lw(c) >= body(c) * 2.0 and uw(c) <= body(c) * 0.6 and body(c) / rng(c) >= 0.12:
                    patterns.append({"name": "Hammer", "dir": "bull"})
                if uw(c) >= body(c) * 2.0 and lw(c) <= body(c) * 0.6 and body(c) / rng(c) >= 0.12:
                    patterns.append({"name": "Shooting Star", "dir": "bear"})
                if body(c) / rng(c) <= 0.08:
                    patterns.append({"name": "Doji", "dir": "neutral"})

                # Recent Double Top (M) / Double Bottom (W) from swing pivots
                lb = 4
                piv_hi, piv_lo = [], []
                for i in range(lb, len(bars) - lb):
                    if all(bars[j]["high"] < bars[i]["high"] for j in range(i - lb, i + lb + 1) if j != i):
                        piv_hi.append((i, bars[i]["high"]))
                    if all(bars[j]["low"] > bars[i]["low"] for j in range(i - lb, i + lb + 1) if j != i):
                        piv_lo.append((i, bars[i]["low"]))
                if len(piv_hi) >= 2:
                    (i1, h1), (i2, h2) = piv_hi[-2], piv_hi[-1]
                    if 8 <= (i2 - i1) <= 75 and (len(bars) - 1 - i2) <= 15 and abs(h1 - h2) / max(h1, h2) <= 0.015:
                        patterns.append({"name": "Double Top (M)", "dir": "bear"})
                if len(piv_lo) >= 2:
                    (i1, l1), (i2, l2) = piv_lo[-2], piv_lo[-1]
                    if 8 <= (i2 - i1) <= 75 and (len(bars) - 1 - i2) <= 15 and abs(l1 - l2) / max(l1, l2) <= 0.015:
                        patterns.append({"name": "Double Bottom (W)", "dir": "bull"})

                chg_pct = round((c["close"] - p1["close"]) / p1["close"] * 100.0, 2) if p1["close"] else 0.0
                results.append({
                    "symbol": s_key,
                    "label": cfg.get("label", s_key),
                    "date": c["date"],
                    "close": round(c["close"], 2),
                    "changePct": chg_pct,
                    "gapPct": round(gap_pct, 2),
                    "patterns": patterns,
                })
            self._send_json({"ok": True, "count": len(results), "rows": results})
            return

        if path == "/api/scanner":
            req_date = (qs.get("date", [""])[0] or "").strip()
            rows_out = []
            for s_key, cfg in symbols.items():
                conn = get_conn(symbols, s_key)
                try:
                    if req_date:
                        d_row = conn.execute(
                            "SELECT date, open, high, low, close, volume FROM candles_1d WHERE date <= ? ORDER BY date DESC LIMIT 2",
                            (req_date,),
                        ).fetchall()
                    else:
                        d_row = conn.execute(
                            "SELECT date, open, high, low, close, volume FROM candles_1d ORDER BY date DESC LIMIT 2"
                        ).fetchall()
                    if len(d_row) < 1:
                        continue
                    cur_d = d_row[0]
                    prev_c = float(d_row[1]["close"]) if len(d_row) > 1 else None
                    o, h, l, c = float(cur_d["open"]), float(cur_d["high"]), float(cur_d["low"]), float(cur_d["close"])
                    gap_pct = round((o - prev_c) / prev_c * 100.0, 2) if prev_c else 0.0
                    intra_pct = round((c - o) / o * 100.0, 2) if o else 0.0
                    day_pct = round((c - prev_c) / prev_c * 100.0, 2) if prev_c else intra_pct
                    rows_out.append({
                        "symbol": s_key,
                        "label": cfg.get("label", s_key),
                        "hasVolume": bool(cfg.get("hasVolume")),
                        "date": cur_d["date"],
                        "prevClose": round(prev_c, 2) if prev_c else None,
                        "open": round(o, 2),
                        "high": round(h, 2),
                        "low": round(l, 2),
                        "close": round(c, 2),
                        "gapPct": gap_pct,
                        "intraPct": intra_pct,
                        "dayPct": day_pct,
                    })
                finally:
                    conn.close()
            rows_out.sort(key=lambda x: abs(x["gapPct"]), reverse=True)
            self._send_json({"date": rows_out[0]["date"] if rows_out else req_date, "results": rows_out})
            return

        if path == "/api/live":
            if req_sym_raw in _MCX_OC_CONFIG:
                self._send_json(fetch_mcx_live(req_sym_raw))
                return
            if not sym:
                self._send_json({"ok": False, "error": "Missing symbol"}, status=400)
                return
            try:
                self._send_json(fetch_live_quote(sym))
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=502)
            return

        if path == "/api/catalog":
            q = (qs.get("q", [""])[0] or "").strip().upper()
            typ = (qs.get("type", ["ALL"])[0] or "ALL").strip().upper()
            try:
                limit = max(1, min(100, int(qs.get("limit", ["30"])[0])))
            except ValueError:
                limit = 30
            req_host = (self.headers.get("Host") or "").lower().split(":")[0]
            is_render_req = bool(os.environ.get("RENDER") or req_host.endswith(".onrender.com"))
            allowed_cloud_indices = {"SENSEX", "NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"}
            cat = load_catalog()
            if is_render_req:
                cat = [c for c in cat if c["symbol"].upper() in allowed_cloud_indices]
            cat_syms = {c["symbol"].upper() for c in cat}
            # Include locally loaded non-NSE symbols (e.g. BSE SENSEX) so Search always finds them
            extras = [
                {
                    "symbol": sym,
                    "name": cfg.get("name", sym),
                    "type": "EQ" if cfg.get("hasVolume") else "INDEX",
                    "listed": "yes",
                    "minDate": cfg.get("minDate", ""),
                    "maxDate": cfg.get("maxDate", ""),
                }
                for sym, cfg in symbols.items()
                if sym.upper() not in cat_syms
            ]
            matches = []
            for item in [*extras, *cat]:
                if typ == "INDEX" and item["type"] != "INDEX":
                    continue
                if typ == "STOCK" and item["type"] == "INDEX":
                    continue
                if q and q not in item["symbol"].upper() and q not in item["name"].upper():
                    continue
                matches.append({**item, "loaded": item["symbol"].upper() in symbols})
            # Put loaded symbols first when browsing, exact/prefix matches first when searching
            if q:
                matches.sort(
                    key=lambda x: (
                        0 if x["symbol"].upper() == q else (1 if x["symbol"].upper().startswith(q) else 2),
                        0 if x["loaded"] else 1,
                        x["symbol"],
                    )
                )
            else:
                matches.sort(key=lambda x: (0 if x["loaded"] else 1, 0 if x["type"] == "INDEX" else 1, x["symbol"]))
            self._send_json({"total": len(cat), "results": matches[:limit]})
            return

        if path == "/api/check-updates":
            global _CATALOG_CACHE
            hf_sym_url = "https://huggingface.co/datasets/xxparthparekhxx/indian-stock-market-minute-data/raw/main/symbols.csv"
            try:
                req = urllib.request.Request(hf_sym_url, headers={"User-Agent": "HistoricalNSEData/1.0"})
                with urllib.request.urlopen(req, timeout=15) as resp:
                    raw_csv = resp.read()
                SYMBOLS_CSV_PATH.write_bytes(raw_csv)
                _CATALOG_CACHE = None
            except Exception as exc:
                self._send_json({"ok": False, "error": f"Failed to reach Hugging Face: {exc}"}, status=502)
                return

            cat_map = {c["symbol"].upper(): c for c in load_catalog()}
            items = []
            latest_remote = ""
            outdated_count = 0
            for sym, cfg in symbols.items():
                local_max = cfg.get("maxDate", "")
                rc = cat_map.get(sym.upper(), {})
                remote_max = rc.get("maxDate", "")
                if remote_max > latest_remote:
                    latest_remote = remote_max
                is_outdated = bool(remote_max and local_max and remote_max > local_max)
                if is_outdated:
                    outdated_count += 1
                items.append({
                    "symbol": sym,
                    "label": cfg.get("label", sym),
                    "localMax": local_max,
                    "remoteMax": remote_max,
                    "outdated": is_outdated,
                })
            items.sort(key=lambda x: (0 if x["outdated"] else 1, x["symbol"]))
            self._send_json({
                "ok": True,
                "latestRemoteDate": latest_remote,
                "outdatedCount": outdated_count,
                "checkedAt": datetime.now().strftime("%Y-%m-%d %H:%M"),
                "symbols": items,
            })
            return

        if not sym and path.startswith("/api/"):
            self._send_json({"error": "No datasets found. Run python fetch_hf.py first."}, status=404)
            return

        if path == "/api/meta":
            if req_sym_raw in _MCX_OC_CONFIG:
                self._send_json(fetch_mcx_meta(req_sym_raw))
                return
            self._send_json(fetch_symbol_meta(symbols, sym))
            return

        if path == "/api/candles":
            tf = qs.get("tf", ["5m"])[0]
            rng = qs.get("range", ["Max"])[0]
            end = qs.get("end", [None])[0]
            if req_sym_raw in _MCX_OC_CONFIG:
                self._send_json(fetch_mcx_candles_payload(req_sym_raw, tf, rng))
                return
            conn = get_conn(symbols, sym)
            try:
                self._send_json(fetch_candles(conn, symbols[sym], tf, rng, end))
            finally:
                conn.close()
            return

        if path == "/api/stats":
            tf = qs.get("tf", ["5m"])[0]
            rng = qs.get("range", ["Max"])[0]
            end = qs.get("end", [None])[0]
            if req_sym_raw in _MCX_OC_CONFIG:
                self._send_json(compute_stats(fetch_mcx_candles_payload(req_sym_raw, tf, rng)))
                return
            conn = get_conn(symbols, sym)
            try:
                self._send_json(compute_stats(fetch_candles(conn, symbols[sym], tf, rng, end)))
            finally:
                conn.close()
            return

        if path == "/api/compare":
            tf = qs.get("tf", ["5m"])[0]
            rng = qs.get("range", ["Max"])[0]
            end = qs.get("end", [None])[0]
            self._send_json(fetch_compare(symbols, sym, tf, rng, end))
            return

        if path == "/api/drawings":
            p = drawings_path(sym, symbols[sym]["slug"])
            drawings = []
            if p.exists():
                try:
                    drawings = json.loads(p.read_text(encoding="utf-8"))
                except Exception:
                    drawings = []
            self._send_json({"symbol": sym, "drawings": drawings})
            return

        self._serve_static(path)

    def _proxy_screener(self, method: str, path: str, query: str = "", body: bytes | None = None) -> None:
        if not _SCREENER_PORT:
            self._send_json({"ok": False, "error": "Screener backend not running"}, status=503)
            return
        target_path = "/" if path in ("/screener", "/screener/") else path
        url = f"http://127.0.0.1:{_SCREENER_PORT}{target_path}" + (f"?{query}" if query else "")
        headers = {}
        ct_in = self.headers.get("Content-Type")
        if ct_in:
            headers["Content-Type"] = ct_in
        req = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=90) as resp:
                data = resp.read()
                self.send_response(resp.status)
                self.send_header("Content-Type", resp.headers.get("Content-Type", "application/octet-stream"))
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
        except Exception as exc:
            if hasattr(exc, "code") and hasattr(exc, "read"):
                data = exc.read()
                self.send_response(exc.code)
                self.send_header("Content-Type", exc.headers.get("Content-Type", "application/json") if getattr(exc, "headers", None) else "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            else:
                self._send_json({"ok": False, "error": f"Screener proxy error: {exc}"}, status=502)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)

        if parsed.path == "/api/login":
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                pin = str(json.loads(raw.decode("utf-8")).get("pin", "")).strip()
            except Exception:
                pin = ""
            if not APP_PIN or secrets.compare_digest(pin, APP_PIN):
                tok = _make_auth_token()
                _AUTH_SESSIONS.add(tok)
                body = json.dumps({"ok": True}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Set-Cookie", f"nse_auth={tok}; Path=/; HttpOnly; SameSite=Lax; Max-Age={_SESSION_TTL_SEC}")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            else:
                self._send_json({"ok": False, "error": "Wrong PIN"}, status=401)
            return

        if parsed.path == "/api/logout":
            tok = self._get_session_token()
            _AUTH_SESSIONS.discard(tok)
            if tok:
                _AUTH_REVOKED.add(tok)
            body = json.dumps({"ok": True, "pinConfigured": bool(APP_PIN)}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Set-Cookie", "nse_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        if not self._is_authenticated():
            self._send_json({"ok": False, "error": "PIN required"}, status=401)
            return

        if _is_screener_route(parsed.path):
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b""
            self._proxy_screener("POST", parsed.path, parsed.query, body=raw)
            return

        symbols = load_symbols()
        if parsed.path == "/api/draft/state":
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                payload = json.loads(raw.decode("utf-8"))
                state_obj = payload.get("state") if isinstance(payload, dict) and "state" in payload else payload
                meta = _draft_db_save(state_obj, "default")
                self._send_json({"ok": True, "storage": "sqlite", **meta})
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=400)
            return

        if parsed.path == "/api/settings":
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                body = json.loads(raw.decode("utf-8"))
                st = load_settings()
                if "telegramEnabled" in body:
                    st["telegramEnabled"] = bool(body["telegramEnabled"])
                if "telegramChatId" in body:
                    st["telegramChatId"] = str(body["telegramChatId"]).strip()
                new_tok = str(body.get("telegramBotToken", "")).strip()
                if new_tok:
                    st["telegramBotToken"] = new_tok
                save_settings(st)
                self._send_json({"ok": True})
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=400)
            return

        if parsed.path == "/api/telegram/send":
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                body = json.loads(raw.decode("utf-8"))
                text = str(body.get("text", "")).strip()
                force = bool(body.get("force", False))
                priority = str(body.get("priority", "routine")).strip().lower()
                raw_key = str(body.get("dedupeKey", "")).strip()
                default_cd = 15.0 if priority == "critical" else 300.0
                cooldown_sec = float(body.get("cooldownSec", default_cd) or default_cd)
                norm = re.sub(r"\s+", " ", text.lower())[:240]
                dedupe_key = raw_key or hashlib.sha256(norm.encode("utf-8")).hexdigest()[:20]

                st = load_settings()
                if not force and not st.get("telegramEnabled"):
                    self._send_json({"ok": False, "skipped": True, "error": "Telegram alerts disabled"})
                    return

                # Manual test alerts bypass burst cap
                is_manual = bool(body.get("manual", False))
                if not is_manual:
                    allowed, reason, send_notice = _tg_allow_send(dedupe_key, priority, max(5.0, cooldown_sec))
                    if not allowed:
                        if send_notice:
                            notice = (
                                "🔇 <b>Alert Flood Paused (2 min)</b>\n"
                                "Too many routine/warning alerts fired in a short burst.\n"
                                "Critical <b>SL HIT / TGT HIT</b> alerts remain <b>ACTIVE</b>."
                            )
                            send_telegram_message(
                                notice,
                                token=str(body.get("botToken", "")).strip(),
                                chat_id=str(body.get("chatId", "")).strip(),
                                silent=True,
                            )
                        self._send_json({"ok": True, reason: True, "message": f"Suppressed ({reason})"})
                        return

                # Ring loudly for CRITICAL (SL/TGT HIT), WARNING (SL NEAR), & manual tests.
                # Only routine OI noise & flood-paused notices arrive silently!
                silent = (priority == "routine") and (not is_manual)
                ok, msg = send_telegram_message(
                    text,
                    token=str(body.get("botToken", "")).strip(),
                    chat_id=str(body.get("chatId", "")).strip(),
                    silent=silent,
                )
                self._send_json({"ok": ok, "message": msg}, status=200 if ok else 400)
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=500)
            return

        if parsed.path == "/api/sync-yf":
            raw_syms = (qs.get("symbols", [""])[0] or "").strip()
            cmd = [sys.executable, "-u", str(BASE_DIR / "fetch_yf.py")]
            if raw_syms:
                valid = [s.strip().upper() for s in raw_syms.split(",") if s.strip().upper() in symbols]
                if valid:
                    cmd += ["--symbols", *valid]
            if not _SYNC_LOCK.acquire(blocking=False):
                self._send_json({"ok": False, "error": "Another sync is already running"}, status=409)
                return
            try:
                proc = subprocess.run(cmd, cwd=str(BASE_DIR), capture_output=True, text=True, timeout=300)
                if proc.returncode != 0:
                    self._send_json({"ok": False, "error": (proc.stderr or proc.stdout or "yfinance sync failed")[-400:]}, status=500)
                    return
                _LIVE_CACHE.clear()
                self._send_json({"ok": True, "output": (proc.stdout or "")[-600:]})
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=500)
            finally:
                _SYNC_LOCK.release()
            return

        if parsed.path == "/api/update-data":
            raw_syms = (qs.get("symbols", [""])[0] or "").strip()
            target_syms = [s.strip().upper() for s in raw_syms.split(",") if s.strip() and s.strip().upper() in symbols]
            if not target_syms:
                self._send_json({"ok": False, "error": "No valid local symbols selected to update"}, status=400)
                return
            low_mem = bool(os.environ.get("RENDER") or os.environ.get("LOW_MEM") or os.environ.get("RAILWAY_ENVIRONMENT") or os.environ.get("FLY_APP_NAME"))
            if not _SYNC_LOCK.acquire(blocking=False):
                self._send_json({"ok": False, "error": "Another sync is already running"}, status=409)
                return
            try:
                if low_mem:
                    # Run in-process on low-RAM cloud hosts to avoid spawning a second Python+pandas process (~150 MB spike)
                    import gc
                    from fetch_yf import load_registry, save_registry, sync_symbol
                    reg = load_registry()
                    for s in target_syms:
                        if s in reg:
                            sync_symbol(s, reg[s])
                            save_registry(reg)
                    gc.collect()
                else:
                    proc = subprocess.run(
                        [sys.executable, "-u", str(BASE_DIR / "fetch_hf.py"), "--symbols", *target_syms],
                        cwd=str(BASE_DIR),
                        capture_output=True,
                        text=True,
                        timeout=600,
                    )
                    if proc.returncode != 0:
                        self._send_json({"ok": False, "error": (proc.stderr or proc.stdout or "Update failed")[-400:]}, status=500)
                        return
                updated = load_symbols()
                _LIVE_CACHE.clear()
                self._send_json({
                    "ok": True,
                    "mode": "lite" if low_mem else "full",
                    "updated": [s for s in target_syms if s in updated],
                })
            except subprocess.TimeoutExpired:
                self._send_json({"ok": False, "error": "Update timed out"}, status=504)
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=500)
            finally:
                _SYNC_LOCK.release()
            return

        if parsed.path == "/api/fetch":
            target = (qs.get("symbol", [""])[0] or "").strip().upper()
            if not target:
                self._send_json({"ok": False, "error": "Missing symbol"}, status=400)
                return
            req_host = (self.headers.get("Host") or "").lower().split(":")[0]
            is_render_req = bool(os.environ.get("RENDER") or req_host.endswith(".onrender.com"))
            allowed_cloud_indices = {"SENSEX", "NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"}
            if is_render_req and target not in allowed_cloud_indices:
                self._send_json({
                    "ok": False,
                    "error": "On Render (free tier), only the 5 indices (NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY, SENSEX) are allowed to save storage. Use localhost to download stocks.",
                }, status=403)
                return
            if target in symbols:
                self._send_json({"ok": True, "alreadyLoaded": True, "symbol": fetch_symbol_meta(symbols, target)})
                return
            # Verify target exists in catalog to prevent arbitrary input
            if not any(c["symbol"].upper() == target for c in load_catalog()):
                self._send_json({"ok": False, "error": f"Symbol '{target}' not found in catalog"}, status=404)
                return
            low_mem = bool(os.environ.get("RENDER") or os.environ.get("LOW_MEM") or os.environ.get("RAILWAY_ENVIRONMENT") or os.environ.get("FLY_APP_NAME"))
            if not _SYNC_LOCK.acquire(blocking=False):
                self._send_json({"ok": False, "error": "Another download/sync is already running. Please wait a few seconds."}, status=409)
                return
            try:
                if low_mem:
                    # Cloud free-tier safe: run in-process (no second Python+pandas spawn) + cap extra equity DBs at 3
                    import gc
                    from fetch_lite import DEFAULT_LIST, _slugify, fetch_one
                    from fetch_yf import load_registry, save_registry, to_yf_ticker

                    protected = {"SENSEX", "NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"}
                    max_extra = int(os.environ.get("MAX_CLOUD_EXTRA_DB", "3"))
                    reg = load_registry()
                    extras = [k for k in reg.keys() if k not in protected]
                    while len(extras) >= max_extra:
                        old_sym = extras.pop(0)
                        old_cfg = reg.pop(old_sym, None)
                        if old_cfg and old_cfg.get("dbFile"):
                            base_db = DATA_DIR / old_cfg["dbFile"]
                            for suf in ("", "-wal", "-shm"):
                                p = Path(str(base_db) + suf)
                                if p.exists():
                                    try:
                                        p.unlink()
                                    except Exception:
                                        pass
                    save_registry(reg)

                    default_map = {d[0]: d for d in DEFAULT_LIST}
                    if target in default_map:
                        _, slug, label, name, color, yf_sym = default_map[target]
                    else:
                        slug = _slugify(target)
                        label = target
                        name = target
                        color = "#38bdf8"
                        yf_sym = to_yf_ticker(target)
                    fetch_one(reg, target, slug, label, name, color, yf_sym)
                    gc.collect()
                else:
                    proc = subprocess.run(
                        [sys.executable, "-u", str(BASE_DIR / "fetch_hf.py"), "--symbols", target],
                        cwd=str(BASE_DIR),
                        capture_output=True,
                        text=True,
                        timeout=300,
                    )
                    if proc.returncode != 0:
                        self._send_json({"ok": False, "error": (proc.stderr or proc.stdout or "Fetch failed")[-400:]}, status=500)
                        return
                    # Immediately top up recent candles to today via yfinance so newly added symbols have no gap
                    try:
                        subprocess.run(
                            [sys.executable, "-u", str(BASE_DIR / "fetch_yf.py"), "--symbols", target],
                            cwd=str(BASE_DIR),
                            capture_output=True,
                            text=True,
                            timeout=120,
                        )
                    except Exception:
                        pass
                updated = load_symbols()
                meta = fetch_symbol_meta(updated, target) if target in updated else None
                if not meta:
                    self._send_json({"ok": False, "error": f"No data returned for '{target}'"}, status=404)
                    return
                self._send_json({"ok": True, "alreadyLoaded": False, "mode": "lite" if low_mem else "full", "symbol": meta})
            except subprocess.TimeoutExpired:
                self._send_json({"ok": False, "error": "Fetch timed out"}, status=504)
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=500)
            finally:
                _SYNC_LOCK.release()
            return

        sym = resolve_symbol(symbols, qs.get("symbol", [None])[0])
        if parsed.path == "/api/drawings" and sym:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                drawings = json.loads(raw.decode("utf-8")).get("drawings", [])
                p = drawings_path(sym, symbols[sym]["slug"])
                p.write_text(json.dumps(drawings, indent=2), encoding="utf-8")
                self._send_json({"ok": True, "symbol": sym, "count": len(drawings)})
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=400)
            return
        self.send_error(404, "Not Found")

    def do_DELETE(self) -> None:
        if not self._is_authenticated():
            self._send_json({"ok": False, "error": "PIN required"}, status=401)
            return
        parsed = urlparse(self.path)
        if _is_screener_route(parsed.path):
            self._proxy_screener("DELETE", parsed.path, parsed.query)
            return
        qs = parse_qs(parsed.query)
        symbols = load_symbols()
        req_sym_raw = (qs.get("symbol", [""])[0] or "").strip().upper()
        sym = resolve_symbol(symbols, qs.get("symbol", [None])[0])
        if parsed.path == "/api/drawings" and sym:
            p = drawings_path(sym, symbols[sym]["slug"])
            p.write_text("[]", encoding="utf-8")
            self._send_json({"ok": True, "symbol": sym, "count": 0})
            return
        if parsed.path == "/api/symbol" and req_sym_raw:
            protected = {"SENSEX", "NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"}
            if req_sym_raw in protected:
                self._send_json({"ok": False, "error": f"{req_sym_raw} is a core index and cannot be deleted"}, status=400)
                return
            try:
                from fetch_yf import load_registry, save_registry
                reg = load_registry()
                cfg = reg.pop(req_sym_raw, None)
                if not cfg:
                    self._send_json({"ok": False, "error": f"{req_sym_raw} is not currently stored"}, status=404)
                    return
                freed_bytes = 0
                if cfg.get("dbFile"):
                    base_db = DATA_DIR / cfg["dbFile"]
                    for suf in ("", "-wal", "-shm"):
                        p = Path(str(base_db) + suf)
                        if p.exists():
                            try:
                                freed_bytes += p.stat().st_size
                                p.unlink()
                            except Exception:
                                pass
                save_registry(reg)
                self._send_json({
                    "ok": True,
                    "symbol": req_sym_raw,
                    "freedMb": round(freed_bytes / (1024 * 1024), 2),
                })
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=500)
            return
        self.send_error(404, "Not Found")


# ---------- Embedded Nifty50 S/R Screener (single-server proxy) ----------
SCREENER_DIR = BASE_DIR / "screener"
_SCREENER_PROC: subprocess.Popen | None = None
_SCREENER_PORT: int | None = None
_SCREENER_HTML_ROUTES = {"/screener", "/screener/", "/backtest", "/tradelog", "/movers", "/near-sr", "/indices"}
_SCREENER_API_EXACT = {
    "/api/universe",
    "/api/trading-dates",
    "/api/suggestions",
    "/api/backtest",
    "/api/cache/refresh",
    "/api/telegram/config",
    "/api/telegram/test",
}


def _is_screener_route(path: str) -> bool:
    return (
        path in _SCREENER_HTML_ROUTES
        or path.startswith("/static/")
        or path.startswith("/api/nifty50/")
        or path in _SCREENER_API_EXACT
    )


def _pick_free_port(preferred: int = 8099) -> int:
    import socket
    for p in (preferred, 0):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", p))
                return s.getsockname()[1]
            except OSError:
                continue
    return preferred


def _start_screener() -> None:
    global _SCREENER_PROC, _SCREENER_PORT
    if not (SCREENER_DIR / "app.py").exists():
        return
    if _SCREENER_PROC and _SCREENER_PROC.poll() is None:
        return
    _SCREENER_PORT = _pick_free_port(8099)
    try:
        _SCREENER_PROC = subprocess.Popen(
            [sys.executable, "-m", "uvicorn", "app:app", "--host", "127.0.0.1", "--port", str(_SCREENER_PORT), "--log-level", "warning"],
            cwd=str(SCREENER_DIR),
        )
        print(f"Embedded Nifty50 S/R Screener active (internal port {_SCREENER_PORT}) -> /screener")
    except Exception as exc:
        print(f"[WARN] Could not start embedded Screener: {exc}")
        _SCREENER_PROC = None
        _SCREENER_PORT = None


def _stop_screener() -> None:
    global _SCREENER_PROC
    if _SCREENER_PROC and _SCREENER_PROC.poll() is None:
        try:
            _SCREENER_PROC.terminate()
            _SCREENER_PROC.wait(timeout=3)
        except Exception:
            try:
                _SCREENER_PROC.kill()
            except Exception:
                pass
    _SCREENER_PROC = None


class ExclusiveHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = False


def main() -> None:
    parser = argparse.ArgumentParser(description="MarketDesk Chart Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8060)
    args = parser.parse_args()

    symbols = load_symbols()
    if not symbols:
        print("No symbols found in data/registry.json. Run `python fetch_hf.py` first.", file=sys.stderr)
        sys.exit(1)

    server = None
    port = args.port
    for candidate in [port, 8061, 8062, 8070, 0]:
        try:
            server = ExclusiveHTTPServer((args.host, candidate), NSEHandler)
            port = server.server_address[1]
            break
        except OSError:
            continue
    if server is None:
        print("Could not bind to a local port.", file=sys.stderr)
        sys.exit(1)

    _start_screener()
    threading.Thread(target=_auto_sync_loop, daemon=True).start()
    threading.Thread(target=_oi_recorder_loop, daemon=True).start()
    print(f"MarketDesk running at http://{args.host}:{port}")
    if _SCREENER_PORT:
        print(f"Nifty50 S/R Screener running at http://{args.host}:{port}/screener")
    print(f"Loaded symbols: {', '.join(symbols.keys())}")
    print("Auto-sync scheduler active: runs yfinance update once daily after 15:45 IST (Mon-Fri)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping server...")
    finally:
        _stop_screener()
        server.server_close()


if __name__ == "__main__":
    main()
