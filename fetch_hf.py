"""Fetch selected NSE symbols (1m candles, IST) from Hugging Face Parquet shards via DuckDB
and build fast per-symbol SQLite databases with pre-aggregated timeframes.

Default indices: NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY (exact 2x2 grid).
You can also fetch any NSE stock/ETF/index later:
    python fetch_hf.py --symbols RELIANCE HDFCBANK TCS "INDIA VIX"
"""

from __future__ import annotations

import argparse
import json
import re
import sqlite3
from datetime import datetime
from pathlib import Path

import duckdb

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
REGISTRY_PATH = DATA_DIR / "registry.json"
HF_MINUTE_GLOB = "hf://datasets/xxparthparekhxx/indian-stock-market-minute-data/minute/*.parquet"

DEFAULT_SYMBOLS = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"]

META_PRESETS = {
    "NIFTY": {"label": "NIFTY 50", "name": "NIFTY 50", "color": "#38bdf8"},
    "BANKNIFTY": {"label": "BANKNIFTY", "name": "NIFTY BANK", "color": "#4ade80"},
    "FINNIFTY": {"label": "FINNIFTY", "name": "NIFTY FIN SERVICE", "color": "#f59e0b"},
    "MIDCPNIFTY": {"label": "MIDCPNIFTY", "name": "NIFTY MID SELECT", "color": "#a855f7"},
    "INDIA VIX": {"label": "INDIA VIX", "name": "INDIA VIX", "color": "#f43f5e"},
    "NIFTYNXT50": {"label": "NIFTY NXT50", "name": "NIFTY NEXT 50", "color": "#14b8a6"},
}

PALETTE = ["#38bdf8", "#4ade80", "#f59e0b", "#a855f7", "#ec4899", "#14b8a6", "#f97316", "#60a5fa"]


