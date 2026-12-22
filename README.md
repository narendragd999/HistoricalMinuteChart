---
title: HistoricalMinuteChart
emoji: 📈
colorFrom: blue
colorTo: indigo
sdk: gradio
sdk_version: "5.23.0"
app_file: app.py
app_port: 7860
pinned: false
---

# HistoricalMinuteChart (`HistoricalNSEData`)

A private, TradingView-inspired multi-timeframe chart & market analysis terminal for Indian indices, ETFs, and stocks.

> **Proprietary License:** See [LICENSE](LICENSE). All database files (`*.db`), `.env`, `data/registry.json`, `data/drawings_*.json`, and `data/settings.json` are excluded via `.gitignore`.

## Data Sources
- **Historical NSE data (`2022-01-03` → latest HF refresh, IST):** Streamed on demand from [`xxparthparekhxx/indian-stock-market-minute-data`](https://huggingface.co/datasets/xxparthparekhxx/indian-stock-market-minute-data) via DuckDB — **no API key required**, no 13.7 GB full download needed.
- **Recent / Live Updates (`yfinance`):** `fetch_yf.py` incrementally merges recent `1d`, `5m` (plus `15m`/`30m`/`1h`), and `1m` candles into local SQLite DBs — including **BSE `SENSEX` (`^BSESN`)** with automatic closing-auction (`15:10–15:29`) spike cleaning.
- **Daily Auto-Sync:** `server.py` runs a thread-safe background job once every weekday (**Mon–Fri after `15:45 IST`**) whenever running.
- **Optional NSE Option Chain (`Options`):** Strictly manual-refresh viewer with 5-minute caching, 5-second global cooldown, and graceful error handling (no bypass attempts). *Note: NSE's public option-chain endpoint may return 403/404 or throttle; for guaranteed live OI/Greeks, use an official broker API.*

## Quick Start (Fresh Clone)
```powershell
git clone https://github.com/narendragd999/HistoricalMinuteChart.git
cd HistoricalMinuteChart

pip install duckdb yfinance

# Optional: enable PIN lock by creating .env
echo APP_PIN=your_pin_here > .env

# Download default 4 NSE indices (NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY)
python fetch_hf.py

# Download BSE SENSEX (1997+ daily, 2018+ 1m/5m intraday, placed #1 in grid)
python fetch_sensex.py

# Top up recent candles to today via Yahoo Finance
python fetch_yf.py

# Start the server
python server.py
```
Open:
- **Single Chart:** http://127.0.0.1:8060
- **Multi-Chart Grid (2×2):** http://127.0.0.1:8060/grid.html

## Add Any NSE Stock / ETF / Index
- Press **`Ctrl+K`** (or `/`) in the UI, search all **3,182 NSE symbols** (`↑`/`↓` + `Enter`), and click to fetch on demand with an animated progress bar.
- Or run from terminal:
  ```powershell
  python fetch_hf.py --symbols RELIANCE HDFCBANK ICICIBANK INFY NTPC
  python fetch_yf.py --symbols RELIANCE HDFCBANK ICICIBANK INFY NTPC
  ```

## Features
- **TradingView-Style UI:** Soft **Light / Dark Theme**, collapsible **`☰ Menu ▾`** header, **`Indicators (12) ▾`** dropdown, scrollable toolbars, **`Go to`** date jumper, **`End Date`** window filter, **`09:25`** reference line, **`Psych Levels: OFF/ON`**, and **Fullscreen (`⛶`)**
- **Chart Styles:** Candles, Hollow Candles, **Heikin-Ashi**, **OHLC Bars**, Line, Area
- **Indicators & Overlays:** `EMA 9`, `EMA 21`, `SMA 50`, `VWAP*`, **Bollinger Bands (20)**, **Supertrend (10, 3)**, **CPR / Pivots**, **ORB (15m)**, **S/R Levels**, **RSI (14)**, **MACD (12, 26, 9)**, real **Volume** histogram (stocks/ETFs)
- **Drawing Tools (Single Chart & Multi-Chart Grid):** Crosshair (`C/1`), Range Measure w/ Dates below box (`M/2`), Trendline (`T/3`), H-Line (`H/4`), Rect (`R/5`), Fib (`F/6`), V-Line (`V/7`), Extended Ray (`E/8`), Long/Short R:R 1:2 (`L/9`), Text Note (`N/0`), Undo (`Z/Ctrl+Z`), Delete (`X/Del`), Save (`Ctrl+S`)
- **Bottom Action Bar:** **Bar Replay**, **Layouts**, **Quick Backtester**, **Gap Scanner**, **Multi-Symbol Price Alerts** (with **Telegram** forwarding via `⚙ Settings`), **Multi-Symbol Paper Trading & Trade Journal**, **NSE Option Chain**, **Collapsible Watchlist** (with search & ★ favorites), **PNG Screenshot**, and **`? Help`** shortcuts popup
- **Multi-Chart Grid (`G`):** 2-per-row synchronized grid with per-card symbol picker, synced crosshair, `09:25` reference line, `Psych Levels`, drawing tools, and keyboard shortcuts
- **Security:** Optional `APP_PIN` lock screen (`HttpOnly; SameSite=Lax` session cookie) & local-only gitignored `data/settings.json` for Telegram credentials
