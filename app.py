"""Hugging Face Spaces (Gradio / ZeroGPU free tier) entrypoint for HistoricalMinuteChart.

Runs the exact same server.py + embedded Nifty50 S/R Screener on 0.0.0.0:7860
after a fast bootstrap of the 4 core indices (SENSEX, NIFTY, BANKNIFTY, MIDCPNIFTY).
Set Space Secret HF_FULL_SYNC=1 to also backfill full multi-year HF history in background.
Local usage is unchanged (continue using start.bat or `python server.py`).
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
from pathlib import Path

# Required by Hugging Face ZeroGPU startup check (no GPU is actually used at runtime)
try:
    import spaces  # type: ignore

    @spaces.GPU
    def _gpu_noop():
        return None

    print("[HF Boot] spaces.GPU registered OK", flush=True)
except Exception as _spaces_exc:
    print(f"[HF Boot] WARN spaces module not active: {_spaces_exc}", flush=True)

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"


def _background_full_sync() -> None:
    """Optionally backfill full multi-year HF history without blocking port 7860 startup."""
    for script in ("fetch_hf.py", "fetch_sensex.py", "fetch_yf.py"):
        print(f"[HF BgSync] Running {script}...", flush=True)
        try:
            subprocess.run([sys.executable, "-u", str(BASE_DIR / script)], cwd=str(BASE_DIR), check=False)
        except Exception as exc:
            print(f"[HF BgSync] WARN {script}: {exc}", flush=True)
    print("[HF BgSync] Full history sync complete.", flush=True)


def bootstrap_data() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    (BASE_DIR / "screener" / "data" / "cache_intraday").mkdir(parents=True, exist_ok=True)

    if not (DATA_DIR / "registry.json").exists():
        # Fast ~10s bootstrap so port 7860 opens before HF Spaces startup timeout
        print("[HF Boot] Running fetch_lite.py (SENSEX, NIFTY, BANKNIFTY, MIDCPNIFTY)...", flush=True)
        try:
            subprocess.run([sys.executable, "-u", str(BASE_DIR / "fetch_lite.py")], cwd=str(BASE_DIR), check=False)
        except Exception as exc:
            print(f"[HF Boot] WARN fetch_lite.py: {exc}", flush=True)

    if os.environ.get("HF_FULL_SYNC", "").strip() == "1":
        threading.Thread(target=_background_full_sync, daemon=True).start()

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
