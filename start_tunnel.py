"""One-click launcher: starts server.py + Cloudflare quick tunnel and auto-updates
charts.json in https://github.com/narendragd999/TUNNEL so you always have ONE
permanent bookmark URL:

    https://narendragd999.github.io/TUNNEL/charts.html

Keeps your existing Photo Upload App (index.html / config.json) untouched.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
TUNNEL_REPO_URL = "https://github.com/narendragd999/TUNNEL.git"
TUNNEL_CACHE_DIR = BASE_DIR / ".tunnel_cache"
PERMANENT_URL = "https://narendragd999.github.io/TUNNEL/charts.html"
FALLBACK_URL = "https://historicalminutechart.onrender.com/"

CHARTS_HTML = f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>HistoricalMinuteChart — redirecting…</title>
<style>
  body {{ font-family: system-ui, sans-serif; background:#080b10; color:#e2e8f0;
         display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; }}
  .box {{ text-align:center; max-width:440px; padding:24px; }}
  a.btn {{ display:inline-block; margin-top:14px; padding:10px 20px; background:#2563eb;
          color:#fff; text-decoration:none; border-radius:8px; font-weight:600; }}
  a.btn.alt {{ background:#1e293b; border:1px solid #334155; margin-left:8px; }}
  .meta {{ margin-top:18px; font-size:12px; color:#64748b; }}
  .spinner {{ width:28px; height:28px; border:3px solid #334155; border-top-color:#38bdf8;
             border-radius:50%; margin:0 auto 14px; animation:spin 0.8s linear infinite; }}
  @keyframes spin {{ to {{ transform:rotate(360deg); }} }}
</style>
</head>
<body>
  <div class="box">
    <div class="spinner"></div>
    <div id="status">Finding live HistoricalMinuteChart link…</div>
    <div id="linkArea"></div>
    <div class="meta" id="meta"></div>
  </div>
<script>
  const POLL_MS = 15000;
  let lastUrl = null;
  async function fetchConfig() {{
    const res = await fetch('charts.json?t=' + Date.now(), {{ cache: 'no-store' }});
    if (!res.ok) throw new Error('charts.json HTTP ' + res.status);
    return res.json();
  }}
  function applyConfig(cfg) {{
    const statusEl = document.getElementById('status');
    const linkArea = document.getElementById('linkArea');
    const metaEl = document.getElementById('meta');
    if (!cfg.url) {{
      statusEl.textContent = 'PC tunnel offline — use Render backup below.';
      linkArea.innerHTML = '<a class="btn alt" href="{FALLBACK_URL}">Open Render Backup</a>';
      return;
    }}
    if (cfg.url !== lastUrl) {{
      lastUrl = cfg.url;
      linkArea.innerHTML =
        '<a class="btn" href="' + cfg.url + '">Open Live Charts</a>' +
        '<a class="btn alt" href="{FALLBACK_URL}">Render Backup</a>';
      statusEl.textContent = 'Redirecting to your PC…';
      window.location.href = cfg.url;
    }}
    const updated = cfg.updated ? new Date(cfg.updated * 1000).toLocaleTimeString() : 'unknown';
    metaEl.textContent = 'Tunnel updated: ' + updated + ' • checked ' + new Date().toLocaleTimeString();
  }}
  async function tick() {{
    try {{ applyConfig(await fetchConfig()); }}
    catch {{ document.getElementById('status').textContent = 'Could not load charts.json — retrying…'; }}
  }}
  tick();
  setInterval(tick, POLL_MS);
</script>
</body>
</html>
"""


def find_cloudflared() -> str | None:
    p = shutil.which("cloudflared")
    if p:
        return p
    for cand in (
        r"C:\Program Files (x86)\cloudflared\cloudflared.exe",
        r"C:\Program Files\cloudflared\cloudflared.exe",
    ):
        if Path(cand).exists():
            return cand
    return None


