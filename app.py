"""Hugging Face Spaces (Gradio SDK free tier) entrypoint for HistoricalMinuteChart.

Runs the exact same server.py + embedded Nifty50 S/R Screener on 0.0.0.0:7860
after bootstrapping initial data on first boot.
Local usage is unchanged (continue using start.bat or `python server.py`).
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

# Satisfy Hugging Face ZeroGPU startup check (no GPU actually needed)
try:
    import spaces

    @spaces.GPU
    def _gpu_noop():
        return None
except Exception:
    pass

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"


def bootstrap_data() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    (BASE_DIR / "screener" / "data" / "cache_intraday").mkdir(parents=True, exist_ok=True)

    if not (DATA_DIR / "registry.json").exists():
        for script in ("fetch_hf.py", "fetch_sensex.py", "fetch_yf.py"):
            print(f"[HF Boot] Running {script}...", flush=True)
            try:
                subprocess.run([sys.executable, "-u", str(BASE_DIR / script)], cwd=str(BASE_DIR), check=False)
            except Exception as exc:
                print(f"[HF Boot] WARN {script}: {exc}", flush=True)

    settings_path = DATA_DIR / "settings.json"
    tok = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    chat = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not settings_path.exists() and tok and chat:
        settings_path.write_text(
            json.dumps(
                {"telegramEnabled": True, "telegramBotToken": tok, "telegramChatId": chat},
                indent=2,
            ),
            encoding="utf-8",
        )


def main() -> None:
    bootstrap_data()
    port = os.environ.get("PORT", "7860")
    print(f"[HF Boot] Launching server.py on 0.0.0.0:{port}...", flush=True)
    proc = subprocess.run(
        [sys.executable, "-u", str(BASE_DIR / "server.py"), "--host", "0.0.0.0", "--port", port],
        cwd=str(BASE_DIR),
    )
    sys.exit(proc.returncode)


if __name__ == "__main__":
    main()
