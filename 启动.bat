@echo off
title Deepfall Local Launcher
set "ROOT=%~dp0"
set "LV=%ROOT%..\local-voice"
set "PYPY=%LV%\Qwen3ASR\WPy64-312101\python\pythonw.exe"

:menu
cls
echo ============================================
echo        Deepfall Local Launcher
echo ============================================
echo.
echo   [1] Start ALL  (voice service + proxy)
echo   [2] Start protocol proxy      (port 8787)
echo   [3] Stop ALL  (free memory)
echo   [0] Exit this window
echo.
echo   Voice service: TTS + ASR on one port 7871
echo   (the app also starts it by itself)
echo.
set "choice="
set /p choice=  Pick a number: 

if "%choice%"=="1" goto all
if "%choice%"=="2" goto proxy
if "%choice%"=="3" goto stop
if "%choice%"=="0" exit
goto menu

:all
call :voice_start
call :proxy_start
echo.
echo All started. Then:
echo   Voice  http://127.0.0.1:7871/health
echo   Proxy  http://127.0.0.1:8787/
pause
goto menu

:proxy
call :proxy_start
pause
goto menu

:stop
echo Stopping...
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8787.*LISTENING"') do taskkill /F /PID %%p >nul 2>&1
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":7871.*LISTENING"') do taskkill /F /PID %%p >nul 2>&1
echo All stopped, memory freed.
pause
goto menu

:voice_start
if exist "%PYPY%" (
  start "deepfall-voice" /min "%PYPY%" "%ROOT%voice-service\server.py" --port 7871
  echo   voice service starting, models load in ~40s...
) else (
  echo   [ERROR] missing %PYPY%
)
exit /b 0

:proxy_start
start "deepfall-proxy" /min cmd /c "node "%ROOT%proxy\messages-proxy.mjs""
echo   proxy started (port 8787).
exit /b 0