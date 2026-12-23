"""Incremental Yahoo Finance (yfinance) updater for HistoricalNSEData.

Fills any gap between each symbol's local SQLite maxDate and today using
yfinance (daily 1d + recent intraday 5m/1m), keeping all existing HF history intact.

Usage:
    python fetch_yf.py
    python fetch_yf.py --symbols NIFTY BANKNIFTY RELIANCE
"""

from __future__ import annotations

import argparse
import json
import sqlite3
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import yfinance as yf

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
REGISTRY_PATH = DATA_DIR / "registry.json"
IST = ZoneInfo("Asia/Kolkata")

INDEX_YF_MAP = {
    "SENSEX": "^BSESN",
    "NIFTY": "^NSEI",
    "BANKNIFTY": "^NSEBANK",
    "FINNIFTY": "NIFTY_FIN_SERVICE.NS",
    "MIDCPNIFTY": "NIFTY_MID_SELECT.NS",
    "INDIA VIX": "^INDIAVIX",
    "NIFTYNXT50": "^NSMIDCP",
    "NIFTY IT": "^CNXIT",
    "NIFTY AUTO": "^CNXAUTO",
    "NIFTY PHARMA": "^CNXPHARMA",
    "NIFTY FMCG": "^CNXFMCG",
    "NIFTY METAL": "^CNXMETAL",
    "NIFTY ENERGY": "^CNXENERGY",
    "CRUDEOIL": "CL=F",
    "BRENT": "BZ=F",
}


def to_yf_ticker(symbol: str) -> str:
    s = symbol.strip().upper()
    if s in INDEX_YF_MAP:
        return INDEX_YF_MAP[s]
    if s.startswith("^") or s.endswith(".NS") or s.endswith(".BO"):
        return s
    return f"{s}.NS"


def load_registry() -> dict:
    if not REGISTRY_PATH.exists():
        return {}
    return json.loads(REGISTRY_PATH.read_text(encoding="utf-8"))


def save_registry(reg: dict) -> None:
    REGISTRY_PATH.write_text(json.dumps(reg, indent=2), encoding="utf-8")


def _iter_df_rows(df, is_intraday: bool):
    if df is None or df.empty:
        return []
    # Flatten MultiIndex columns if yfinance returns them
    cols = df.columns
    def get_val(row, name):
        if hasattr(cols, "nlevels") and cols.nlevels > 1:
            for c in cols:
                if str(c[0]).lower() == name:
                    return row[c]
        return row[name.capitalize()]

    out = []
    for idx, row in df.iterrows():
        try:
            dt = idx.to_pydatetime()
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=IST)
            else:
                dt = dt.astimezone(IST)
            o = float(get_val(row, "open"))
            h = float(get_val(row, "high"))
            l = float(get_val(row, "low"))
            c = float(get_val(row, "close"))
            vol_raw = get_val(row, "volume")
            vol = int(vol_raw) if vol_raw == vol_raw else 0
            if not (o == o and h == h and l == l and c == c):
                continue
            hi = max(o, h, l, c)
            lo = min(o, h, l, c)
            d_str = dt.strftime("%Y-%m-%d")
            t_str = dt.strftime("%H:%M") if is_intraday else "15:30"
            ts = f"{d_str} {t_str}" if is_intraday else d_str
            out.append((ts, d_str, t_str, round(o, 2), round(hi, 2), round(lo, 2), round(c, 2), max(0, vol)))
        except Exception:
            continue
    return out


def clean_closing_spikes(rows: list[tuple], symbol: str) -> tuple[list[tuple], int]:
    """Scrub Yahoo Finance closing-auction stale-low/stale-high spikes (15:10-15:29 IST) for ALL symbols."""
    if not rows:
        return rows, 0
    is_index = symbol.upper() in INDEX_YF_MAP
    # 0.18% catches ~150+ pt SENSEX / ~45+ pt NIFTY stale closing ticks cleanly while keeping real closes intact
    thr = 0.0018 if is_index else 0.0045
    cleaned = []
    fixed = 0
    for i, r in enumerate(rows):
        ts, d_str, t_str, o, h, l, c, vol = r
        if "15:10" <= t_str <= "15:29" and i >= 2 and cleaned[i - 1][1] == d_str:
            prev_c = cleaned[i - 1][6]
            if not prev_c:
                cleaned.append(r)
                continue
            drop_close = abs(prev_c - c) / prev_c
            drop_low = (prev_c - l) / prev_c
            spike_high = (h - prev_c) / prev_c
            if drop_close < thr and (drop_low > thr or spike_high > thr):
                new_o = prev_c if abs(o - prev_c) / prev_c > thr else o
                new_l = min(new_o, c, prev_c) if drop_low > thr else min(l, new_o, c)
                new_h = max(new_o, c, prev_c) if spike_high > thr else max(h, new_o, c)
                if (new_o, new_h, new_l) != (o, h, l):
                    cleaned.append((ts, d_str, t_str, round(new_o, 2), round(new_h, 2), round(new_l, 2), round(c, 2), vol))
                    fixed += 1
                    continue
        cleaned.append(r)
    return cleaned, fixed


