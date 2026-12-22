#!/bin/sh
set -e

cd /app
mkdir -p data screener/data/cache_intraday

# Lightweight first boot (<40 MB RAM, ~15s) so 512 MB cloud hosts (e.g. Render Free) never OOM
if [ ! -f data/registry.json ]; then
  echo "[Boot] Running fetch_lite.py (SENSEX, NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY, CRUDEOIL)..."
  python -u fetch_lite.py || true
fi

# Optional: configure Telegram from environment secrets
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

echo "[Boot] Starting HistoricalMinuteChart + embedded S/R Screener on 0.0.0.0:${PORT:-7860}..."
exec python -u server.py --host 0.0.0.0 --port "${PORT:-7860}"
