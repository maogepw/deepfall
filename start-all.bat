@echo off
title Deepfall Local - start all
set "ROOT=%~dp0"

rem 1. Messages proxy (DeepSeek Messages -> OpenAI), port 8787
set "PROXY_PORT=8787"
if not defined OPENAI_BASE_URL set "OPENAI_BASE_URL=http://127.0.0.1:8085/v1"
if not defined OPENAI_API_KEY set "OPENAI_API_KEY=sk-CHANGE-ME"
set "PROXY_MODEL=qwen4-35b-a3b-unbound"
start "deepfall-proxy" /min cmd /c "node "%ROOT%proxy\messages-proxy.mjs""

rem 2. Voice service (TTS+ASR on 7871) is owned by the plugin: it starts with
rem    the app and restarts on crash, so this bat only sets the env for the host.

rem 3. Environment for the DSH host
set "DEEPFALL_LOCAL_BASE_URL=http://127.0.0.1:8787"
set "DEEPFALL_PROXY_URL=http://127.0.0.1:8787"
set "DEEPFALL_LOCAL_MODEL=qwen4-35b-a3b-unbound"
set "DEEPFALL_ASR_URL=http://127.0.0.1:7871"
set "DEEPFALL_TTS_BASE_URL=http://127.0.0.1:7871"
if not defined DEEPSEEK_API_KEY set "DEEPSEEK_API_KEY=local-dummy"

echo.
echo Deepfall Local started:
echo   proxy    http://127.0.0.1:8787  (Messages -> OpenAI)
echo   model    %OPENAI_BASE_URL%  (qwen4-35b-a3b-unbound)
echo   voice    http://127.0.0.1:7871  (merged TTS+ASR, owned by the plugin)
echo.
echo Next: start the DSH host with these env vars to load the plugin.
echo See setup.md for details.
pause
