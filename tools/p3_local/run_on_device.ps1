<#
.SYNOPSIS
Run the existing synthetic APK against the loopback HTTPS API on one USB device.
.DESCRIPTION
Supply Adb, Apk, Key and Cert paths. Serial is optional with exactly one ready device.
SkipInstall verifies that the manually installed package exactly matches Apk bytes.
ValidateOnly checks prerequisites without installing, forwarding or starting the API.
Ctrl+C stops only this API process and removes only this runner's USB forwarding.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Adb,
    [Parameter(Mandatory = $true)][string]$Apk,
    [Parameter(Mandatory = $true)][string]$Key,
    [Parameter(Mandatory = $true)][string]$Cert,
    [string]$Serial,
    [switch]$SkipInstall,
    [switch]$ValidateOnly
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$port = 18443

# Run one ADB command and stop on failure without retrying a device mutation.
function Invoke-Adb([string[]]$Arguments) {
    $previousPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        $output = & $Adb @Arguments 2>&1
        $exitCode = $LASTEXITCODE
    } finally { $ErrorActionPreference = $previousPreference }
    if ($exitCode -ne 0) { throw "ADB failed ($exitCode); no automatic retry. $($output -join "`n")" }
    return @($output | ForEach-Object { "$_" })
}

# Use the package's exported launcher rather than guessing an internal Activity.
function Resolve-Launcher {
    $resolved = Invoke-Adb ($target + @('shell', 'cmd', 'package', 'resolve-activity', '--brief',
        '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', 'com.tugrahek.nospace.p3local'))
    $components = @($resolved | Where-Object { $_ -match '^com\.tugrahek\.nospace\.p3local/[A-Za-z0-9_.$]+$' })
    if ($components.Count -ne 1) { throw 'Exactly one P3 local launcher could not be resolved.' }
    return $components[0]
}

# Check only the isolated package; never replace or uninstall a mismatching app.
function Confirm-InstalledApk {
    $paths = @(Invoke-Adb ($target + @('shell', 'pm', 'path', 'com.tugrahek.nospace.p3local')))
    if ($paths.Count -ne 1 -or $paths[0] -notmatch '^package:(/data/app/[A-Za-z0-9/_.=+~\-]+/base\.apk)$') {
        throw 'Expected manually installed P3 local base APK was not found.'
    }
    $installedPath = $Matches[1]
    $digest = (Invoke-Adb ($target + @('shell', 'sha256sum', $installedPath))) -join "`n"
    $expected = (Get-FileHash -LiteralPath $Apk -Algorithm SHA256).Hash
    if ($digest -notmatch '^([a-fA-F0-9]{64})\s+' -or $Matches[1] -ne $expected) {
        throw 'Installed P3 local APK differs from the supplied accepted APK; no installation attempted.'
    }
    Write-Output 'P3_INSTALLED_APK_VERIFIED; exact package and SHA-256 match; installation skipped.'
}

# Wait for this child server's listen callback before any APK/device mutation.
function Start-LocalApi([string]$LogDirectory) {
    $stdout = Join-Path $LogDirectory 'server.stdout.log'
    $stderr = Join-Path $LogDirectory 'server.stderr.log'
    $entry = Join-Path $repo 'backend/tools/p3_local.mjs'
    $arguments = '"{0}" "{1}" "{2}"' -f $entry, $Key, $Cert
    $process = Start-Process -FilePath $node -ArgumentList $arguments -WorkingDirectory $repo `
        -WindowStyle Hidden -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    try {
        $deadline = [DateTime]::UtcNow.AddSeconds(10)
        while ([DateTime]::UtcNow -lt $deadline) {
            if ($process.HasExited) { throw "Local API exited; inspect $stderr" }
            if ((Get-Content -LiteralPath $stdout -Raw) -match 'P3 synthetic API: https://localhost:18443;') {
                return $process
            }
            Start-Sleep -Milliseconds 100
        }
        throw "Local API did not become ready; inspect $LogDirectory"
    } catch {
        if (-not $process.HasExited) { $process.Kill(); $process.WaitForExit() }
        throw
    }
}

foreach ($path in @($Adb, $Apk, $Key, $Cert, (Join-Path $repo 'backend/dist/src/api.js'))) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Missing prerequisite: $path" }
}
$node = (Get-Command node -CommandType Application -ErrorAction Stop).Source
$devices = @(Invoke-Adb @('devices'))
$ready = @($devices | ForEach-Object { if ($_ -match '^(\S+)\s+device$') { $Matches[1] } })
if ($Serial) {
    if ($Serial -notin $ready) { throw 'Selected device is not connected and authorized.' }
} elseif ($ready.Count -eq 1) {
    $Serial = $ready[0]
} else {
    throw 'Connect one USB-debugging Android device, or select a ready device with -Serial.'
}
$target = @('-s', $Serial)
if ($SkipInstall) { Confirm-InstalledApk }
$forwarding = Invoke-Adb ($target + @('reverse', '--list'))
if ($forwarding -match "\s+tcp:$port\s+") { throw "USB port $port is already forwarded; existing mapping preserved." }
if ($ValidateOnly) { Write-Output 'P3_DEVICE_PREFLIGHT_PASS; no install/API/forwarding performed.'; return }

$logDirectory = Join-Path $repo ('.godot/p3-device/' + [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ') + "-$PID")
New-Item -ItemType Directory -Path $logDirectory | Out-Null
$server = $null
$ownsForwarding = $false
try {
    $server = Start-LocalApi $logDirectory
    if (-not $SkipInstall) { Invoke-Adb ($target + @('install', '-r', $Apk)) | Write-Output }
    $launcher = Resolve-Launcher
    Invoke-Adb ($target + @('reverse', '--no-rebind', "tcp:$port", "tcp:$port")) | Out-Null
    $ownsForwarding = $true
    $launch = Invoke-Adb ($target + @('shell', 'am', 'start', '-W', '-n', $launcher))
    $launchText = $launch -join "`n"
    if ($launchText -notmatch '(?m)^Status:\s*ok\s*$' -or $launchText -match 'Error:|Exception') {
        throw 'Android activity launch failed; no automatic retry.'
    }
    Write-Output "P3_DEVICE_READY; synthetic A/B only. Ctrl+C stops API/USB forwarding. Logs: $logDirectory"
    while (-not $server.HasExited) { Start-Sleep -Milliseconds 250 }
    throw "Local API stopped unexpectedly; inspect $logDirectory"
} finally {
    if ($ownsForwarding) {
        try { Invoke-Adb ($target + @('reverse', '--remove', "tcp:$port")) | Out-Null }
        catch { Write-Warning "USB cleanup failed; reconnect the same device and remove tcp:$port forwarding." }
    }
    if ($null -ne $server -and -not $server.HasExited) { $server.Kill(); $server.WaitForExit() }
}
