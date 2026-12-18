@echo off
setlocal
echo ===================================================
echo   Tally DayBook Mailer 1.0.1 - Installer Build
echo   (2026-12-18 correction)
echo ===================================================
echo.

cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
    echo [ERROR] Node.js was not found. Install Node.js 22 LTS from https://nodejs.org and run this again.
    pause
    exit /b 1
)

echo [1/4] Installing dependencies...
call npm ci
if %errorlevel% neq 0 ( echo [ERROR] npm ci failed. & pause & exit /b 1 )

echo.
echo [2/4] Running tests...
call npm test
if %errorlevel% neq 0 ( echo [ERROR] Tests failed. Installer NOT built. & pause & exit /b 1 )

echo.
echo [3/4] Building application...
call npm run build
if %errorlevel% neq 0 ( echo [ERROR] Build failed. & pause & exit /b 1 )

echo.
echo [4/4] Building Windows installer...
call npx electron-builder --win nsis --x64 --publish never
if %errorlevel% neq 0 ( echo [ERROR] Installer build failed. & pause & exit /b 1 )

echo.
echo ===================================================
echo   DONE. Installer is in the "release" folder:
echo   release\Tally DayBook Mailer Setup 1.0.1.exe
echo ===================================================
pause
