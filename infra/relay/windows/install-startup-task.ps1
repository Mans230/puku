# Registers a scheduled task that runs the relay when Windows starts, without anyone signed in.
# Run it once from an elevated PowerShell, from the copy make-relay-copy.ts made. It changes no
# firewall rule, proxy setting or DNS record.
#
# Before it loads the settings file into any program it checks that the relay's account cannot
# change that file, its folder, the relay's code or Node: this script runs as an administrator,
# so a file that account could change would let it run commands as one.
#
#   powershell -File install-startup-task.ps1 -EnvFile C:\ProgramData\UpComputerRelay\relay.env -User relay-svc
#
# Remove the task again with: Unregister-ScheduledTask -TaskName UpComputerRelay
#Requires -RunAsAdministrator
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter(Mandatory = $true)][string]$EnvFile,
    # The account the relay runs as. Use a standard account that is not an administrator. It needs
    # the "Log on as a batch job" right. The settings file must name the same account in
    # RELAY_WINDOWS_ACCOUNT.
    [Parameter(Mandatory = $true)][string]$User,
    [string]$TaskName = "UpComputerRelay",
    [string]$Node = "",
    # The account's password. Windows may refuse a task without one for another account. Task
    # Scheduler keeps it, readable only to the system.
    [System.Security.SecureString]$Password
)

$ErrorActionPreference = "Stop"

$EnvFile = (Resolve-Path -LiteralPath $EnvFile).Path
$relayDir = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "relay-paths.ps1")
if ($Node -eq "") { $Node = Get-RelayNode $relayDir }
$runner = Join-Path $PSScriptRoot "run-relay.ps1"

# The relay keeps its data open to the account named in the settings file. If that were not the
# account this task runs as, the relay could not open its own data.
$named = Get-RelaySetting $EnvFile "RELAY_WINDOWS_ACCOUNT"
if ((Resolve-RelayAccountSid $named) -ne (Resolve-RelayAccountSid $User)) {
    throw "RELAY_WINDOWS_ACCOUNT in $EnvFile is '$named', which is not the account '$User' given here."
}
$administrators = New-Object System.Security.Principal.SecurityIdentifier("S-1-5-32-544")
$members = @(Get-LocalGroupMember -SID $administrators -ErrorAction SilentlyContinue | ForEach-Object { $_.SID.Value })
if ($members -contains (Resolve-RelayAccountSid $User)) {
    throw "'$User' is an administrator. Run the relay as a standard account."
}

# Nothing below this line runs unless the relay's account is unable to change what it loads.
& (Join-Path $PSScriptRoot "test-relay-access.ps1") -Account $User -SettingsFile $EnvFile `
    -DataDir (Get-RelaySetting $EnvFile "RELAY_DATA_DIR") -CodeRoot (Get-RelayCodeRoot $relayDir) -NodeExe $Node -Deep
if ($LASTEXITCODE -ne 0) { throw "Fix the access problems above first. Nothing was registered." }

$arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -EnvFile "{1}" -Node "{2}"' -f $runner, $EnvFile, $Node
# The full path, so a `powershell.exe` planted elsewhere on the search path is never the one that runs.
$shell = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
$action = New-ScheduledTaskAction -Execute $shell -Argument $arguments -WorkingDirectory $relayDir
$trigger = New-ScheduledTaskTrigger -AtStartup
# S4U keeps no password with the task. The relay only needs local files and outbound HTTPS.
$identity = if ($Password) {
    @{ User = $User; Password = (New-Object System.Net.NetworkCredential("", $Password)).Password; RunLevel = "Limited" }
} else {
    @{ Principal = New-ScheduledTaskPrincipal -UserId $User -LogonType S4U -RunLevel Limited }
}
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
    Push-Location -LiteralPath $relayDir
    try {
        # Before the first start, so the keys and the database are never written into an open folder.
        & $Node "--env-file=$EnvFile" "src/nodeHost/bin.ts" "secure"
        if ($LASTEXITCODE -ne 0) { throw "The data folders could not be restricted. Nothing was registered." }
        # Reads every setting and repeats the access check as the relay itself will at each start.
        & $Node "--env-file=$EnvFile" "src/nodeHost/bin.ts" "check"
        if ($LASTEXITCODE -ne 0) { throw "The settings did not pass the check. Nothing was registered." }
    } finally {
        Pop-Location
    }
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger @identity -Settings $settings `
        -Description "Runs the UpComputer Connect relay on loopback behind the reverse proxy." -ErrorAction Stop | Out-Null
    Write-Output "Registered the task $TaskName. It starts with Windows. Start it now with: Start-ScheduledTask -TaskName $TaskName"
}
