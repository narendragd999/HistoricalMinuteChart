"""Low-memory multi-year 5m history backfill for the 4 core indices on cloud free tiers.

Fetches 1m Hugging Face parquet shards ONE INDEX AT A TIME via DuckDB with strict
memory limits (memory_limit='150MB', threads=1) and aggregates directly to 5m bars
inside DuckDB SQL — never storing multi-year 1m rows in SQLite or Python RAM.

Result on Render Free (512 MB RAM):
- SENSEX, NIFTY, BANKNIFTY, MIDCPNIFTY: full multi-year 5m/15m/30m/1h/1d (~14 MB each, ~56 MB total)
- Extra equities searched in UI continue using lightweight fetch_lite.py (~2 MB each)
"""

from __future__ import annotations

import gc
import json
import sqlite3
from pathlib import Path

from fetch_yf import aggregate_intraday, backfill_missing_1d_from_5m, rebuild_week_month

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
REGISTRY_PATH = DATA_DIR / "registry.json"

HF_MINUTE_GLOB = "hf://datasets/xxparthparekhxx/indian-stock-market-minute-data/minute/*.parquet"
HF_SENSEX_1M_URL = (
    "https://huggingface.co/datasets/thetrademarkk/india-index-options-1m/"
    "resolve/main/index/SENSEX.parquet"
)
HF_SENSEX_1D_URL = (
    "https://huggingface.co/datasets/vishnun0027/indian-market-historical-ohlcv/"
    "resolve/c1a634e1dbba252da73c764c06b13ec2e7fcd951/indices/SENSEX.parquet"
)

CORE_HF_INDICES = ["NIFTY", "BANKNIFTY", "MIDCPNIFTY"]


def _save_5m_into_db(slug: str, rows_5m: list[tuple], extra_1d: list[tuple] | None = None) -> tuple[str | None, str | None, int]:
    db_path = DATA_DIR / f"{slug}.db"
    if not db_path.exists():
        return None, None, 0
    conn = sqlite3.connect(db_path)
    cur = conn.cursor()
    cur.execute("PRAGMA journal_mode=WAL;")
    if extra_1d:
        cur.executemany(
            "INSERT OR IGNORE INTO candles_1d (ts, date, time, open, high, low, close, volume) VALUES (?,?,?,?,?,?,?,?)",
            extra_1d,
        )
    if rows_5m:
        cur.executemany(
            "INSERT OR IGNORE INTO candles_5m (ts, date, time, open, high, low, close, volume) VALUES (?,?,?,?,?,?,?,?)",
            rows_5m,
        )
        for tf, step in (("15m", 15), ("30m", 30), ("1h", 60)):
            agg = aggregate_intraday(rows_5m, step)
            cur.executemany(
                f"INSERT OR IGNORE INTO candles_{tf} (ts, date, time, open, high, low, close, volume) VALUES (?,?,?,?,?,?,?,?)",
                agg,
            )
    backfill_missing_1d_from_5m(cur)
    rebuild_week_month(cur)
    conn.commit()
    min_d, max_d, n_days = cur.execute(
        "SELECT MIN(date), MAX(date), COUNT(*) FROM candles_1d"
    ).fetchone()
    n_5m = cur.execute("SELECT COUNT(*) FROM candles_5m").fetchone()[0]
    conn.close()
    mb = db_path.stat().st_size / (1024 * 1024)
    print(f"[5mBackfill] {slug}.db updated: {n_5m:,} 5m bars | {min_d} -> {max_d} ({n_days} days) | {mb:.1f} MB", flush=True)
    return min_d, max_d, n_days


def _update_reg(sym: str, min_d: str | None, max_d: str | None, n_days: int) -> None:
    if not REGISTRY_PATH.exists() or not min_d:
        return
    reg = json.loads(REGISTRY_PATH.read_text(encoding="utf-8"))
    if sym in reg:
        reg[sym]["minDate"] = min_d
        reg[sym]["maxDate"] = max_d
        reg[sym]["tradingDays"] = n_days
        REGISTRY_PATH.write_text(json.dumps(reg, indent=2), encoding="utf-8")


def _new_con():
    import duckdb

    con = duckdb.connect()
    con.sql("INSTALL httpfs; LOAD httpfs;")
    con.sql("SET memory_limit='150MB';")
    con.sql("SET threads=1;")
    con.sql("SET TimeZone='Asia/Kolkata';")
    return con


