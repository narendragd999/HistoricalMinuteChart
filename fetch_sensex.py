"""Build data/sensex.db on demand from public sources (no API key required).

Sources merged chronologically (newest wins on overlap):
1. vishnun0027/indian-market-historical-ohlcv (HF): 1D history from 1997-07-01 -> 2022-01-02
2. sandeepkapri/Sensex-Minute-Data (GitHub): 1m history from 2018-03-09 -> 2022-08-30
3. thetrademarkk/india-index-options-1m (HF): 1m history from 2022-09-01 -> 2026-07-02
4. Groww public charting API: rolling 1y 5m candles (clean, spike-free)
5. Yahoo Finance (fetch_yf.py): recent 1d/5m/1m candles up to today (with closing-spike scrubbing)

Usage:
    python fetch_sensex.py
"""

from __future__ import annotations

import csv
import json
import shutil
import sqlite3
import subprocess
import tempfile
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import duckdb

from fetch_yf import aggregate_intraday, rebuild_week_month, sync_symbol

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
REGISTRY_PATH = DATA_DIR / "registry.json"
DB_PATH = DATA_DIR / "sensex.db"
IST = ZoneInfo("Asia/Kolkata")

HF_DAILY_URL = (
    "https://huggingface.co/datasets/vishnun0027/indian-market-historical-ohlcv/"
    "resolve/c1a634e1dbba252da73c764c06b13ec2e7fcd951/indices/SENSEX.parquet"
)
GH_1M_2018_URL = (
    "https://raw.githubusercontent.com/sandeepkapri/Sensex-Minute-Data/main/sensex_candlestick_data.csv"
)
HF_1M_2022_URL = (
    "https://huggingface.co/datasets/thetrademarkk/india-index-options-1m/"
    "resolve/main/index/SENSEX.parquet"
)


def init_db() -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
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


def upsert_intraday(cur: sqlite3.Cursor, rows_1m: list[tuple], ignore: bool = True) -> None:
    verb = "INSERT OR IGNORE" if ignore else "INSERT OR REPLACE"
    cur.executemany(
        f"{verb} INTO candles_1m (ts, date, time, open, high, low, close, volume) VALUES (?,?,?,?,?,?,?,?)",
        rows_1m,
    )
    for tf, step in (("5m", 5), ("15m", 15), ("30m", 30), ("1h", 60)):
        agg = aggregate_intraday(rows_1m, step)
        cur.executemany(
            f"{verb} INTO candles_{tf} (ts, date, time, open, high, low, close, volume) VALUES (?,?,?,?,?,?,?,?)",
            agg,
        )


def register_sensex_first(min_d: str, max_d: str, trading_days: int) -> dict:
    reg = json.loads(REGISTRY_PATH.read_text(encoding="utf-8")) if REGISTRY_PATH.exists() else {}
    entry = {
        "symbol": "SENSEX",
        "slug": "sensex",
        "label": "BSE SENSEX",
        "name": "BSE SENSEX",
        "color": "#ef4444",
        "dbFile": "sensex.db",
        "hasVolume": False,
        "minDate": min_d,
        "maxDate": max_d,
        "tradingDays": trading_days,
    }
    new_reg = {"SENSEX": entry}
    for k, v in reg.items():
        if k != "SENSEX":
            new_reg[k] = v
    REGISTRY_PATH.write_text(json.dumps(new_reg, indent=2), encoding="utf-8")
    return new_reg