def slugify(sym: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", sym.strip().lower()).strip("_")


def load_registry() -> dict:
    if REGISTRY_PATH.exists():
        try:
            return json.loads(REGISTRY_PATH.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {}


def save_registry(reg: dict) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    REGISTRY_PATH.write_text(json.dumps(reg, indent=2), encoding="utf-8")


def write_symbol_db(symbol: str, rows: list[tuple], reg: dict) -> None:
    """rows: sorted list of (ts_ist, date, time, open, high, low, close, volume)."""
    if not rows:
        print(f"  [WARN] No rows found for {symbol}")
        return

    slug = slugify(symbol)
    db_path = DATA_DIR / f"{slug}.db"
    if db_path.exists():
        db_path.unlink()

    conn = sqlite3.connect(db_path)
    cur = conn.cursor()
    cur.execute("PRAGMA journal_mode=WAL;")
    cur.execute("PRAGMA synchronous=OFF;")

    cur.execute(
        """
        CREATE TABLE candles_1m (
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
    cur.execute("CREATE INDEX idx_1m_date ON candles_1m(date)")
    cur.executemany(
        "INSERT OR REPLACE INTO candles_1m (ts, date, time, open, high, low, close, volume) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        rows,
    )

    tfs = ["5m", "15m", "30m", "1h", "1d", "1w", "1mo"]
    buckets: dict[str, dict[str, list]] = {tf: {} for tf in tfs}
    orders: dict[str, list[str]] = {tf: [] for tf in tfs}

    for ts, d_str, t_str, o, h, l, c, vol in rows:
        yr = int(ts[0:4])
        mo = int(ts[5:7])
        dy = int(ts[8:10])
        hr = int(ts[11:13])
        mn = int(ts[14:16])

        for tf, m_step in (("5m", 5), ("15m", 15), ("30m", 30), ("1h", 60)):
            t_b = f"{hr:02d}:00" if m_step == 60 else f"{hr:02d}:{(mn // m_step) * m_step:02d}"
            bkey = f"{d_str} {t_b}"
            bmap = buckets[tf]
            if bkey not in bmap:
                bmap[bkey] = [bkey, d_str, t_b, o, h, l, c, vol]
                orders[tf].append(bkey)
            else:
                b = bmap[bkey]
                if h > b[4]: b[4] = h
                if l < b[5]: b[5] = l
                b[6] = c
                b[7] += vol

        # 1d
        bmap = buckets["1d"]
        if d_str not in bmap:
            bmap[d_str] = [d_str, d_str, "15:30", o, h, l, c, vol]
            orders["1d"].append(d_str)
        else:
            b = bmap[d_str]
            if h > b[4]: b[4] = h
            if l < b[5]: b[5] = l
            b[6] = c
            b[7] += vol

        # 1w
        iso_year, iso_week, _ = datetime(yr, mo, dy).isocalendar()
        wk_key = f"{iso_year}-W{iso_week:02d}"
        bmap = buckets["1w"]
        if wk_key not in bmap:
            bmap[wk_key] = [d_str, d_str, "15:30", o, h, l, c, vol]
            orders["1w"].append(wk_key)
        else:
            b = bmap[wk_key]
            if h > b[4]: b[4] = h
            if l < b[5]: b[5] = l
            b[6] = c
            b[7] += vol
            b[0] = d_str
            b[1] = d_str

        # 1mo
        mo_key = ts[0:7]
        bmap = buckets["1mo"]
        if mo_key not in bmap:
            bmap[mo_key] = [d_str, d_str, "15:30", o, h, l, c, vol]
            orders["1mo"].append(mo_key)
        else:
            b = bmap[mo_key]
            if h > b[4]: b[4] = h
            if l < b[5]: b[5] = l
            b[6] = c
            b[7] += vol
            b[0] = d_str
            b[1] = d_str

    for tf in tfs:
        table = f"candles_{tf}"
        cur.execute(
            f"""
            CREATE TABLE {table} (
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
        cur.execute(f"CREATE INDEX idx_{tf}_date ON {table}(date)")
        agg = [tuple(buckets[tf][k]) for k in orders[tf]]
        cur.executemany(
            f"INSERT OR REPLACE INTO {table} (ts, date, time, open, high, low, close, volume) "
            f"VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            agg,
        )
        print(f"    {table}: {len(agg):,}")

    conn.commit()
    min_d, max_d, n_days, min_p, max_p, sum_vol = cur.execute(
        "SELECT MIN(date), MAX(date), COUNT(*), MIN(low), MAX(high), SUM(volume) FROM candles_1d"
    ).fetchone()
    conn.close()

    preset = META_PRESETS.get(symbol, {})
    color = preset.get("color") or PALETTE[len(reg) % len(PALETTE)]
    reg[symbol] = {
        "symbol": symbol,
        "slug": slug,
        "label": preset.get("label", symbol),
        "name": preset.get("name", symbol),
        "color": color,
        "dbFile": f"{slug}.db",
        "hasVolume": bool(sum_vol and sum_vol > 0),
        "minDate": min_d,
        "maxDate": max_d,
        "tradingDays": n_days,
    }
    print(f"  Saved {db_path.name} ({db_path.stat().st_size/(1024*1024):.1f} MB) | {min_d} -> {max_d} ({n_days} days)")


def main() -> None:
    parser = argparse.ArgumentParser(description="Fetch NSE minute data from Hugging Face via DuckDB.")
    parser.add_argument("--symbols", nargs="+", default=DEFAULT_SYMBOLS, help="NSE symbol names to fetch")
    parser.add_argument("--since", default="2022-01-01", help="Start date (YYYY-MM-DD)")
    args = parser.parse_args()

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    reg = load_registry()
    symbols = [s.strip().upper() for s in args.symbols if s.strip()]
    print(f"Connecting DuckDB to Hugging Face dataset for: {', '.join(symbols)}")

    con = duckdb.connect()
    con.sql("INSTALL httpfs; LOAD httpfs;")
    con.sql("SET TimeZone='Asia/Kolkata';")

    sym_list_sql = ", ".join("'" + s.replace("'", "''") + "'" for s in symbols)
    query = f"""
        SELECT
            symbol,
            strftime(timestamp, '%Y-%m-%d %H:%M') AS ts,
            strftime(timestamp, '%Y-%m-%d') AS d_str,
            strftime(timestamp, '%H:%M') AS t_str,
            CAST(open AS DOUBLE) AS open,
            CAST(high AS DOUBLE) AS high,
            CAST(low AS DOUBLE) AS low,
            CAST(close AS DOUBLE) AS close,
            CAST(COALESCE(volume, 0) AS BIGINT) AS volume
        FROM '{HF_MINUTE_GLOB}'
        WHERE symbol IN ({sym_list_sql})
          AND timestamp >= '{args.since} 00:00:00+05:30'
        ORDER BY symbol, ts
    """
    print("Querying remote Parquet shards (only downloading matching row groups)...")
    res = con.execute(query)

    grouped: dict[str, list[tuple]] = {s: [] for s in symbols}
    total = 0
    while True:
        chunk = res.fetchmany(50000)
        if not chunk:
            break
        total += len(chunk)
        for sym, ts, d_str, t_str, o, h, l, c, vol in chunk:
            hi = max(o, h, l, c)
            lo = min(o, h, l, c)
            grouped[sym].append((ts, d_str, t_str, round(o, 2), round(hi, 2), round(lo, 2), round(c, 2), int(vol or 0)))
        print(f"  Fetched {total:,} rows...")

    con.close()
    print(f"Total fetched: {total:,} 1m rows. Building SQLite DBs...")

    for sym in symbols:
        print(f"\n=== {sym} ({len(grouped[sym]):,} 1m rows) ===")
        write_symbol_db(sym, grouped[sym], reg)
        save_registry(reg)

    print(f"\nDone! Registry updated: {REGISTRY_PATH}")


if __name__ == "__main__":
    main()
