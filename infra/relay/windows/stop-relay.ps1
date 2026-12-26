# Asks the running relay to finish its requests and exit. run-relay.ps1 then ends as well, so the
# startup task shows as finished. Start it again with: Start-ScheduledTask -TaskName UpComputerRelay
#
#   powershell -File stop-relay.ps1 -EnvFile C:\ProgramData\UpComputerRelay\relay.env
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$EnvFile,
    [string]$Node = "node"
)

$EnvFile = (Resolve-Path -LiteralPath $EnvFile).Path
Set-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
& $Node "--env-file=$EnvFile" "src/nodeHost/bin.ts" "stop"
exit $LASTEXITCODE
