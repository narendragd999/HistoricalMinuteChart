@echo off
title HistoricalMinuteChart + Cloudflare Tunnel
cd /d "%~dp0"

where python >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Python is not installed or not in PATH.
    pause
    exit /b 1
)

python -u start_tunnel.py

echo.
echo Stopped.
pause