def wait_for_local_server(timeout: float = 20.0) -> int | None:
    """Return the first localhost port responding with HistoricalMinuteChart's /health."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        for port in (8060, 8061, 8062, 8070):
            try:
                raw = urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=1.5).read()
                if json.loads(raw).get("ok") is True:
                    return port
            except Exception:
                continue
        time.sleep(0.5)
    return None


def publish_tunnel_url(tunnel_url: str) -> None:
    try:
        if not (TUNNEL_CACHE_DIR / ".git").exists():
            subprocess.run(["git", "clone", TUNNEL_REPO_URL, str(TUNNEL_CACHE_DIR)], check=True)
        else:
            subprocess.run(["git", "-C", str(TUNNEL_CACHE_DIR), "pull", "--rebase", "origin", "main"], check=False)

        html_path = TUNNEL_CACHE_DIR / "charts.html"
        if not html_path.exists():
            html_path.write_text(CHARTS_HTML, encoding="utf-8")

        cfg_path = TUNNEL_CACHE_DIR / "charts.json"
        cfg_path.write_text(
            json.dumps({"url": tunnel_url, "updated": time.time()}, indent=2) + "\n",
            encoding="utf-8",
        )

        subprocess.run(["git", "-C", str(TUNNEL_CACHE_DIR), "add", "charts.html", "charts.json"], check=True)
        subprocess.run(
            ["git", "-C", str(TUNNEL_CACHE_DIR), "commit", "-m", f"Update charts tunnel -> {tunnel_url}"],
            check=False,
        )
        subprocess.run(["git", "-C", str(TUNNEL_CACHE_DIR), "push", "origin", "main"], check=True)
        print(f"\n[OK] Published to GitHub Pages redirect!", flush=True)
        print(f"     Permanent URL: {PERMANENT_URL}", flush=True)
        print(f"     Direct Tunnel: {tunnel_url}\n", flush=True)
    except Exception as exc:
        print(f"[WARN] Could not push charts.json to TUNNEL repo: {exc}", flush=True)
        print(f"       Direct Tunnel URL still works: {tunnel_url}", flush=True)


def main() -> None:
    print("========================================", flush=True)
    print("  Starting HistoricalMinuteChart + Tunnel", flush=True)
    print("========================================", flush=True)

    server_proc = None
    port = wait_for_local_server(timeout=2.0)
    if port is None:
        server_proc = subprocess.Popen([sys.executable, "-u", str(BASE_DIR / "server.py")], cwd=str(BASE_DIR))
        port = wait_for_local_server(timeout=25.0)
    if port is None:
        print("[ERROR] server.py did not start in time.", flush=True)
        if server_proc:
            server_proc.terminate()
        sys.exit(1)

    print(f"[OK] Local server ready at http://127.0.0.1:{port}", flush=True)

    cf_bin = find_cloudflared()
    if not cf_bin:
        print("[WARN] cloudflared not found. Running local-only.", flush=True)
        if server_proc:
            server_proc.wait()
        return

    print(f"[Tunnel] Launching cloudflared -> http://127.0.0.1:{port} ...", flush=True)
    cf_proc = subprocess.Popen(
        [cf_bin, "tunnel", "--url", f"http://127.0.0.1:{port}"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )

    published = False
    url_re = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com", re.I)
    try:
        assert cf_proc.stdout is not None
        for line in cf_proc.stdout:
            if not published:
                m = url_re.search(line)
                if m:
                    published = True
                    publish_tunnel_url(m.group(0))
            elif "ERR" in line or "Registered tunnel connection" in line:
                print(line.rstrip(), flush=True)
    except KeyboardInterrupt:
        print("\nStopping tunnel & server...", flush=True)
    finally:
        if cf_proc.poll() is None:
            cf_proc.terminate()
        if server_proc and server_proc.poll() is None:
            server_proc.terminate()


if __name__ == "__main__":
    main()
