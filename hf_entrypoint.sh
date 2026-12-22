#!/bin/sh
set -e

cd /app
mkdir -p data screener/data/cache_intraday

# First boot: download default NSE indices + BSE SENSEX + latest Yahoo Finance candles
if [ ! -f data/registry.json ]; then
  echo "[HF Boot] Downloading default NSE indices (fetch_hf.py)..."
  python fetch_hf.py || true

  echo "[HF Boot] Downloading BSE SENSEX history (fetch_sensex.py)..."
  python fetch_sensex.py || true

  echo "[HF Boot] Syncing latest candles to today (fetch_yf.py)..."
  python fetch_yf.py || true
fi

# Optional: configure Telegram from Hugging Face Space Secrets
if [ ! -f data/settings.json ] && [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${TELEGRAM_CHAT_ID:-}" ]; then
  python -c '
import json, os, pathlib
pathlib.Path("data/settings.json").write_text(json.dumps({
    "telegramEnabled": True,
    "telegramBotToken": os.environ["TELEGRAM_BOT_TOKEN"],
    "telegramChatId": os.environ["TELEGRAM_CHAT_ID"],
}, indent=2))
'
fi

echo "[HF Boot] Starting HistoricalMinuteChart + embedded S/R Screener on 0.0.0.0:${PORT:-7860}..."
exec python server.py --host 0.0.0.0 --port "${PORT:-7860}"
