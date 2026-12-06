@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set NODE_OPTIONS=
set NODE_PATH=
set BUN_OPTIONS=
set BUN_BE_BUN=
if not exist "%~dp0payload\checker-runtime\runtime\node.exe" (
  >&2 echo Codant 启动失败：分发包不完整，缺少 payload\checker-runtime\runtime\node.exe。请重新完整解压已核验的包。
  exit /b 1
)
"%~dp0payload\checker-runtime\runtime\node.exe" "%~dp0start-codant.cjs" "%~1"
set "CODANT_START_EXIT=%errorlevel%"
if not "%CODANT_START_EXIT%"=="0" (
  "%~dp0payload\checker-runtime\runtime\node.exe" -e "process.exitCode=process.stdin.isTTY&&process.stdout.isTTY?0:1"
  if not errorlevel 1 pause
)
exit /b %CODANT_START_EXIT%
