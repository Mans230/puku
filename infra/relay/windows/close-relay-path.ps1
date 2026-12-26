# Closes one folder or file of the relay to every account but SYSTEM, Administrators and the
# relay's account. test-relay-access.ps1 prints the exact call for each problem it finds. Read
# what -Path names before running it: a folder's new access also applies to what is inside.
#
#   powershell -File close-relay-path.ps1 -Path C:\ProgramData\UpComputerRelay -Account relay-svc -RelayAccess Read
#Requires -RunAsAdministrator
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Path,
    # The account the relay runs as, by name or SID.
    [Parameter(Mandatory = $true)][string]$Account,
    # Read for the settings file and its folder, Change for the data folder.
    [Parameter(Mandatory = $true)][ValidateSet("Read", "Change")][string]$RelayAccess
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "relay-paths.ps1")
Set-RelayPathAccess (Resolve-Path -LiteralPath $Path).Path $Account $RelayAccess
icacls $Path
