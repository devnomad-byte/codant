@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set NODE_OPTIONS=
set NODE_PATH=
set BUN_OPTIONS=
set BUN_BE_BUN=
"%~dp0payload\codant.exe" %*
exit /b %errorlevel%
