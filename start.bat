@echo off
title HistoricalMinuteChart Server
cd /d "%~dp0"

where python >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Python is not installed or not in PATH.
    pause
    exit /b 1
)

echo ========================================
echo   Starting HistoricalMinuteChart...
echo ========================================
python server.py

echo.
echo Server stopped.
pause
