# Asks the running relay to finish its requests and exit. run-relay.ps1 then ends as well, so the
# startup task shows as finished. Start it again with: Start-ScheduledTask -TaskName UpComputerRelay
#
#   powershell -File stop-relay.ps1 -EnvFile C:\ProgramData\UpComputerRelay\relay.env
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$EnvFile,
    [string]$Node = ""
)

$EnvFile = (Resolve-Path -LiteralPath $EnvFile).Path
$relayDir = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "relay-paths.ps1")
if ($Node -eq "") { $Node = Get-RelayNode $relayDir }
Set-Location -LiteralPath $relayDir
& $Node "--env-file=$EnvFile" "src/nodeHost/bin.ts" "stop"
exit $LASTEXITCODE
