"""Lightweight bootstrap for low-memory cloud hosts (e.g. Render 512 MB free tier).

Builds data/{sensex,nifty,banknifty,finnifty,midcpnifty,crudeoil}.db using
yfinance (1d from 2022-01-03 + 60d 5m/15m/30m/1h + 7d 1m) with <40 MB RAM.
Boots in ~15 seconds and keeps closing-auction spike cleaning enabled.
"""

from __future__ import annotations

import argparse
import json
import re
import sqlite3
from pathlib import Path

import yfinance as yf

from fetch_yf import _iter_df_rows, rebuild_week_month, sync_symbol, to_yf_ticker

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
REGISTRY_PATH = DATA_DIR / "registry.json"

DEFAULT_LIST = [
    ("SENSEX", "sensex", "BSE SENSEX", "BSE SENSEX", "#ef4444", "^BSESN"),
    ("NIFTY", "nifty", "NIFTY 50", "NIFTY 50", "#38bdf8", "^NSEI"),
    ("BANKNIFTY", "banknifty", "BANKNIFTY", "NIFTY BANK", "#4ade80", "^NSEBANK"),
    ("FINNIFTY", "finnifty", "FINNIFTY", "NIFTY FIN SERVICE", "#f59e0b", "NIFTY_FIN_SERVICE.NS"),
    ("MIDCPNIFTY", "midcpnifty", "MIDCPNIFTY", "NIFTY MID SELECT", "#a855f7", "NIFTY_MID_SELECT.NS"),
    ("CRUDEOIL", "crudeoil", "CRUDEOIL ($)", "WTI Crude Oil Futures (CL=F)", "#f97316", "CL=F"),
]


def init_db(db_path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path)
    cur = conn.cursor()
    cur.execute("PRAGMA journal_mode=WAL;")
    for tf in ("1m", "5m", "15m", "30m", "1h", "1d", "1w", "1mo"):
        cur.execute(
            f"""
            CREATE TABLE IF NOT EXISTS candles_{tf} (
                ts TEXT PRIMARY KEY,
                date TEXT NOT NULL,
                time TEXT NOT NULL,
                open REAL NOT NULL,
                high REAL NOT NULL,
                low REAL NOT NULL,
                close REAL NOT NULL,
                volume INTEGER NOT NULL DEFAULT 0
            )
            """
        )
        cur.execute(f"CREATE INDEX IF NOT EXISTS idx_{tf}_date ON candles_{tf}(date)")
    conn.commit()
    return conn


def _slugify(sym: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", sym.strip().lower()).strip("_") or "symbol"


def fetch_one(reg: dict, sym: str, slug: str, label: str, name: str, color: str, yf_sym: str) -> None:
    db_file = f"{slug}.db"
    db_path = DATA_DIR / db_file
    conn = init_db(db_path)
    cur = conn.cursor()
    try:
        df_1d = yf.Ticker(yf_sym).history(start="2022-01-03", interval="1d", auto_adjust=False)
        rows_1d = _iter_df_rows(df_1d, is_intraday=False)
        if rows_1d:
            cur.executemany(
                "INSERT OR REPLACE INTO candles_1d (ts, date, time, open, high, low, close, volume) VALUES (?,?,?,?,?,?,?,?)",
                rows_1d,
            )
            rebuild_week_month(cur)
            conn.commit()
    except Exception as exc:
        print(f"[LiteBoot] WARN {sym} 1d: {exc}", flush=True)
    conn.close()

    reg[sym] = {
        "symbol": sym,
        "slug": slug,
        "label": label,
        "name": name,
        "color": color,
        "dbFile": db_file,
        "hasVolume": False,
        "minDate": "2022-01-03",
        "maxDate": "2022-01-03",
        "tradingDays": 0,
    }
    try:
        sync_symbol(sym, reg[sym])
    except Exception as exc:
        print(f"[LiteBoot] WARN {sym} sync: {exc}", flush=True)
    REGISTRY_PATH.write_text(json.dumps(reg, indent=2), encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description="Lightweight yfinance DB builder (low-RAM cloud safe).")
    parser.add_argument("--symbols", nargs="*", help="Specific symbols to fetch (defaults to core indices).")
    args = parser.parse_args()

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    reg = json.loads(REGISTRY_PATH.read_text(encoding="utf-8")) if REGISTRY_PATH.exists() else {}

    if args.symbols:
        default_map = {d[0]: d for d in DEFAULT_LIST}
        for raw in args.symbols:
            sym = raw.strip().upper()
            if not sym:
                continue
            if sym in default_map:
                _, slug, label, name, color, yf_sym = default_map[sym]
            else:
                slug = _slugify(sym)
                label = sym
                name = sym
                color = "#38bdf8"
                yf_sym = to_yf_ticker(sym)
            fetch_one(reg, sym, slug, label, name, color, yf_sym)
        print("[LiteBoot] Requested symbols ready.", flush=True)
        return

    for sym, slug, label, name, color, yf_sym in DEFAULT_LIST:
        fetch_one(reg, sym, slug, label, name, color, yf_sym)

    print("[LiteBoot] Done! Registry ready.", flush=True)


if __name__ == "__main__":
    main()
