#!/bin/sh
set -e

cd /app
mkdir -p data screener/data/cache_intraday

# Fast first boot (~10s) so port 7860 opens immediately; then backfill multi-year 5m history
# for the 4 core indices in the background (~56 MB total disk, <=150 MB DuckDB RAM limit).
if [ ! -f data/registry.json ]; then
  echo "[Boot] Running fetch_lite.py (SENSEX, NIFTY, BANKNIFTY, MIDCPNIFTY)..."
  python -u fetch_lite.py || true
  (sleep 5 && python -u fetch_5m_cloud.py || true) &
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
