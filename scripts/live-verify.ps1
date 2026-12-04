<#
.SYNOPSIS
  Isolated live-verify rig: builds/launches a PRIVATE debug Conductor instance with CDP
  attached, drives it over the Chrome DevTools Protocol, and tears it down by PID - never by
  process name - so it can never touch the dev's production app. See
  .claude/todos/795-script-the-isolated-live-verify-rig.md and [[project_drive_app_via_cdp]].

.DESCRIPTION
  SECURITY: the CDP remote-debugging port is a full code-execution channel into the webview.
  It binds to LOOPBACK ONLY (Chromium's --remote-debugging-port default; this script never
  passes --remote-debugging-address) and defaults to a random HIGH EPHEMERAL port so a second
  instance never collides with it. Never pass -Port with a fixed well-known value, and never
  enable remote debugging on a production launch - this is debug-only.

  Isolation is via CC_DAEMON_INSTANCE (own daemon/lockfile/ports) plus a private
  WEBVIEW2_USER_DATA_FOLDER (required - WebView2 shares one browser process per user-data
  folder, so reusing production's folder while it runs fails webview creation outright).

.PARAMETER Command
  up | eval | shot | down

.PARAMETER Visible
  Puts the rig window on the desktop instead of the default: headless under server_supervisor,
  which keeps every rig window off the dev's screen and away from their focus.

.PARAMETER Monitor
  With -Visible only. 1-based index into [System.Windows.Forms.Screen]::AllScreens. Moves the
  rig's OWN window there after launch with SWP_NOACTIVATE, so the debug instance stops landing on
  top of whatever the dev is reading. Never enumerates or touches any other process's windows.

.EXAMPLE
  scripts\live-verify.ps1 up
  scripts\live-verify.ps1 up -Visible -Monitor 2
  scripts\live-verify.ps1 up -SkipBuild
  scripts\live-verify.ps1 eval 0 "document.title"
  scripts\live-verify.ps1 eval 0 -File .for_bepy\probe.js
  scripts\live-verify.ps1 shot 0 .for_bepy\screenshots\795\window.png
  scripts\live-verify.ps1 shot 0 out.png -File .for_bepy\prep.js
  scripts\live-verify.ps1 down
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0, Mandatory = $true)]
    [ValidateSet('up', 'eval', 'shot', 'down')]
    [string]$Command,

    [Parameter(Position = 1)]
    [string]$Arg1,

    [Parameter(Position = 2)]
    [string]$Arg2,

    [int]$Port = 0,
    [string]$InstanceLabel = 'live-verify',
    [string]$File,

    # 1-based index into [System.Windows.Forms.Screen]::AllScreens, or 0 to
    # leave placement alone. Only ever applied to the PID this script started.
    [int]$Monitor = 0,

    # Launch the existing debug exe even if Rust sources are newer. The webview
    # loads the frontend from vite, so a frontend-only check never needs the
    # rebuild - useful when another session holds the exe and blocks one.
    [switch]$SkipBuild,

    # The rig runs under server_supervisor docked headless by default: its
    # windows, pop-outs included, never reach the dev's screen or take focus, so
    # typing elsewhere can never land in the rig. CDP eval/shot work the same.
    # -Visible opts out and puts the rig window on the desktop instead.
    [switch]$Visible,

    # Accepted for older callers; headless is the default now.
    [switch]$Headless,

    # Points the rig's app and daemon at a scratch data dir (CC_DATA_DIR) instead of
    # the dev's real %APPDATA%\claude-conductor, so a check that writes accounts,
    # keys or settings never touches production data. Created if missing.
    [string]$DataDir,

    # Extra KEY=VALUE environment for the rig's app and the daemon it spawns (which inherits
    # it), e.g. CC_IDLE_FREEZE_SECS=20 for a freeze check that cannot wait a quarter of an hour.
    # The daemon reads such a variable once at start, so it only takes effect on a fresh `up`.
    [string[]]$ExtraEnv = @()
)

$ErrorActionPreference = 'Stop'

