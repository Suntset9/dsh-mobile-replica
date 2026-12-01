@echo off
setlocal
cd /d "%~dp0.."
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)" >nul 2>nul
if errorlevel 1 goto bundled
node scripts\install-codex.js %*
goto finish
:bundled
set "DSH_CODEX_WINDOWS_ACTION=FindNode"
set "CODEX_MOBILE_NODE="
chcp 65001 >nul
for /f "delims=" %%N in ('powershell.exe -NoProfile -NonInteractive -Command "& ([scriptblock]::Create([IO.File]::ReadAllText('scripts\codex-windows.ps1')))"') do set "CODEX_MOBILE_NODE=%%N"
if not defined CODEX_MOBILE_NODE goto no_node
"%CODEX_MOBILE_NODE%" scripts\install-codex.js %*
goto finish
:no_node
echo Please install Node.js 24 or newer, then reopen this installer.
if not defined CI pause
exit /b 1
:finish
set "result=%errorlevel%"
if not defined CI pause
exit /b %result%
