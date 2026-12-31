@echo off
rem Double-click launcher for the Tiny Bunny desktop dev environment (pnpm run dev).
setlocal
cd /d "%~dp0"
title Tiny Bunny Dev
rem Core sets ELECTRON_RUN_AS_NODE per process; never inherit it for the GUI Shell.
set "ELECTRON_RUN_AS_NODE="
where pnpm >nul 2>nul
if errorlevel 1 (
  echo [dev] pnpm not found on PATH. Install pnpm 11.7.0 ^(corepack enable^) first.
  pause
  exit /b 1
)
if not exist "node_modules\" (
  echo [dev] node_modules missing. Run: pnpm run sync:upstream ^&^& pnpm install --frozen-lockfile
  pause
  exit /b 1
)
call pnpm run dev %*
set "EXITCODE=%ERRORLEVEL%"
if not "%EXITCODE%"=="0" (
  echo.
  echo [dev] pnpm run dev exited with code %EXITCODE%.
  pause
)
endlocal & exit /b %EXITCODE%
