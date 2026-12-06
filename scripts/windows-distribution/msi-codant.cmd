@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set NODE_OPTIONS=
set NODE_PATH=
set BUN_OPTIONS=
set BUN_BE_BUN=
if not exist "%~dp0..\payload\checker-runtime\runtime\node.exe" (
  >&2 echo Codant could not start. The bundled Node.js runtime is missing.
  >&2 echo Repair or reinstall Codant using the verified MSI.
  exit /b 1
)
"%~dp0..\payload\checker-runtime\runtime\node.exe" "%~dp0..\msi-launcher.cjs" %*
exit /b %errorlevel%