$repoRoot = (git rev-parse --show-toplevel) -replace '/', '\'
$stateDir = Join-Path $env:LOCALAPPDATA 'claude-conductor-live-verify'
$statePath = Join-Path $stateDir 'state.json'
# `cargo metadata` is the only source that honours ~/.cargo/config.toml's
# target-dir, which no env var reflects (todo 795). The try/catch is
# load-bearing: EAP=Stop turns an unresolvable `cargo` into a TERMINATING
# error that `2>$null` does not suppress, which would break `down`'s teardown.
$cargoTargetDir = if ($env:CARGO_TARGET_DIR) {
    $env:CARGO_TARGET_DIR
} else {
    $fallbackTargetDir = Join-Path $repoRoot 'src-tauri\target'
    try {
        $manifest = Join-Path $repoRoot 'src-tauri\Cargo.toml'
        $meta = & cargo metadata --format-version 1 --no-deps --manifest-path $manifest 2>$null | ConvertFrom-Json
        if ($meta -and $meta.target_directory) { $meta.target_directory } else { $fallbackTargetDir }
    } catch { $fallbackTargetDir }
}
$exePath = Join-Path $cargoTargetDir 'debug\claude-conductor.exe'
$vitePort = 1420

# Moves ONLY $procId's own top-level window. SWP_NOACTIVATE keeps focus where
# it is; the dev's windows are never enumerated, moved or activated. Best
# effort by design - a placement failure must never fail an `up`.
function Move-RigWindowToMonitor([int]$procId, [int]$monitorIndex) {
    try {
        Add-Type -AssemblyName System.Windows.Forms
        $screens = [System.Windows.Forms.Screen]::AllScreens
        if ($monitorIndex -lt 1 -or $monitorIndex -gt $screens.Count) {
            Write-Warning "monitor $monitorIndex out of range (1..$($screens.Count)), leaving window where it is"
            return
        }
        Add-Type -Namespace LiveVerify -Name Win32 -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetWindowPos(
    IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
'@
        $bounds = $screens[$monitorIndex - 1].WorkingArea
        $deadline = (Get-Date).AddSeconds(20)
        while ((Get-Date) -lt $deadline) {
            $h = (Get-Process -Id $procId -ErrorAction SilentlyContinue).MainWindowHandle
            if ($h -and $h -ne [IntPtr]::Zero) {
                $w = [Math]::Min(1400, $bounds.Width)
                $hgt = [Math]::Min(900, $bounds.Height)
                $x = $bounds.X + [int](($bounds.Width - $w) / 2)
                $y = $bounds.Y + [int](($bounds.Height - $hgt) / 2)
                # SWP_NOACTIVATE(0x0010) | SWP_NOZORDER(0x0004)
                [LiveVerify.Win32]::SetWindowPos($h, [IntPtr]::Zero, $x, $y, $w, $hgt, 0x0014) | Out-Null
                Write-Host "placed window on monitor $monitorIndex at ${x},${y} (${w}x${hgt})"
                return
            }
            Start-Sleep -Milliseconds 250
        }
        Write-Warning "window handle for pid $procId never appeared; placement skipped"
    } catch {
        Write-Warning "monitor placement failed (non-fatal): $_"
    }
}

# Names the rig sets itself: an -ExtraEnv entry could point the rig's daemon at the production
# instance or data dir, so they are refused.
$script:RigOwnedEnvNames = @('CC_DAEMON_INSTANCE', 'CC_DATA_DIR', 'WEBVIEW2_USER_DATA_FOLDER', 'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS')

# Splits validated KEY=VALUE pairs into @{ Name; Value } rows. A name that is not a plain
# identifier, a value that is empty or holds a line break, or a name the rig owns is refused,
# so an entry can never break the supervisor's newline-separated env list.
function Get-ExtraEnvRows([string[]]$Pairs) {
    $rows = @()
    foreach ($pair in $Pairs) {
        # \z, not $: `$` also matches before a final newline. A non-empty value is required because
        # Windows PowerShell 5.1's Set-Item Env: with '' leaves the variable unset (the -Visible path).
        if ($pair -notmatch '^([A-Za-z_][A-Za-z0-9_]*)=([^\r\n]+)\z') { throw "-ExtraEnv entry '$pair' is not KEY=VALUE with a non-empty value" }
        if ($script:RigOwnedEnvNames -contains $Matches[1].ToUpperInvariant()) { throw "-ExtraEnv may not set $($Matches[1]): the rig sets it itself" }
        $rows += [pscustomobject]@{ Name = $Matches[1]; Value = $Matches[2] }
    }
    return $rows
}

function Get-RigState {
    if (Test-Path $statePath) {
        return Get-Content $statePath -Raw | ConvertFrom-Json
    }
    return $null
}

function Save-RigState($state) {
    if (-not (Test-Path $stateDir)) {
        New-Item -ItemType Directory -Path $stateDir | Out-Null
    }
    $state | ConvertTo-Json | Set-Content -Path $statePath -Encoding utf8
}

function Test-ProcAlive($procId) {
    if (-not $procId) { return $false }
    return [bool](Get-Process -Id $procId -ErrorAction SilentlyContinue)
}

# Get-ProcIdentity / Test-ProcIdentity: identity snapshot at `up`, PID-reuse check at `down`.
# Null fields are expected when the CIM lookup races a process that exits right after Start-Process.
. (Join-Path $PSScriptRoot 'proc-identity.ps1')

# Single choke point for every teardown kill: resolves identity first, taskkills only on
# 'match', and prints a clear reason on every other outcome instead of killing blindly.
function Stop-RigTrackedProcess {
    param(
        [string]$Role,
        [int]$ProcId,
        $RecordedCreationTime,
        [string]$RecordedExePath
    )
    if (-not $ProcId) { return }
    $identity = Test-ProcIdentity -ProcId $ProcId -RecordedCreationTime $RecordedCreationTime -RecordedExePath $RecordedExePath
    switch ($identity) {
        'gone' { return }
        'unverifiable' {
            Write-Warning "stale state for $Role pid ${ProcId}: old-format state file has no recorded creation time, unverifiable, skipped"
        }
        'mismatch' {
            Write-Warning "stale state for $Role pid ${ProcId}: not ours, skipped"
        }
        'match' {
            taskkill /F /T /PID $ProcId | Out-Null
        }
    }
}

# Every session shares one cargo target dir, so a debug instance launched straight from it (a
# peer's `cargo tauri dev`, a wdio run, a daemon spawned by either) holds the exe open, and
# cargo's relink then dies with a bare "Access is denied" that names nobody.
function Get-ExeHolders([string]$path) {
    $target = [System.IO.Path]::GetFullPath($path)
    return (Get-CimInstance Win32_Process -Filter "Name='claude-conductor.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ExecutablePath -and ([System.IO.Path]::GetFullPath($_.ExecutablePath) -ieq $target) })
}

# webview_recovery's request_restart() replaces the tracked AppPid with a new one
# (Stop-RigTrackedProcess never sees it), and the app's own daemon always execs
# `current_exe() --daemon` (spawn_self.rs), so after a restart the daemon runs from the rig's
# private exe copy too. ExePath is a fresh GUID directory per `up`, so matching every live
# process against it, not by name alone, stays scoped to only this rig's own copy - it can
# never match Joe's installed app or the production daemon, which run from a different path.
function Stop-RigExeOrphans([string]$ExePath) {
    if (-not $ExePath) { return @() }
    $orphans = @(Get-ExeHolders $ExePath)
    foreach ($o in $orphans) {
        Write-Host "killing orphaned rig process pid $($o.ProcessId) (exe matches our private copy, not tracked by PID - self-restart or a daemon child)"
        taskkill /F /T /PID $o.ProcessId | Out-Null
    }
    return $orphans
}

function Test-HttpUp([string]$url) {
    try {
        $resp = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 2
        return $resp.StatusCode -ge 200 -and $resp.StatusCode -lt 500
    } catch {
        return $false
    }
}

function Wait-Http([string]$url, [int]$timeoutSec, [string]$what) {
    $deadline = (Get-Date).AddSeconds($timeoutSec)
    while ((Get-Date) -lt $deadline) {
        if (Test-HttpUp $url) { return }
        Start-Sleep -Milliseconds 500
    }
    throw "Timed out waiting for $what at $url"
}

# Dependency-free CDP driver (Node 22's global fetch + WebSocket, no npm package). Written to
# a temp file per invocation - it is glue for this script, not a committed source file.
$cdpDriverSrc = @'
const [, , port, cmd, indexStr, ...rest] = process.argv;
const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const index = Number(indexStr);
const target = targets[index];
if (!target) {
  console.error(`No CDP target at index ${index}. Available targets:`);
  targets.forEach((t, i) => console.error(`  [${i}] ${t.type} ${t.title} ${t.url}`));
  process.exit(1);
}

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve);
  ws.addEventListener('error', (e) => reject(new Error(String(e.message || e))));
});

