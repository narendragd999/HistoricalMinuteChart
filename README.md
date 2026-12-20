# HistoricalMinuteChart (`HistoricalNSEData`)

Standalone TradingView-style dark-theme multi-timeframe chart & analysis app for Indian NSE indices, ETFs, and stocks powered by **`xxparthparekhxx/indian-stock-market-minute-data`** on Hugging Face (`2022-01-03` → `2026-11-13`, IST timezone).

> **Note:** Database files (`*.db`) are excluded via `.gitignore`. All data is downloaded on demand directly from Hugging Face via DuckDB — no API key required.

## Quick Start (Fresh Clone)
```powershell
git clone https://github.com/narendragd999/HistoricalMinuteChart.git
cd HistoricalMinuteChart

pip install duckdb

# Download default 4 NSE indices (NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY)
python fetch_hf.py

# Start the local web server
python server.py
```
Then open:
- **Single Chart:** http://127.0.0.1:8060
- **Multi-Chart Grid (2×2):** http://127.0.0.1:8060/grid.html

## Add Any NSE Stock / ETF / Index
Either click the centered **`Search NSE Stocks & Indices (3,182)…`** bar (`Ctrl+K` / `/`) in the UI, or run:
```powershell
python fetch_hf.py --symbols RELIANCE HDFCBANK ICICIBANK INFY TCS
```

## Features
- Default **`5m`** timeframe & **`Max`** duration with compact `Timeframe` & `Duration` dropdowns
- **Chart Styles:** Candles, Hollow Candles, **Heikin-Ashi**, **OHLC Bars**, Line, Area
- **Indicators & Overlays:** `EMA 9`, `EMA 21`, `SMA 50`, `VWAP*`, **Bollinger Bands (`BB 20`)**, `S/R Levels`, `RSI 14`, real **Volume** histogram (stocks/ETFs), **`Psych Levels: OFF/ON`**, **`09:25` reference line**, visible `H`/`L` markers, `Prev Close` line
- **Search 3,182 NSE Symbols:** Centered action bar (`Ctrl+K`), `↑`/`↓` arrow navigation + `Enter`, animated download progress bar with elapsed timer, dark custom scrollbars
- **Multi-Chart Grid (`Multi-Chart`):** 2-per-row synchronized grid for Indices & Stocks with shared date picker, synced crosshair, and `09:25` reference line
- **Compare Mode** (rebased to `0%` at the left edge), drawing tools (`Save`/`Del` per symbol), and **`Stats`** analytics drawer
