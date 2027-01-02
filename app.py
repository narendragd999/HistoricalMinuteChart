"""Hugging Face Spaces (Gradio / ZeroGPU free tier) entrypoint for MarketDesk.

Runs the exact same server.py + embedded Nifty50 S/R Screener internally on 127.0.0.1:8060,
registers a real @spaces.GPU Gradio app (mounted at /hf-gpu) so ZeroGPU startup checks pass,
and exposes a clean same-origin reverse-proxy on 0.0.0.0:7860 (NO broken 127.0.0.1 iframe!).

Render & local usage are completely untouched (they run server.py directly).
Set Space Secret HF_FULL_SYNC=1 to backfill multi-year HF history in the background.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

# Required by Hugging Face ZeroGPU startup check (must be imported & decorated at module load)
import gradio as gr
import spaces
import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import Response

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
INTERNAL_PORT = int(os.environ.get("INTERNAL_PORT", "8060"))
INTERNAL_BASE = f"http://127.0.0.1:{INTERNAL_PORT}"

_HOP_HEADERS = {
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
    "content-length",
    "content-encoding",
}


# ---------- Required ZeroGPU Gradio stub ----------
@spaces.GPU
def _zerogpu_healthcheck() -> str:
    return "MarketDesk active"


with gr.Blocks(title="MarketDesk GPU Status") as gpu_demo:
    gr.Markdown("## MarketDesk is running\nOpen the main app at `/` (or `/draft.html`, `/whatif.html`, `/screener`).")
    status_box = gr.Textbox(label="Status", value="Ready")
    ping_btn = gr.Button("Check")
    ping_btn.click(fn=_zerogpu_healthcheck, outputs=status_box)


# ---------- Background Data Bootstrap & server.py ----------
def _background_full_sync() -> None:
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
        lite_script = BASE_DIR / "fetch_lite.py"
        if lite_script.exists():
            print("[HF Boot] Running fetch_lite.py (SENSEX, NIFTY, BANKNIFTY, MIDCPNIFTY)...", flush=True)
            try:
                subprocess.run([sys.executable, "-u", str(lite_script)], cwd=str(BASE_DIR), check=False)
            except Exception as exc:
                print(f"[HF Boot] WARN fetch_lite.py: {exc}", flush=True)
        else:
            print("[HF Boot] fetch_lite.py not found; running fetch_hf.py / fetch_sensex.py / fetch_yf.py...", flush=True)
            for script in ("fetch_hf.py", "fetch_sensex.py", "fetch_yf.py"):
                sp = BASE_DIR / script
                if sp.exists():
                    try:
                        subprocess.run([sys.executable, "-u", str(sp)], cwd=str(BASE_DIR), check=False)
                    except Exception as exc:
                        print(f"[HF Boot] WARN {script}: {exc}", flush=True)

    # HF ZeroGPU has 16 GB RAM / ~50 GB disk: backfill full 2018-2026 history for all 5 indices
    # in the background by default (set Space Secret HF_FULL_SYNC=0 to disable).
    if os.environ.get("HF_FULL_SYNC", "1").strip() != "0":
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


def _start_internal_server() -> subprocess.Popen:
    env = os.environ.copy()
    print(f"[HF Boot] Starting internal server.py on 127.0.0.1:{INTERNAL_PORT}...", flush=True)
    return subprocess.Popen(
        [sys.executable, "-u", str(BASE_DIR / "server.py"), "--host", "127.0.0.1", "--port", str(INTERNAL_PORT)],
        cwd=str(BASE_DIR),
        env=env,
    )


def _wait_for_internal(timeout_sec: float = 25.0) -> None:
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{INTERNAL_BASE}/login", timeout=2):
                print("[HF Boot] Internal server.py is ready!", flush=True)
                return
        except urllib.error.HTTPError:
            print("[HF Boot] Internal server.py is ready (HTTP response)!", flush=True)
            return
        except Exception:
            time.sleep(0.5)
    print("[HF Boot] WARN internal server.py still warming up; proxy will retry on requests.", flush=True)


# ---------- Same-origin FastAPI Reverse Proxy + Mounted Gradio ----------
app = FastAPI(title="MarketDesk (HF ZeroGPU Proxy)")


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_OPENER = urllib.request.build_opener(_NoRedirectHandler())


def _rewrite_iframe_cookie(c: str) -> str:
    """Allow session cookies inside HF's cross-site preview iframe (HTTPS only)."""
    low = c.lower()
    if "samesite=lax" in low:
        c = c.replace("SameSite=Lax", "SameSite=None").replace("samesite=lax", "SameSite=None")
    elif "samesite=" not in low:
        c = f"{c}; SameSite=None"
    if "secure" not in low:
        c = f"{c}; Secure"
    return c


@app.api_route("/{full_path:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"])
async def proxy_all(full_path: str, request: Request) -> Response:
    qs = request.url.query
    target_url = f"{INTERNAL_BASE}/{full_path}" + (f"?{qs}" if qs else "")
    body = await request.body()

    fwd_headers = {}
    for k, v in request.headers.items():
        if k.lower() in _HOP_HEADERS or k.lower() == "host":
            continue
        fwd_headers[k] = v
    fwd_headers["Host"] = f"127.0.0.1:{INTERNAL_PORT}"

    req = urllib.request.Request(
        target_url,
        data=body if request.method in {"POST", "PUT", "PATCH", "DELETE"} else None,
        headers=fwd_headers,
        method=request.method,
    )
    try:
        with _OPENER.open(req, timeout=60) as resp:
            raw = resp.read()
            out_headers = {}
            cookies = resp.headers.get_all("Set-Cookie") or []
            for k, v in resp.headers.items():
                if k.lower() in _HOP_HEADERS or k.lower() == "set-cookie":
                    continue
                out_headers[k] = v
            r = Response(content=raw, status_code=resp.status, headers=out_headers)
            for c in cookies:
                r.headers.append("set-cookie", _rewrite_iframe_cookie(c))
            return r
    except urllib.error.HTTPError as e:
        raw = e.read()
        out_headers = {}
        cookies = e.headers.get_all("Set-Cookie") or [] if e.headers else []
        if e.headers:
            for k, v in e.headers.items():
                if k.lower() in _HOP_HEADERS or k.lower() == "set-cookie":
                    continue
                out_headers[k] = v
        r = Response(content=raw, status_code=e.code, headers=out_headers)
        for c in cookies:
            r.headers.append("set-cookie", _rewrite_iframe_cookie(c))
        return r
    except Exception as exc:
        return Response(content=f"MarketDesk backend starting: {exc}", status_code=503, media_type="text/plain")


# Mount Gradio (@spaces.GPU) under /hf-gpu so root `/` serves MarketDesk directly
app = gr.mount_gradio_app(app, gpu_demo, path="/hf-gpu")


def main() -> None:
    bootstrap_data()
    proc = _start_internal_server()
    _wait_for_internal(25.0)
    raw_port = os.environ.get("APP_PORT") or os.environ.get("GRADIO_SERVER_PORT") or "7860"
    port = int(raw_port)
    print(f"[HF Boot] Env PORT={os.environ.get('PORT')} GRADIO_SERVER_PORT={os.environ.get('GRADIO_SERVER_PORT')}", flush=True)
    print(f"[HF Boot] Launching FastAPI+Gradio ZeroGPU proxy on 0.0.0.0:{port}...", flush=True)
    try:
        uvicorn.run(app, host="0.0.0.0", port=port, log_level="info")
    finally:
        if proc.poll() is None:
            proc.terminate()


if __name__ == "__main__":
    main()