function send(method, params) {
  return new Promise((resolve, reject) => {
    const id = Math.floor(Math.random() * 1e9);
    const onMessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id !== id) return;
      ws.removeEventListener('message', onMessage);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    };
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

const fs = await import('node:fs');

// '--file <path>' reads the JS from disk instead of the command line, sidestepping
// PowerShell's own quote tokenization on expressions containing embedded quotes.
try {
  if (cmd === 'eval') {
    const expr = rest[0] === '--file' ? fs.readFileSync(rest[1], 'utf8') : rest[0];
    const result = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    console.log(JSON.stringify(result, null, 2));
  } else if (cmd === 'shot') {
    let outPath = rest[0];
    if (rest[0] === '--file') {
      const prepExpr = fs.readFileSync(rest[1], 'utf8');
      // awaitPromise so an async prep step finishes BEFORE the capture, not after.
      await send('Runtime.evaluate', { expression: prepExpr, returnByValue: true, awaitPromise: true });
      outPath = rest[2];
    }
    const result = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(outPath, Buffer.from(result.data, 'base64'));
    console.log(`Saved screenshot to ${outPath}`);
  } else {
    console.error(`Unknown CDP driver command: ${cmd}`);
    process.exit(1);
  }
} finally {
  ws.close();
}
'@

. (Join-Path $PSScriptRoot 'supervisor-api.ps1')

function Invoke-CdpDriver($driverCmd, $targetPort, $index, [string[]]$rest) {
    $tmpFile = Join-Path $env:TEMP "live-verify-cdp-$([guid]::NewGuid().ToString('N')).mjs"
    [System.IO.File]::WriteAllText($tmpFile, $cdpDriverSrc)
    try {
        & node $tmpFile $targetPort $driverCmd $index @rest
        if ($LASTEXITCODE -ne 0) {
            throw "CDP driver ($driverCmd) exited with code $LASTEXITCODE"
        }
    } finally {
        Remove-Item -Path $tmpFile -Force -ErrorAction SilentlyContinue
    }
}

switch ($Command) {
    'up' {
        # Parsed first so a bad entry cannot orphan a process started further down.
        $extraEnvRows = @(Get-ExtraEnvRows $ExtraEnv)
        $existing = Get-RigState
        if ($existing -and (Test-ProcAlive $existing.AppPid)) {
            if ($extraEnvRows.Count -gt 0) { Write-Warning "-ExtraEnv ignored: the rig is already up with its own environment. Run 'down' first." }
            Write-Host "live-verify already up: port=$($existing.Port) label=$($existing.InstanceLabel) appPid=$($existing.AppPid)"
            return
        }

        # Build if stale: compare the debug exe's mtime against the newest source file.
        # Capability files are compiled into the binary's ACL at build time (todo 965) - an
        # edit there alone must count as staleness too, same LastWriteTime comparison as
        # the .rs/Cargo.* files below.
        $srcFiles = @(Get-ChildItem -Path (Join-Path $repoRoot 'src-tauri\src') -Filter '*.rs' -Recurse)
        $srcFiles += Get-ChildItem -Path (Join-Path $repoRoot 'src-tauri\capabilities') -Filter '*.json' -Recurse
        $srcFiles += Get-Item (Join-Path $repoRoot 'src-tauri\Cargo.toml')
        $srcFiles += Get-Item (Join-Path $repoRoot 'src-tauri\Cargo.lock')
        $newestSrc = ($srcFiles | Sort-Object LastWriteTime -Descending | Select-Object -First 1).LastWriteTime

        if (-not (Test-Path $exePath)) {
            $exeStale = $true
        } elseif ($SkipBuild) {
            $exeStale = $false
        } else {
            $exeStale = (Get-Item $exePath).LastWriteTime -lt $newestSrc
        }
        if ($exeStale) {
            # @() at the call site: PowerShell unrolls a one-element return, and a lone
            # CimInstance reports no .Count.
            $holders = @(Get-ExeHolders $exePath)
            if ($holders.Count -gt 0) {
                $list = ($holders | ForEach-Object { "  pid $($_.ProcessId): $($_.CommandLine)" }) -join "`n"
                throw "Debug exe needs a rebuild but is held open by another process, so cargo cannot relink it:`n$list`nThese belong to another session; this script never stops them. Wait for them to exit, ask their owner, pass -SkipBuild for a frontend-only check, or set CARGO_TARGET_DIR to a private dir for this rig (a cold build)."
            }
            Write-Host 'Debug exe stale or missing, building...'
            cargo build --manifest-path (Join-Path $repoRoot 'src-tauri\Cargo.toml')
            if ($LASTEXITCODE -ne 0) { throw "cargo build failed with exit code $LASTEXITCODE" }
        } else {
            Write-Host 'Debug exe up to date, skipping build.'
        }
        if (-not (Test-Path $exePath)) { throw "Debug exe still missing at $exePath after build" }

        # The rig runs a private copy so it never holds the shared exe itself: the next rebuild,
        # by any session, can always relink it. A fresh dir per launch because the rig's detached
        # daemon can outlive `down` and keep its own copy locked; the sweep skips those.
        $binRoot = Join-Path $stateDir 'bin'
        if (Test-Path $binRoot) {
            foreach ($old in Get-ChildItem -Path $binRoot -Directory) {
                try { Remove-Item -Path $old.FullName -Recurse -Force -ErrorAction Stop } catch { }
            }
        }
        $runDir = Join-Path $binRoot ([guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $runDir -Force | Out-Null
        $runExe = Join-Path $runDir 'claude-conductor.exe'
        Copy-Item -Path $exePath -Destination $runExe

        if ($Port -eq 0) {
            $Port = Get-Random -Minimum 49200 -Maximum 65500
        }

        $webview2Folder = Join-Path $stateDir "webview2-$InstanceLabel"
        if (-not (Test-Path $webview2Folder)) {
            New-Item -ItemType Directory -Path $webview2Folder | Out-Null
        }
        $logDir = Join-Path $stateDir 'logs'
        if (-not (Test-Path $logDir)) {
            New-Item -ItemType Directory -Path $logDir | Out-Null
        }

        # A debug build loads from localhost:1420, so vite must be running separately. Reuse
        # an already-serving instance rather than stacking a second one.
        $vitePid = $null
        if (Test-HttpUp "http://localhost:$vitePort") {
            Write-Host "vite already serving on $vitePort, reusing it."
        } else {
            Write-Host "Starting vite on $vitePort..."
            $viteOutLog = Join-Path $logDir 'vite.out.log'
            $viteErrLog = Join-Path $logDir 'vite.err.log'
            # pnpm resolves to a .cmd/.ps1 shim, not a PE exe, so Start-Process -FilePath 'pnpm'
            # fails with "not a valid Win32 application"; cmd.exe's own PATHEXT lookup finds the
            # .cmd shim directly.
            $viteProc = Start-Process -FilePath 'cmd.exe' `
                -ArgumentList @('/c', 'pnpm', 'exec', 'vite', '--port', "$vitePort", '--strictPort') `
                -WorkingDirectory $repoRoot -PassThru -WindowStyle Hidden `
                -RedirectStandardOutput $viteOutLog -RedirectStandardError $viteErrLog
            $vitePid = $viteProc.Id
            Wait-Http "http://localhost:$vitePort" 30 'vite dev server'
        }

        # Without a scratch data dir the rig saves to its own copy of the live settings
        # (src-tauri/src/settings/paths.rs): dropped here so each `up` starts from them.
        if (-not $DataDir) {
            Remove-Item (Join-Path $env:APPDATA "claude-conductor\settings-$InstanceLabel.json") -ErrorAction SilentlyContinue
        }
        Write-Host "Launching isolated debug instance (label=$InstanceLabel, CDP port=$Port)..."
        $dataEnv = ''
        if ($DataDir) {
            $DataDir = [System.IO.Path]::GetFullPath($DataDir)
            if (-not (Test-Path $DataDir)) { New-Item -ItemType Directory -Path $DataDir | Out-Null }
            $dataEnv = "`nCC_DATA_DIR=$DataDir"
            Write-Host "scratch data dir: $DataDir"
        }
        foreach ($row in $extraEnvRows) { $dataEnv += "`n$($row.Name)=$($row.Value)" }
        $supervisorId = $null
        if (-not $Visible) {
            $api = Get-SupervisorApi
            if (-not $api) { throw 'server_supervisor is not running, so the rig has nothing to dock into headless. Start it, or pass -Visible to put the rig window on the desktop.' }
            # Bare path: the supervisor's cmd /c turns a quoted one into a literal "\"...\"".
            # $stateDir is under LOCALAPPDATA, which has no spaces for a normal user name.
            $started = Start-SupervisorHeadless $api $repoRoot $runExe "live-verify-$InstanceLabel" `
                "CC_DAEMON_INSTANCE=$InstanceLabel`nWEBVIEW2_USER_DATA_FOLDER=$webview2Folder`nWEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=$Port$dataEnv"
            $supervisorId = $started.id
            # The window appears a moment after the process; dock as soon as it exists so it
            # spends as little time as possible on the dev's screen.
            $deadline = (Get-Date).AddSeconds(30)
            $docked = $null
            while (-not $docked -and (Get-Date) -lt $deadline) {
                try { $docked = Invoke-Supervisor $api 'POST' "/procs/$supervisorId/dock" @{ headless = $true } } catch { Start-Sleep -Milliseconds 200 }
            }
            if (-not $docked) {
                Remove-SupervisorRig $api $supervisorId
                throw "server_supervisor never docked the rig window headless ($supervisorId)."
            }
            Write-Host "docked headless under server_supervisor ($supervisorId, mode=$docked)"
            $appProc = Get-CimInstance Win32_Process -Filter "Name='claude-conductor.exe'" |
                Where-Object { $_.ExecutablePath -and ([System.IO.Path]::GetFullPath($_.ExecutablePath) -ieq $runExe) } |
                Select-Object -First 1 @{ n = 'Id'; e = { $_.ProcessId } }
            if (-not $appProc) { throw "server_supervisor started $supervisorId but no process runs $runExe." }
        } else {
            $env:CC_DAEMON_INSTANCE = $InstanceLabel
            $env:WEBVIEW2_USER_DATA_FOLDER = $webview2Folder
            $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$Port"
            if ($DataDir) { $env:CC_DATA_DIR = $DataDir }
            # Each extra variable returns to the caller's prior value (or is removed) even if
            # Start-Process throws, so a -Visible run never leaks it into the caller's shell.
            $priorExtra = @{}
            foreach ($row in $extraEnvRows) { $priorExtra[$row.Name] = [Environment]::GetEnvironmentVariable($row.Name) }
            try {
                foreach ($row in $extraEnvRows) { Set-Item -Path "Env:\$($row.Name)" -Value $row.Value }
                $appOutLog = Join-Path $logDir 'app.out.log'
                $appErrLog = Join-Path $logDir 'app.err.log'
                $appProc = Start-Process -FilePath $runExe -PassThru -WindowStyle Hidden `
                    -RedirectStandardOutput $appOutLog -RedirectStandardError $appErrLog
            } finally {
                Remove-Item Env:\CC_DAEMON_INSTANCE, Env:\WEBVIEW2_USER_DATA_FOLDER, Env:\WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS, Env:\CC_DATA_DIR -ErrorAction SilentlyContinue
                foreach ($name in $priorExtra.Keys) { [Environment]::SetEnvironmentVariable($name, $priorExtra[$name]) }
            }
        }

        Wait-Http "http://127.0.0.1:$Port/json/list" 30 'CDP endpoint'

        if ($Monitor -gt 0 -and $Visible) { Move-RigWindowToMonitor $appProc.Id $Monitor }

        $appIdentity = Get-ProcIdentity $appProc.Id
        $viteIdentity = $null
        if ($vitePid) { $viteIdentity = Get-ProcIdentity $vitePid }

        Save-RigState @{
            Port             = $Port
            InstanceLabel    = $InstanceLabel
            WebView2Folder   = $webview2Folder
            ExePath          = $runExe
            AppPid           = $appProc.Id
            AppCreationTime  = $(if ($appIdentity) { $appIdentity.CreationTime } else { $null })
            AppExePath       = $(if ($appIdentity) { $appIdentity.ExePath } else { $null })
            VitePid          = $vitePid
            ViteCreationTime = $(if ($viteIdentity) { $viteIdentity.CreationTime } else { $null })
            ViteExePath      = $(if ($viteIdentity) { $viteIdentity.ExePath } else { $null })
            SupervisorId     = $supervisorId
            StartedAt        = (Get-Date).ToString('o')
        }

        Write-Host "up: CDP port $Port"
    }

    'eval' {
        if (-not $Arg1 -or (-not $Arg2 -and -not $File)) {
            throw 'usage: live-verify.ps1 eval <index> <expr>  OR  eval <index> -File <jsPath>'
        }
        $state = Get-RigState
        if (-not $state -or -not (Test-ProcAlive $state.AppPid)) {
            throw "No live-verify instance running. Run 'up' first."
        }
        if ($File) {
            Invoke-CdpDriver 'eval' $state.Port $Arg1 @('--file', (Resolve-Path $File).Path)
        } else {
            Invoke-CdpDriver 'eval' $state.Port $Arg1 @($Arg2)
        }
    }

    'shot' {
        if (-not $Arg1 -or -not $Arg2) { throw 'usage: live-verify.ps1 shot <index> <path> [-File <jsPath>]' }
        $state = Get-RigState
        if (-not $state -or -not (Test-ProcAlive $state.AppPid)) {
            throw "No live-verify instance running. Run 'up' first."
        }
        $shotDir = Split-Path -Parent $Arg2
        if ($shotDir -and -not (Test-Path $shotDir)) {
            New-Item -ItemType Directory -Path $shotDir -Force | Out-Null
        }
        if ($File) {
            # -File JS runs via Runtime.evaluate right before the capture, e.g. to scroll an
            # element into view or dismiss an overlay - the expression never touches argv.
            Invoke-CdpDriver 'shot' $state.Port $Arg1 @('--file', (Resolve-Path $File).Path, $Arg2)
        } else {
            Invoke-CdpDriver 'shot' $state.Port $Arg1 @($Arg2)
        }
    }

    'down' {
        $state = Get-RigState
        if (-not $state) {
            Write-Host 'No live-verify instance recorded. Nothing to do.'
            return
        }

        Write-Host "Tearing down live-verify instance (label=$($state.InstanceLabel), appPid=$($state.AppPid))..."
        if ($state.SupervisorId) {
            $api = Get-SupervisorApi
            if ($api) { Remove-SupervisorRig $api $state.SupervisorId }
        }
        Stop-RigTrackedProcess -Role 'app' -ProcId $state.AppPid -RecordedCreationTime $state.AppCreationTime -RecordedExePath $state.AppExePath
        Stop-RigTrackedProcess -Role 'vite' -ProcId $state.VitePid -RecordedCreationTime $state.ViteCreationTime -RecordedExePath $state.ViteExePath
        Stop-RigExeOrphans -ExePath $state.ExePath | Out-Null
        Remove-Item -Path $statePath -Force -ErrorAction SilentlyContinue

        # Proof of teardown: only OUR PID should be gone; any other claude-conductor.exe
        # process (the dev's production app) is untouched and still listed here.
        Write-Host 'Post-teardown process check (claude-conductor.exe):'
        $remaining = Get-CimInstance Win32_Process -Filter "Name='claude-conductor.exe'" |
            Select-Object ProcessId, CommandLine
        if ($remaining) {
            $remaining | Format-Table -AutoSize | Out-String | Write-Host
        } else {
            Write-Host '  (none running)'
        }
        Write-Host "Our debug instance (pid $($state.AppPid)) gone: $(-not (Test-ProcAlive $state.AppPid))"
    }
}
