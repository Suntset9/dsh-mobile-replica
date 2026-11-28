@echo off
setlocal
cd /d "%~dp0.."
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)" >nul 2>nul
if not errorlevel 1 (
  node scripts\desktop-install.js
  goto finish
)

for %%P in ("DeepSeek Harness" "DeepSeekRuntime" "@deepseek-aidsh-desktop") do (
  for %%D in ("%LOCALAPPDATA%\Programs\%%~P" "%ProgramFiles%\%%~P" "%ProgramFiles(x86)%\%%~P") do (
    if exist "%%~D\resources\runtime\bin\node.cmd" (
      for %%N in ("DeepSeek Harness.exe" "DeepSeekRuntime.exe") do (
        if exist "%%~D\%%~N" (
          set "desktop=%%~D\%%~N"
          goto desktopNode
        )
      )
    )
  )
)

rem An installation in a custom directory can use the desktop executable directly.
echo Select the installed DeepSeek Harness executable in the file picker.
powershell.exe -NoProfile -STA -Command "Add-Type -AssemblyName System.Windows.Forms; $picker = New-Object System.Windows.Forms.OpenFileDialog; $picker.Title = 'Select DeepSeek Harness'; $picker.Filter = 'DeepSeek Harness executable (*.exe)|*.exe'; if ($picker.ShowDialog() -ne 'OK') { exit 1 }; $dir = Split-Path -LiteralPath $picker.FileName; if (-not (Test-Path -LiteralPath (Join-Path $dir 'resources\runtime\bin\node.cmd'))) { Write-Host 'Please select the executable inside the DeepSeek Harness installation directory.'; exit 1 }; $env:ELECTRON_RUN_AS_NODE = '1'; & $picker.FileName 'scripts/desktop-install.js' | Out-Host; exit $LASTEXITCODE"
goto finish

:desktopNode
set "ELECTRON_RUN_AS_NODE=1"
"%desktop%" scripts\desktop-install.js

:finish
set "installResult=%errorlevel%"
if not defined CI pause
exit /b %installResult%
