# Registers a scheduled task that runs the relay when Windows starts, without anyone signed in.
# Run it once from an elevated PowerShell. Before it registers the task it creates the relay's
# data folders and restricts them to the relay's account, SYSTEM and Administrators. It changes
# nothing else: no firewall rule, no proxy setting, no DNS record.
#
#   powershell -File install-startup-task.ps1 -EnvFile C:\ProgramData\UpComputerRelay\relay.env -User relay-svc
#
# Remove the task again with: Unregister-ScheduledTask -TaskName UpComputerRelay
#Requires -RunAsAdministrator
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter(Mandatory = $true)][string]$EnvFile,
    # The account the relay runs as. Use a standard account that is not an administrator. It needs
    # the "Log on as a batch job" right, read access to this checkout and to Node, and write
    # access to the data folder and the folder holding the settings file. The settings file must
    # name the same account in RELAY_WINDOWS_ACCOUNT.
    [Parameter(Mandatory = $true)][string]$User,
    [string]$TaskName = "UpComputerRelay",
    [string]$Node = ""
)

$ErrorActionPreference = "Stop"

$EnvFile = (Resolve-Path -LiteralPath $EnvFile).Path
if ($Node -eq "") { $Node = (Get-Command node -ErrorAction Stop).Source }
$runner = Join-Path $PSScriptRoot "run-relay.ps1"
$relayDir = Split-Path -Parent $PSScriptRoot

function Resolve-AccountSid([string]$Name) {
    if ($Name -match '^S-1-') { return $Name }
    (New-Object System.Security.Principal.NTAccount($Name)).Translate([System.Security.Principal.SecurityIdentifier]).Value
}

# The relay keeps its data open to the account named in the settings file. If that were not the
# account this task runs as, the relay could not open its own data.
$setting = Select-String -LiteralPath $EnvFile -Pattern '^\s*RELAY_WINDOWS_ACCOUNT\s*=\s*(.+?)\s*$' | Select-Object -Last 1
if ($null -eq $setting) { throw "Add RELAY_WINDOWS_ACCOUNT=$User to $EnvFile first." }
$named = $setting.Matches[0].Groups[1].Value.Trim('"', "'")
if ((Resolve-AccountSid $named) -ne (Resolve-AccountSid $User)) {
    throw "RELAY_WINDOWS_ACCOUNT in $EnvFile is '$named', which is not the account '$User' given here."
}

$arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -EnvFile "{1}" -Node "{2}"' -f $runner, $EnvFile, $Node
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arguments -WorkingDirectory $relayDir
$trigger = New-ScheduledTaskTrigger -AtStartup
# S4U keeps no password with the task. The relay only needs local files and outbound HTTPS.
$principal = New-ScheduledTaskPrincipal -UserId $User -LogonType S4U -RunLevel Limited
# run-relay.ps1 restarts the relay itself. These settings cover the script itself failing.
$settings = New-ScheduledTaskSettingsSet `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries

if ($PSCmdlet.ShouldProcess($TaskName, "Restrict the data folders and register the relay startup task for $User")) {
    # Before the first start, so the keys and the database are never written into an open folder.
    Push-Location -LiteralPath $relayDir
    try {
        & $Node "--env-file=$EnvFile" "src/nodeHost/bin.ts" "secure"
        if ($LASTEXITCODE -ne 0) { throw "The data folders could not be restricted. Nothing was registered." }
    } finally {
        Pop-Location
    }
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
        -Description "Runs the UpComputer Connect relay on loopback behind the reverse proxy." | Out-Null
    Write-Output "Registered the task $TaskName. It starts with Windows. Start it now with: Start-ScheduledTask -TaskName $TaskName"
}