def aggregate_intraday(rows_5m: list[tuple], step_min: int) -> list[tuple]:
    buckets: dict[str, list] = {}
    order: list[str] = []
    for ts, d_str, t_str, o, h, l, c, vol in rows_5m:
        hr = int(t_str[0:2])
        mn = int(t_str[3:5])
        tb = f"{hr:02d}:00" if step_min == 60 else f"{hr:02d}:{(mn // step_min) * step_min:02d}"
        bkey = f"{d_str} {tb}"
        if bkey not in buckets:
            buckets[bkey] = [bkey, d_str, tb, o, h, l, c, vol]
            order.append(bkey)
        else:
            b = buckets[bkey]
            if h > b[4]: b[4] = h
            if l < b[5]: b[5] = l
            b[6] = c
            b[7] += vol
    return [tuple(buckets[k]) for k in order]


def backfill_missing_1d_from_5m(cur: sqlite3.Cursor) -> int:
    """Ensure every trading date present in candles_5m also has a row in candles_1d.
    Fixes Yahoo Finance gaps where interval='1d' omits recent days (e.g. yesterday's close).
    """
    existing = {r[0] for r in cur.execute("SELECT date FROM candles_1d").fetchall()}
    dates_5m = [r[0] for r in cur.execute("SELECT DISTINCT date FROM candles_5m ORDER BY date ASC").fetchall()]
    missing = [d for d in dates_5m if d not in existing]
    if not missing:
        return 0
    to_insert = []
    for d_str in missing:
        bars = cur.execute(
            "SELECT open, high, low, close, volume FROM candles_5m WHERE date = ? ORDER BY ts ASC",
            (d_str,),
        ).fetchall()
        if not bars:
            continue
        o = bars[0][0]
        h = max(b[1] for b in bars)
        l = min(b[2] for b in bars)
        c = bars[-1][3]
        vol = sum(b[4] or 0 for b in bars)
        to_insert.append((d_str, d_str, "15:30", o, h, l, c, vol))
    if to_insert:
        cur.executemany(
            "INSERT OR REPLACE INTO candles_1d (ts, date, time, open, high, low, close, volume) VALUES (?,?,?,?,?,?,?,?)",
            to_insert,
        )
    return len(to_insert)


def rebuild_week_month(cur: sqlite3.Cursor) -> None:
    rows_1d = cur.execute(
        "SELECT date, open, high, low, close, volume FROM candles_1d ORDER BY date ASC"
    ).fetchall()
    wk_b, wk_o = {}, []
    mo_b, mo_o = {}, []
    for d_str, o, h, l, c, vol in rows_1d:
        dt = datetime.strptime(d_str, "%Y-%m-%d")
        iy, iw, _ = dt.isocalendar()
        wk = f"{iy}-W{iw:02d}"
        if wk not in wk_b:
            wk_b[wk] = [d_str, d_str, "15:30", o, h, l, c, vol]
            wk_o.append(wk)
        else:
            b = wk_b[wk]
            if h > b[4]: b[4] = h
            if l < b[5]: b[5] = l
            b[6] = c
            b[7] += vol
            b[0] = d_str
            b[1] = d_str

        mk = d_str[:7]
        if mk not in mo_b:
            mo_b[mk] = [d_str, d_str, "15:30", o, h, l, c, vol]
            mo_o.append(mk)
        else:
            b = mo_b[mk]
            if h > b[4]: b[4] = h
            if l < b[5]: b[5] = l
            b[6] = c
            b[7] += vol
            b[0] = d_str
            b[1] = d_str

    cur.execute("DELETE FROM candles_1w")
    cur.executemany(
        "INSERT OR REPLACE INTO candles_1w (ts, date, time, open, high, low, close, volume) VALUES (?,?,?,?,?,?,?,?)",
        [tuple(wk_b[k]) for k in wk_o],
    )
    cur.execute("DELETE FROM candles_1mo")
    cur.executemany(
        "INSERT OR REPLACE INTO candles_1mo (ts, date, time, open, high, low, close, volume) VALUES (?,?,?,?,?,?,?,?)",
        [tuple(mo_b[k]) for k in mo_o],
    )