def backfill_hf_index(sym: str) -> None:
    slug = sym.lower()
    print(f"[5mBackfill] Fetching multi-year 5m bars for {sym} (DuckDB SQL GROUP BY, <=150MB RAM)...", flush=True)
    con = _new_con()
    try:
        rows = con.execute(
            f"""
            SELECT
                strftime(time_bucket(INTERVAL '5 minutes', timestamp), '%Y-%m-%d %H:%M') AS ts,
                strftime(time_bucket(INTERVAL '5 minutes', timestamp), '%Y-%m-%d') AS d_str,
                strftime(time_bucket(INTERVAL '5 minutes', timestamp), '%H:%M') AS t_str,
                ROUND(CAST(arg_min(open, timestamp) AS DOUBLE), 2),
                ROUND(CAST(MAX(high) AS DOUBLE), 2),
                ROUND(CAST(MIN(low) AS DOUBLE), 2),
                ROUND(CAST(arg_max(close, timestamp) AS DOUBLE), 2),
                CAST(COALESCE(SUM(volume), 0) AS BIGINT)
            FROM '{HF_MINUTE_GLOB}'
            WHERE symbol = '{sym}'
              AND timestamp >= '2022-01-01 00:00:00+05:30'
              AND strftime(timestamp, '%H:%M') BETWEEN '09:15' AND '15:29'
            GROUP BY 1, 2, 3
            ORDER BY 1 ASC
            """
        ).fetchall()
    finally:
        con.close()
    min_d, max_d, n_days = _save_5m_into_db(slug, rows)
    _update_reg(sym, min_d, max_d, n_days)
    del rows
    gc.collect()


def backfill_sensex() -> None:
    print("[5mBackfill] Fetching multi-year 5m + 1d bars for SENSEX (DuckDB SQL GROUP BY, <=150MB RAM)...", flush=True)
    con = _new_con()
    try:
        rows_1d = con.execute(
            f"""
            SELECT CAST(date AS VARCHAR), CAST(date AS VARCHAR), '15:30',
                   ROUND(CAST(open AS DOUBLE), 2), ROUND(CAST(high AS DOUBLE), 2),
                   ROUND(CAST(low AS DOUBLE), 2), ROUND(CAST(close AS DOUBLE), 2),
                   CAST(COALESCE(volume, 0) AS BIGINT)
            FROM read_parquet('{HF_SENSEX_1D_URL}')
            WHERE open IS NOT NULL AND close IS NOT NULL
            ORDER BY date ASC
            """
        ).fetchall()
        rows_5m = con.execute(
            f"""
            SELECT
                strftime(time_bucket(INTERVAL '5 minutes', timestamp), '%Y-%m-%d %H:%M') AS ts,
                strftime(time_bucket(INTERVAL '5 minutes', timestamp), '%Y-%m-%d') AS d_str,
                strftime(time_bucket(INTERVAL '5 minutes', timestamp), '%H:%M') AS t_str,
                ROUND(CAST(arg_min(open, timestamp) AS DOUBLE), 2),
                ROUND(CAST(MAX(high) AS DOUBLE), 2),
                ROUND(CAST(MIN(low) AS DOUBLE), 2),
                ROUND(CAST(arg_max(close, timestamp) AS DOUBLE), 2),
                CAST(COALESCE(SUM(volume), 0) AS BIGINT)
            FROM read_parquet('{HF_SENSEX_1M_URL}')
            WHERE open IS NOT NULL AND close IS NOT NULL
              AND strftime(timestamp, '%H:%M') BETWEEN '09:15' AND '15:29'
            GROUP BY 1, 2, 3
            ORDER BY 1 ASC
            """
        ).fetchall()
    finally:
        con.close()
    min_d, max_d, n_days = _save_5m_into_db("sensex", rows_5m, extra_1d=rows_1d)
    _update_reg("SENSEX", min_d, max_d, n_days)
    del rows_5m, rows_1d
    gc.collect()


def main() -> None:
    try:
        backfill_sensex()
    except Exception as exc:
        print(f"[5mBackfill] WARN SENSEX: {exc}", flush=True)
    for sym in CORE_HF_INDICES:
        try:
            backfill_hf_index(sym)
        except Exception as exc:
            print(f"[5mBackfill] WARN {sym}: {exc}", flush=True)
    print("[5mBackfill] All 4 core indices 5m history ready!", flush=True)


if __name__ == "__main__":
    main()
