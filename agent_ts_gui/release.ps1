param(
    [ValidateSet('auto', '0', '1')][string]$Mirror = 'auto',
    [switch]$Elevated
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$log = Join-Path $root 'release-build.log'
$python = Join-Path $root 'backend\.venv\Scripts\python.exe'
$output = Join-Path $root 'release'

function Test-SymlinkPrivilege {
    $probe = Join-Path $env:TEMP ("coder-agent-link-" + [guid]::NewGuid().ToString('N'))
    try {
        New-Item -ItemType SymbolicLink -Path $probe -Target $env:TEMP -ErrorAction Stop | Out-Null
        return $true
    } catch {
        return $false
    } finally {
        if (Test-Path -LiteralPath $probe) { Remove-Item -LiteralPath $probe -Force }
    }
}

function Test-WinCodeSignCache {
    $cacheRoot = if ($env:ELECTRON_BUILDER_CACHE) { $env:ELECTRON_BUILDER_CACHE } else { Join-Path $env:LOCALAPPDATA 'electron-builder\Cache' }
    $cache = Join-Path $cacheRoot 'winCodeSign\winCodeSign-2.6.0'
    return (Test-Path -LiteralPath (Join-Path $cache 'rcedit-x64.exe')) -and
           (Test-Path -LiteralPath (Join-Path $cache 'rcedit-ia32.exe'))
}

function Invoke-Checked([string]$Command, [string[]]$Arguments) {
    # Windows PowerShell 5.1 can turn native stderr into terminating errors.
    $ErrorActionPreference = 'Continue'
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Command failed with exit code $LASTEXITCODE" }
}

try {
    if (-not (Get-Command node.exe -ErrorAction SilentlyContinue)) {
        $env:PATH = "$env:ProgramFiles\nodejs;$env:LOCALAPPDATA\Programs\nodejs;$env:PATH"
    }
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    $npm = (Get-Command npm.cmd -ErrorAction Stop).Source
    if (-not (Test-Path -LiteralPath $python)) { throw "Backend virtual environment not found: $python" }

    if ($Mirror -eq 'auto' -and $env:FORCE_CN_MIRROR -in @('0', '1')) { $Mirror = $env:FORCE_CN_MIRROR }
    if ($Mirror -eq 'auto') {
        $Mirror = '0'
        foreach ($url in @('https://registry.npmjs.org', 'https://github.com')) {
            $ErrorActionPreference = 'Continue'
            & curl.exe -fsS -m 5 -o NUL $url
            $ErrorActionPreference = 'Stop'
            if ($LASTEXITCODE -ne 0) { $Mirror = '1' }
        }
    }

    if (-not (Test-WinCodeSignCache) -and -not (Test-SymlinkPrivilege)) {
        if ($Elevated) { throw 'Cannot create symbolic links even after elevation.' }
        Write-Host '[release] Administrator access is required for electron-builder. Approve the UAC prompt.'
        Write-Host "[release] Waiting for the build. Log: $log"
        $args = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"{0}"' -f $PSCommandPath), '-Elevated', '-Mirror', $Mirror)
        $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $child = Start-Process -FilePath $powershell -ArgumentList $args -Verb RunAs -Wait -PassThru
        if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log }
        Write-Host "[release] Build log: $log"
        if ($child.ExitCode -ne 0) { throw "Elevated build failed with exit code $($child.ExitCode)" }
        exit 0
    }

    if (Test-WinCodeSignCache) { Write-Host '[release] Using cached Windows build tools; elevation is not required for extraction.' }

    Start-Transcript -Path $log -Force | Out-Null
    try {
        if ($Mirror -eq '1') {
            Write-Host '[release] Using download mirrors.'
            $env:npm_config_registry = 'https://registry.npmmirror.com'
            $env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
            $env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'
        } else {
            Write-Host '[release] Using configured download sources.'
        }

        Push-Location $root
        try {
            Write-Host '==> Building backend standalone executable'
            $ErrorActionPreference = 'Continue'
            & $python -c 'import PyInstaller' 2>$null
            $ErrorActionPreference = 'Stop'
            if ($LASTEXITCODE -ne 0) {
                $pipArgs = @('-m', 'pip', 'install', 'pyinstaller')
                if ($Mirror -eq '1') { $pipArgs += @('-i', 'https://mirrors.aliyun.com/pypi/simple/') }
                Invoke-Checked $python $pipArgs
            }
            Invoke-Checked $python @('backend\build_standalone.py', 'gui\build-resources\backend')
            $server = Join-Path $root 'gui\build-resources\backend\coder-agent-server.exe'
            if (-not (Test-Path -LiteralPath $server)) { throw 'Backend executable was not created.' }

            Write-Host '==> Testing the packaged Windows terminal'
            Invoke-Checked $node @('gui\standalone_terminal_test.cjs', $server, 'cmd')
            Invoke-Checked $node @('gui\standalone_terminal_test.cjs', $server, 'powershell')

            Write-Host '==> Building GUI (electron-builder)'
            Push-Location (Join-Path $root 'gui')
            try { Invoke-Checked $npm @('run', 'dist:win') } finally { Pop-Location }

            $version = (Get-Content -LiteralPath (Join-Path $root 'gui\package.json') -Raw | ConvertFrom-Json).version
            if (-not $version -or $version -notmatch '^[0-9A-Za-z.+-]+$') { throw 'Invalid package version.' }
            $unpacked = Join-Path $output 'win-unpacked'
            if (-not (Test-Path -LiteralPath (Join-Path $unpacked 'Coder Agent.exe'))) { throw 'Unpacked GUI was not created.' }
            if (-not (Test-Path -LiteralPath (Join-Path $output "coder-agent-$version.exe"))) { throw 'Installer was not created.' }

            # Test the actual packaged app, not just the pre-packaging backend:
            # Electron uses a different backend path and working directory here.
            Write-Host '==> Testing the packaged GUI terminal'
            $previousCdpAppPath = $env:CDP_APP_PATH
            try {
                $env:CDP_APP_PATH = Join-Path $unpacked 'Coder Agent.exe'
                Push-Location (Join-Path $root 'gui')
                try { Invoke-Checked $node @('cdp_terminal_test.cjs') } finally { Pop-Location }
            } finally {
                $env:CDP_APP_PATH = $previousCdpAppPath
            }

            $destination = Join-Path $output "coder-agent-$version-win"
            if (Test-Path -LiteralPath $destination) { Remove-Item -LiteralPath $destination -Recurse -Force }
            Move-Item -LiteralPath $unpacked -Destination $destination
            Copy-Item -LiteralPath $server -Destination (Join-Path $output "coder-agent-server-$version.win.exe") -Force

            $serverLauncher = (Get-Content -LiteralPath (Join-Path $root 'windows-server-launcher.bat.template') -Raw).Replace('__SERVER_BIN__', "coder-agent-server-$version.win.exe")
            Set-Content -LiteralPath (Join-Path $output 'coder-agent-server.bat') -Value $serverLauncher -Encoding ASCII
            $clientLauncher = '@echo off' + "`r`n" + ('start "" "%~dp0coder-agent-{0}-win\Coder Agent.exe"' -f $version)
            Set-Content -LiteralPath (Join-Path $output 'coder-agent.bat') -Value $clientLauncher -Encoding ASCII
            Copy-Item -LiteralPath (Join-Path $root 'coder-agent-server.service') -Destination $output -Force
            Copy-Item -LiteralPath (Join-Path $root 'guide_release.txt') -Destination (Join-Path $output 'guide.txt') -Force
            Write-Host "==> Done. Artifacts: $output"
            Get-ChildItem -LiteralPath $output | Format-Table Name, Length, LastWriteTime -AutoSize
        } finally { Pop-Location }
    } catch {
        Write-Host "[release] ERROR: $($_.Exception.Message)"
        throw
    } finally { Stop-Transcript | Out-Null }
    Write-Host "[release] Build log: $log"
    exit 0
} catch {
    Write-Host "[release] ERROR: $($_.Exception.Message)"
    exit 1
}