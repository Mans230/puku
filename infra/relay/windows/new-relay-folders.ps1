# Creates the relay's settings folder and data folder, closed before anything is put in them.
# Run it once from an elevated PowerShell, before the settings file exists.
#
#   <folder>          SYSTEM and Administrators: full. The relay's account: read only.
#   <folder>\data     SYSTEM and Administrators: full. The relay's account: read and change.
#
# The settings file goes into <folder> afterwards and inherits its access. It refuses a folder
# that already has files in it: close such a folder with the commands test-relay-access.ps1 prints.
#
#   powershell -File new-relay-folders.ps1 -User relay-svc
#Requires -RunAsAdministrator
[CmdletBinding()]
param(
    # The standard account the relay runs as.
    [Parameter(Mandatory = $true)][string]$User,
    [string]$Folder = (Join-Path $env:ProgramData "UpComputerRelay")
)

$ErrorActionPreference = "Stop"

. (Join-Path $PSScriptRoot "relay-paths.ps1")
$data = Join-Path $Folder "data"
if ((Test-Path -LiteralPath $Folder) -and @(Get-ChildItem -LiteralPath $Folder -Force).Count -gt 0) {
    throw "'$Folder' already has files in it. Choose an empty folder, or close this one with the commands test-relay-access.ps1 prints."
}

New-Item -ItemType Directory -Path $Folder -Force | Out-Null
Set-RelayPathAccess $Folder $User "Read"
New-Item -ItemType Directory -Path $data -Force | Out-Null
Set-RelayPathAccess $data $User "Change"

# The effective access, checked the way the relay checks it at every start.
$probe = Join-Path $Folder "relay.env"
New-Item -ItemType File -Path $probe | Out-Null
try {
    & (Join-Path $PSScriptRoot "test-relay-access.ps1") -Account $User -SettingsFile $probe -DataDir $data
    if ($LASTEXITCODE -ne 0) { throw "The new folders did not pass the access check." }
} finally {
    Remove-Item -LiteralPath $probe -Force
}
icacls $Folder
icacls $data
Write-Output "Closed. Now copy relay.env.example to $probe and fill it in."
