@echo off
setlocal
cd /d "%~dp0.."
where node >nul 2>nul
if not errorlevel 1 (
  node scripts\desktop-install.js
  goto finish
)
for %%D in ("%LOCALAPPDATA%\Programs\DeepSeek Harness" "%ProgramFiles%\DeepSeek Harness" "%LOCALAPPDATA%\Programs\DeepSeekRuntime") do (
  for %%N in ("%%~D\resources\runtime\bin\node.exe" "%%~D\resources\runtime\bin\node.cmd" "%%~D\resources\runtime\primary-runtime\dependencies\node\node.exe" "%%~D\resources\runtime\node.exe" "%%~D\resources\runtime\node\node.exe" "%%~D\resources\node.exe") do (
    if exist "%%~N" (
      call "%%~N" scripts\desktop-install.js
      goto finish
    )
  )
)
echo Install Node.js 24 or newer, then run this installer again.
if not defined CI pause
exit /b 1
:finish
set "installResult=%errorlevel%"
if not defined CI pause
exit /b %installResult%
