@echo off
title Deepfall Local Launcher
set "ROOT=%~dp0"
set "LV=%ROOT%..\local-voice"

:menu
goto stop
cls
echo ============================================
echo        Deepfall Local Launcher
echo ============================================
echo.
echo   [1] Start ALL  (voice + proxy)
echo   [2] Start voice recognition   (Qwen3ASR, port 7867)
echo   [3] Start protocol proxy      (port 8787)
echo   [4] Stop ALL  (free memory)
echo   [0] Exit this window
echo.
set "choice="
set /p choice=  Pick a number: 

if "%choice%"=="1" goto all
if "%choice%"=="2" goto asr
if "%choice%"=="3" goto proxy
if "%choice%"=="4" goto stop
if "%choice%"=="0" exit
goto menu

:all
call :asr_start
call :proxy_start
echo.
echo All started. Then:
echo   Voice to text http://127.0.0.1:7867/
echo   Proxy       http://127.0.0.1:8787/
pause
goto menu

:asr
call :asr_start
pause
goto menu

:proxy
call :proxy_start
pause
goto menu

:stop
echo Stopping...
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8787.*LISTENING"') do taskkill /F /PID %%p >nul 2>&1
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":7867.*LISTENING"') do taskkill /F /PID %%p >nul 2>&1
call "%ROOT%..\voice-deepfall\tts-service\stop-tts.bat"
echo All stopped, memory freed.
pause
goto menu

:asr_start
if exist "%LV%\Qwen3ASR\run-asr.bat" (
  start "qwen3-asr" "%LV%\Qwen3ASR\run-asr.bat"
  echo   Qwen3ASR starting, model loads in ~30s...
) else (
  echo   [ERROR] missing %LV%\Qwen3ASR\run-asr.bat
)
exit /b 0

:proxy_start
start "deepfall-proxy" /min cmd /c "node "%ROOT%proxy\messages-proxy.mjs""
echo   proxy started (port 8787).
exit /b 0
