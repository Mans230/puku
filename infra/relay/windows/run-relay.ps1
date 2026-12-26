# Runs the relay and starts it again when it fails. A clean stop (exit code 0, asked for with
# stop-relay.ps1) ends this script too. The startup task runs this script. It can also be run by
# hand in a terminal to try a configuration.
#
#   powershell -File run-relay.ps1 -EnvFile C:\ProgramData\UpComputerRelay\relay.env
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$EnvFile,
    [string]$Node = "node",
    # This script's own notes and anything Node writes to standard error. The relay's own log is
    # relay.log in the data folder.
    [string]$ServiceLog = ""
)

# Standard error from a native program must not stop this script (Windows PowerShell 5.1).
$ErrorActionPreference = "Continue"

$EnvFile = (Resolve-Path -LiteralPath $EnvFile).Path
if ($ServiceLog -eq "") { $ServiceLog = Join-Path (Split-Path -Parent $EnvFile) "service.log" }
$relayDir = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $relayDir

function Write-ServiceLog([string]$Message) {
    $line = "{0} {1}" -f (Get-Date).ToUniversalTime().ToString("o"), $Message
    Add-Content -LiteralPath $ServiceLog -Value $line -Encoding utf8
}

function Limit-ServiceLog {
    if ((Test-Path -LiteralPath $ServiceLog) -and ((Get-Item -LiteralPath $ServiceLog).Length -gt 5MB)) {
        Move-Item -LiteralPath $ServiceLog -Destination "$ServiceLog.1" -Force
    }
}

$delaySeconds = 2
while ($true) {
    Limit-ServiceLog
    Write-ServiceLog "starting the relay"
    $started = Get-Date
    # Standard output repeats relay.log, so only standard error is kept.
    & $Node "--env-file=$EnvFile" "src/nodeHost/bin.ts" "serve" 2>&1 | ForEach-Object {
        if ($_ -is [System.Management.Automation.ErrorRecord]) { Write-ServiceLog $_.ToString() }
    }
    $code = $LASTEXITCODE
    if ($code -eq 0) {
        Write-ServiceLog "the relay stopped cleanly"
        exit 0
    }
    # A relay that ran for a while failed for a new reason, so the wait starts short again.
    if (((Get-Date) - $started).TotalMinutes -ge 5) { $delaySeconds = 2 }
    Write-ServiceLog "the relay exited with code $code; starting it again in $delaySeconds seconds"
    Start-Sleep -Seconds $delaySeconds
    $delaySeconds = [Math]::Min($delaySeconds * 2, 60)
}