def main() -> None:
    conn = init_db()
    cur = conn.cursor()

    # 1. Daily 1997-2026 from Hugging Face
    print("[1/5] Fetching SENSEX daily history (1997+) from Hugging Face...")
    try:
        dc = duckdb.connect()
        dc.execute("INSTALL httpfs; LOAD httpfs;")
        daily_rows = dc.execute(
            f"""
            SELECT CAST(date AS VARCHAR), '15:30', ROUND(open,2), ROUND(high,2), ROUND(low,2), ROUND(close,2), COALESCE(volume, 0)
            FROM read_parquet('{HF_DAILY_URL}')
            WHERE open IS NOT NULL AND close IS NOT NULL
            ORDER BY date ASC
            """
        ).fetchall()
        dc.close()
        cur.executemany(
            "INSERT OR IGNORE INTO candles_1d (ts, date, time, open, high, low, close, volume) VALUES (?,?,?,?,?,?,?,?)",
            [(r[0], r[0], r[1], float(r[2]), float(r[3]), float(r[4]), float(r[5]), int(r[6])) for r in daily_rows],
        )
        conn.commit()
        print(f"      Merged {len(daily_rows):,} daily rows.")
    except Exception as exc:
        print(f"      [WARN] Daily HF fetch skipped: {exc}")

    # 2. 1m 2018-2022 from GitHub CSV
    print("[2/5] Fetching SENSEX 1m history (2018-2022) from GitHub...")
    tmp_csv = Path(tempfile.gettempdir()) / "sensex_2018_2024.csv"
    try:
        curl_bin = shutil.which("curl") or shutil.which("curl.exe")
        if curl_bin:
            subprocess.run([curl_bin, "-sSL", "--max-time", "90", "-o", str(tmp_csv), GH_1M_2018_URL], check=True)
        else:
            req = urllib.request.Request(GH_1M_2018_URL, headers={"User-Agent": "Mozilla/5.0"})
            tmp_csv.write_bytes(urllib.request.urlopen(req, timeout=90).read())
        rows_18 = []
        with tmp_csv.open("r", encoding="utf-8", errors="ignore") as f:
            for r in csv.DictReader(f):
                d_raw = (r.get("Date") or "").strip()
                t_raw = (r.get("Time") or "").strip()
                if not d_raw or not t_raw:
                    continue
                if "-" in d_raw and len(d_raw.split("-")[0]) == 2:
                    dd, mm, yyyy = d_raw.split("-")
                    d_str = f"{yyyy}-{mm}-{dd}"
                elif "/" in d_raw and len(d_raw.split("/")[0]) == 2:
                    dd, mm, yyyy = d_raw.split("/")
                    d_str = f"{yyyy}-{mm}-{dd}"
                else:
                    d_str = d_raw
                if d_str >= "2022-09-01":
                    continue
                t_str = t_raw[:5]
                if not ("09:15" <= t_str <= "15:29"):
                    continue
                try:
                    o, h, l, c = float(r["Open"]), float(r["High"]), float(r["Low"]), float(r["Close"])
                except (ValueError, TypeError):
                    continue
                rows_18.append((f"{d_str} {t_str}", d_str, t_str, round(o, 2), round(max(o, h, l, c), 2), round(min(o, h, l, c), 2), round(c, 2), 0))
        rows_18.sort(key=lambda x: x[0])
        upsert_intraday(cur, rows_18, ignore=True)
        conn.commit()
        print(f"      Merged {len(rows_18):,} 1m rows (2018-2022).")
    except Exception as exc:
        print(f"      [WARN] GitHub 2018-2022 CSV fetch skipped: {exc}")
    finally:
        tmp_csv.unlink(missing_ok=True)

    # 3. 1m 2022-2026 from Hugging Face
    print("[3/5] Fetching SENSEX 1m history (2022-2026) from Hugging Face...")
    try:
        dc = duckdb.connect()
        dc.execute("INSTALL httpfs; LOAD httpfs;")
        hf_rows = dc.execute(
            f"""
            SELECT timestamp, open, high, low, close, COALESCE(volume, 0)
            FROM read_parquet('{HF_1M_2022_URL}')
            WHERE open IS NOT NULL AND close IS NOT NULL
            ORDER BY timestamp ASC
            """
        ).fetchall()
        dc.close()
        rows_22 = []
        for dt, o, h, l, c, v in hf_rows:
            dt_i = dt.astimezone(IST)
            t_str = dt_i.strftime("%H:%M")
            if not ("09:15" <= t_str <= "15:29"):
                continue
            d_str = dt_i.strftime("%Y-%m-%d")
            o_f, h_f, l_f, c_f = float(o), float(h), float(l), float(c)
            rows_22.append((f"{d_str} {t_str}", d_str, t_str, round(o_f, 2), round(max(o_f, h_f, l_f, c_f), 2), round(min(o_f, h_f, l_f, c_f), 2), round(c_f, 2), int(v)))
        upsert_intraday(cur, rows_22, ignore=False)
        conn.commit()
        print(f"      Merged {len(rows_22):,} 1m rows (2022-2026).")
    except Exception as exc:
        print(f"      [WARN] HF 2022-2026 fetch skipped: {exc}")

    # 4. Rolling 1y clean 5m bars from Groww
    print("[4/5] Fetching rolling 1-year clean 5m bars from Groww...")
    try:
        end_dt = datetime.now(IST)
        cur_dt = end_dt - timedelta(days=375)
        all_5m: dict[str, tuple] = {}
        while cur_dt < end_dt:
            nxt = min(end_dt, cur_dt + timedelta(days=20))
            url = (
                "https://groww.in/v1/api/charting_service/v2/chart/exchange/BSE/segment/CASH/SENSEX"
                f"?endTimeInMillis={int(nxt.timestamp() * 1000)}&intervalInMinutes=5&startTimeInMillis={int(cur_dt.timestamp() * 1000)}"
            )
            cs = json.loads(urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"}), timeout=12).read()).get("candles") or []
            for row in cs:
                if not row or len(row) < 5 or None in row[:5]:
                    continue
                dt = datetime.fromtimestamp(float(row[0]), tz=IST)
                t_str = dt.strftime("%H:%M")
                if not ("09:15" <= t_str <= "15:29"):
                    continue
                d_str = dt.strftime("%Y-%m-%d")
                ts = f"{d_str} {t_str}"
                o, h, l, c = float(row[1]), float(row[2]), float(row[3]), float(row[4])
                all_5m[ts] = (ts, d_str, t_str, round(o, 2), round(max(o, h, l, c), 2), round(min(o, h, l, c), 2), round(c, 2), 0)
            cur_dt = nxt
        rows_5m = [all_5m[k] for k in sorted(all_5m.keys())]
        if rows_5m:
            cur.executemany(
                "INSERT OR REPLACE INTO candles_5m (ts, date, time, open, high, low, close, volume) VALUES (?,?,?,?,?,?,?,?)",
                rows_5m,
            )
            for tf, step in (("15m", 15), ("30m", 30), ("1h", 60)):
                cur.executemany(
                    f"INSERT OR REPLACE INTO candles_{tf} (ts, date, time, open, high, low, close, volume) VALUES (?,?,?,?,?,?,?,?)",
                    aggregate_intraday(rows_5m, step),
                )
        conn.commit()
        print(f"      Merged {len(rows_5m):,} 5m rows from Groww.")
    except Exception as exc:
        print(f"      [WARN] Groww 5m fetch skipped: {exc}")

    rebuild_week_month(cur)
    conn.commit()
    min_d, max_d, cnt = cur.execute("SELECT MIN(date), MAX(date), COUNT(*) FROM candles_1d").fetchone()
    conn.close()

    # 5. Register SENSEX first & top up via yfinance
    print("[5/5] Registering SENSEX and syncing latest candles via yfinance...")
    reg = register_sensex_first(min_d or "1997-07-01", max_d or "2026-01-01", cnt or 0)
    sync_symbol("SENSEX", reg["SENSEX"])
    REGISTRY_PATH.write_text(json.dumps(reg, indent=2), encoding="utf-8")
    print("Done! data/sensex.db is ready.")


if __name__ == "__main__":
    main()
