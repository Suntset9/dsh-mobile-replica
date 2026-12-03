$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

function Get-CodexApp {
    $packages = Get-AppxPackage | Where-Object { $_.Name -in @('OpenAI.Codex','OpenAI.ChatGPT-Desktop','OpenAI.ChatGPT') }
    foreach ($pkg in ($packages | Sort-Object { if ($_.Name -eq 'OpenAI.Codex') { 0 } else { 1 } })) {
        $manifest = Get-AppxPackageManifest -Package $pkg.PackageFullName
        foreach ($app in $manifest.Package.Applications.Application) {
            if ($app.Executable -notmatch '(Codex|ChatGPT)\.exe$') { continue }
            return @{
                Exe = (Join-Path $pkg.InstallLocation $app.Executable)
                Id = ($pkg.PackageFamilyName + '!' + $app.Id)
            }
        }
    }
}

switch ($env:DSH_CODEX_WINDOWS_ACTION) {
    'FindNode' {
        $app = Get-CodexApp
        if ($app) {
            $resources = Join-Path (Split-Path $app.Exe) 'resources'
            foreach ($relative in @('cua_node\bin\node.exe','cua_node\node.exe','node.exe')) {
                $node = Join-Path $resources $relative
                if (Test-Path -LiteralPath $node -PathType Leaf) {
                    & $node -e 'process.exit(parseInt(process.version.slice(1))>=24?0:1)'
                    if ($LASTEXITCODE -eq 0) { Write-Output $node; return }
                }
            }
        }
        throw 'Please install Node.js 24 or newer, then reopen this installer.'
    }
    'FindCli' {
        $app = Get-CodexApp
        if ($app) {
            $base = Split-Path $app.Exe
            foreach ($relative in @('resources\codex.exe','resources\bin\codex.exe','resources\codex-cli\codex.exe','resources\codex-cli\bin\codex.exe')) {
                $path = Join-Path $base $relative
                if (Test-Path -LiteralPath $path -PathType Leaf) { Write-Output $path; return }
            }
        }
        $command = Get-Command codex.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($command) { Write-Output $command.Source; return }
        throw 'Codex CLI executable not found. Supply --codex with the full path to codex.exe.'
    }
    'Launch' {
        $exe = $env:DSH_CODEX_DESKTOP
        if ($exe) {
            Start-Process -FilePath $exe
        } else {
            $app = Get-CodexApp
            if (!$app) { throw 'Codex desktop app not found. Supply --desktop with the full path to its executable.' }
            $exe = $app.Exe
            Start-Process -FilePath $exe
        }
        $name = [IO.Path]::GetFileNameWithoutExtension($exe)
        function Get-DesktopProcess { Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe } }
        $deadline = [DateTime]::UtcNow.AddSeconds(30)
        while (!(Get-DesktopProcess)) {
            if ([DateTime]::UtcNow -gt $deadline) { throw 'Codex desktop did not start.' }
            Start-Sleep -Milliseconds 250
        }
        while (Get-DesktopProcess) { Start-Sleep -Seconds 1 }
    }
    'Shortcut' {
        $shell = New-Object -ComObject WScript.Shell
        $link = $shell.CreateShortcut((Join-Path $env:DSH_CODEX_ROOT 'Codex Mobile.lnk'))
        $link.TargetPath = $env:DSH_CODEX_NODE
        $link.Arguments = '"' + $env:DSH_CODEX_ENTRY + '" launch "' + $env:DSH_CODEX_ROOT + '"'
        $link.WorkingDirectory = $env:DSH_CODEX_ROOT
        $link.WindowStyle = 7
        $link.Save()
    }
    default { throw 'Unknown desktop operation' }
}
