# Runs the relay and starts it again when it fails. A clean stop (exit code 0, asked for with
# stop-relay.ps1) ends this script too. The startup task runs this script. It can also be run by
# hand in a terminal to try a configuration.
#
#   powershell -File run-relay.ps1 -EnvFile C:\ProgramData\UpComputerRelay\relay.env
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$EnvFile,
    [string]$Node = "",
    # This script's own notes and anything Node writes to standard error, such as why a start
    # failed. Default: logs\service.log in the data folder, beside the relay's own relay.log.
    [string]$ServiceLog = ""
)

# Standard error from a native program must not stop this script (Windows PowerShell 5.1).
$ErrorActionPreference = "Continue"

$EnvFile = (Resolve-Path -LiteralPath $EnvFile).Path
$relayDir = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "relay-paths.ps1")
if ($Node -eq "") { $Node = Get-RelayNode $relayDir }
if ($ServiceLog -eq "") {
    $ServiceLog = Join-Path (Join-Path (Get-RelaySetting $EnvFile "RELAY_DATA_DIR") "logs") "service.log"
}
Set-Location -LiteralPath $relayDir

# The same shapes the relay removes from its own log: a crash message can quote a token.
function Remove-Secrets([string]$Text) {
    $Text = $Text -replace 'eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*', '[redacted-jwt]'
    $Text = $Text -replace '(?i)\b(Bearer|DPoP|Basic)\s+[A-Za-z0-9._~+/=-]{8,}', '$1 [redacted]'
    $Text = $Text -replace '\b(sk|pk|whsec)_(live|test)?_?[A-Za-z0-9+/=_-]{8,}', '[redacted-key]'
    $Text = $Text -replace '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}', '[redacted-email]'
    $Text = $Text -replace '(?i)((?:token|secret|signature|hook[-_]?id|password|credential|authorization|cookie|api_?key)[A-Za-z0-9_.-]*"?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|[^\s",}]+)', '$1[redacted]'
    $Text = $Text -replace '(/(?:hooks/[A-Za-z0-9_-]+|bot-hooks))/[^\s"?]+', '$1/[redacted]'
    $Text -replace '((?:https?://|/)[^\s"''?#\\]*)\?[^\s"''\\]+', '$1?[redacted]'
}

function Write-ServiceLog([string]$Message) {
    $folder = Split-Path -Parent $ServiceLog
    if (-not (Test-Path -LiteralPath $folder)) { New-Item -ItemType Directory -Path $folder -Force | Out-Null }
    $line = "{0} {1}" -f (Get-Date).ToUniversalTime().ToString("o"), (Remove-Secrets $Message)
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