def sync_symbol(sym: str, cfg: dict) -> dict:
    db_path = DATA_DIR / cfg["dbFile"]
    if not db_path.exists():
        return {"symbol": sym, "ok": False, "error": "DB missing"}

    ticker_str = to_yf_ticker(sym)
    conn = sqlite3.connect(db_path)
    cur = conn.cursor()
    cur.execute("PRAGMA journal_mode=WAL;")
    local_max = cur.execute("SELECT MAX(date) FROM candles_1d").fetchone()[0] or "2024-01-01"

    # 1. Daily gap fill from local_max - 3 days to tomorrow
    start_dt = (datetime.strptime(local_max, "%Y-%m-%d") - timedelta(days=3)).strftime("%Y-%m-%d")
    end_dt = (datetime.now(IST) + timedelta(days=1)).strftime("%Y-%m-%d")

    tkr = yf.Ticker(ticker_str)
    added_1d = 0
    added_5m = 0
    added_1m = 0

    try:
        df_1d = tkr.history(start=start_dt, end=end_dt, interval="1d", auto_adjust=False)
        rows_1d = _iter_df_rows(df_1d, is_intraday=False)
        if rows_1d:
            cur.executemany(
                "INSERT OR REPLACE INTO candles_1d (ts, date, time, open, high, low, close, volume) VALUES (?,?,?,?,?,?,?,?)",
                rows_1d,
            )
            added_1d = len(rows_1d)
    except Exception as e:
        print(f"  [WARN] {sym} 1d error: {e}")

    # 2. Recent 5m intraday (max 60d from Yahoo Finance) -> also aggregate 15m, 30m, 1h
    try:
        df_5m = tkr.history(period="60d", interval="5m", auto_adjust=False)
        rows_5m = _iter_df_rows(df_5m, is_intraday=True)
        rows_5m, fixed_5m = clean_closing_spikes(rows_5m, sym)
        if fixed_5m:
            print(f"  [CLEAN] {sym}: scrubbed {fixed_5m} closing-auction spike(s) in 5m bars")
        if rows_5m:
            cur.executemany(
                "INSERT OR REPLACE INTO candles_5m (ts, date, time, open, high, low, close, volume) VALUES (?,?,?,?,?,?,?,?)",
                rows_5m,
            )
            added_5m = len(rows_5m)
            for tf, step in (("15m", 15), ("30m", 30), ("1h", 60)):
                agg = aggregate_intraday(rows_5m, step)
                cur.executemany(
                    f"INSERT OR REPLACE INTO candles_{tf} (ts, date, time, open, high, low, close, volume) VALUES (?,?,?,?,?,?,?,?)",
                    agg,
                )
    except Exception as e:
        print(f"  [WARN] {sym} 5m error: {e}")

    # 3. Recent 1m intraday (max 7d from Yahoo Finance)
    try:
        df_1m = tkr.history(period="7d", interval="1m", auto_adjust=False)
        rows_1m = _iter_df_rows(df_1m, is_intraday=True)
        rows_1m, fixed_1m = clean_closing_spikes(rows_1m, sym)
        if fixed_1m:
            print(f"  [CLEAN] {sym}: scrubbed {fixed_1m} closing-auction spike(s) in 1m bars")
        if rows_1m:
            cur.executemany(
                "INSERT OR REPLACE INTO candles_1m (ts, date, time, open, high, low, close, volume) VALUES (?,?,?,?,?,?,?,?)",
                rows_1m,
            )
            added_1m = len(rows_1m)
    except Exception as e:
        print(f"  [WARN] {sym} 1m error: {e}")

    filled_1d = backfill_missing_1d_from_5m(cur)
    if filled_1d:
        print(f"  [BACKFILL] {sym}: filled {filled_1d} missing daily row(s) from 5m bars")

    if added_1d > 0 or filled_1d > 0:
        rebuild_week_month(cur)

    conn.commit()
    new_min, new_max, n_days = cur.execute(
        "SELECT MIN(date), MAX(date), COUNT(*) FROM candles_1d"
    ).fetchone()
    conn.close()

    cfg["minDate"] = new_min
    cfg["maxDate"] = new_max
    cfg["tradingDays"] = n_days
    print(f"  {sym:11} ({ticker_str:20}) | {local_max} -> {new_max} | +1d:{added_1d} +5m:{added_5m} +1m:{added_1m}")
    return {
        "symbol": sym,
        "yfTicker": ticker_str,
        "ok": True,
        "prevMax": local_max,
        "newMax": new_max,
        "added1d": added_1d,
        "added5m": added_5m,
        "added1m": added_1m,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Update local HistoricalNSEData SQLite DBs from yfinance.")
    parser.add_argument("--symbols", nargs="*", help="Symbols to update (defaults to all loaded)")
    args = parser.parse_args()

    reg = load_registry()
    if not reg:
        print("No symbols in registry.json")
        return

    targets = [s.strip().upper() for s in args.symbols] if args.symbols else list(reg.keys())
    results = []
    print(f"Syncing {len(targets)} symbol(s) from Yahoo Finance (yfinance)...")
    for sym in targets:
        if sym in reg:
            results.append(sync_symbol(sym, reg[sym]))
            save_registry(reg)
    print("Done! Registry updated.")


if __name__ == "__main__":
    main()
