# Checks who can reach the relay's files and prints one line for each problem, with the command
# that fixes it. Exit code 0 means no problem, 1 means at least one. It changes nothing.
#
# The relay runs this at every start and refuses to start on a problem. The `check` command and
# install-startup-task.ps1 run it too.
#
#   powershell -File test-relay-access.ps1 -Account relay-svc -SettingsFile C:\ProgramData\UpComputerRelay\relay.env -DataDir C:\ProgramData\UpComputerRelay\data
[CmdletBinding()]
param(
    # The account the relay runs as, by name or SID. Empty: the account running this script.
    [string]$Account = "",
    # Holds the Clerk key and the Cloudflare token. It and its folder may be read by the relay's
    # account, and changed only by SYSTEM and Administrators.
    [string]$SettingsFile = "",
    # May be read and changed by the relay's account, SYSTEM and Administrators, and nobody else.
    [string]$DataDir = "",
    # The folder holding the relay's code, and Node. Only SYSTEM and Administrators may change them.
    [string]$CodeRoot = "",
    [string]$NodeExe = "",
    # Also check every file and folder below -CodeRoot. Takes a minute on a full copy.
    [switch]$Deep
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$system = "S-1-5-18"
$administrators = "S-1-5-32-544"
$trustedInstaller = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
$trusted = @($system, $administrators, $trustedInstaller)
# Placeholders that stand for whoever creates a file later. The owner check covers them.
$placeholders = @("S-1-3-0", "S-1-3-1")
# Write data, append, write attributes, delete, change permissions, take ownership, and the
# generic rights that include them.
$changeRights = 0x000D0156 -bor 0x10000000 -bor 0x40000000

function Resolve-Sid([string]$Name) {
    if ($Name -match '^S-1-') { return $Name }
    (New-Object System.Security.Principal.NTAccount($Name)).Translate([System.Security.Principal.SecurityIdentifier]).Value
}

function Get-AccountName([string]$Sid) {
    try {
        (New-Object System.Security.Principal.SecurityIdentifier($Sid)).Translate([System.Security.Principal.NTAccount]).Value
    } catch {
        $Sid
    }
}

# A short name such as PROGRA~1 as its long name, so two spellings of one folder compare equal.
function Get-LongPath([string]$Path) {
    if ($Path -notmatch '~') { return $Path }
    $root = [System.IO.Path]::GetPathRoot($Path)
    $long = $root
    foreach ($part in $Path.Substring($root.Length).Split('\', [System.StringSplitOptions]::RemoveEmptyEntries)) {
        $found = @(if ([System.IO.Directory]::Exists($long)) { [System.IO.Directory]::GetFileSystemEntries($long, $part) })
        $long = if ($found.Count -eq 1) { $found[0] } else { Join-Path $long $part }
    }
    $long
}

$relay = if ($Account -eq "") { [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value } else { Resolve-Sid $Account }
$problems = New-Object System.Collections.Generic.List[string]

function Get-Access([string]$Path) {
    # The direct calls are several times faster, which matters for -Deep. PowerShell 7 lacks them.
    $acl = if ($PSVersionTable.PSEdition -eq "Core") {
        Get-Acl -LiteralPath $Path
    } elseif ([System.IO.Directory]::Exists($Path)) {
        [System.IO.Directory]::GetAccessControl($Path, "Access, Owner")
    } else {
        [System.IO.File]::GetAccessControl($Path, "Access, Owner")
    }
    $sid = [System.Security.Principal.SecurityIdentifier]
    [pscustomobject]@{
        Owner = $acl.GetOwner($sid).Value
        Rules = @($acl.GetAccessRules($true, $true, $sid) | Where-Object {
                $_.AccessControlType -eq "Allow" -and $placeholders -notcontains $_.IdentityReference.Value
            })
    }
}

function Get-FixCommand([string]$Path, [string]$RelayAccess) {
    $script = Join-Path $PSScriptRoot "close-relay-path.ps1"
    "powershell -ExecutionPolicy Bypass -File `"$script`" -Path `"$Path`" -Account $relay -RelayAccess $RelayAccess"
}

# For secrets: nobody but the relay's account, SYSTEM and Administrators may have any access.
function Test-Private([string]$Path, [string]$What, [bool]$RelayMayChange) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $access = Get-Access $Path
    $allowedOwners = if ($RelayMayChange) { $trusted + $relay } else { $trusted }
    $others = @($access.Rules | ForEach-Object { $_.IdentityReference.Value } | Where-Object { $trusted -notcontains $_ -and $_ -ne $relay } | Select-Object -Unique)
    $relayChanges = @($access.Rules | Where-Object { $_.IdentityReference.Value -eq $relay -and (([int]$_.FileSystemRights) -band $changeRights) -ne 0 })
    $reasons = @()
    if ($allowedOwners -notcontains $access.Owner) { $reasons += "it is owned by $(Get-AccountName $access.Owner)" }
    if ($others.Count -gt 0) { $reasons += "it is open to " + (($others | ForEach-Object { Get-AccountName $_ }) -join ", ") }
    if (-not $RelayMayChange -and $relayChanges.Count -gt 0) { $reasons += "the relay's account can change it" }
    if ($reasons.Count -eq 0) { return }
    $access = if ($RelayMayChange) { "Change" } else { "Read" }
    $problems.Add("$What '$Path': " + ($reasons -join ", ") + ". Fix from an elevated terminal: " + (Get-FixCommand $Path $access))
}

# For code: anyone may read it, only SYSTEM and Administrators may change it.
function Test-ReadOnly([string]$Path, [string]$What) {
    $access = Get-Access $Path
    $writers = @($access.Rules | Where-Object { $trusted -notcontains $_.IdentityReference.Value -and (([int]$_.FileSystemRights) -band $changeRights) -ne 0 } | ForEach-Object { $_.IdentityReference.Value } | Select-Object -Unique)
    $reasons = @()
    if ($trusted -notcontains $access.Owner) { $reasons += "it is owned by $(Get-AccountName $access.Owner)" }
    if ($writers.Count -gt 0) { $reasons += "it can be changed by " + (($writers | ForEach-Object { Get-AccountName $_ }) -join ", ") }
    if ($reasons.Count -eq 0) { return $true }
    $problems.Add("$What '$Path': " + ($reasons -join ", ") + ". Run the relay from a copy only administrators can change: see make-relay-copy.ts in the guide.")
    $false
}

if ($SettingsFile -ne "" -and (Test-Path -LiteralPath $SettingsFile)) {
    $SettingsFile = (Resolve-Path -LiteralPath $SettingsFile).Path
    Test-Private (Split-Path -Parent $SettingsFile) "The settings folder" $false
    Test-Private $SettingsFile "The settings file" $false
}
if ($DataDir -ne "") { Test-Private $DataDir "The data folder" $true }
# The folder above counts too: whoever can change it can swap what is inside for something else.
if ($NodeExe -ne "" -and (Test-Path -LiteralPath $NodeExe)) {
    if (Test-ReadOnly $NodeExe "Node") { [void](Test-ReadOnly (Split-Path -Parent $NodeExe) "Node's folder") }
}
if ($CodeRoot -ne "" -and (Test-Path -LiteralPath $CodeRoot)) {
    $CodeRoot = Get-LongPath (Resolve-Path -LiteralPath $CodeRoot).Path
    $sound = Test-ReadOnly $CodeRoot "The relay's code folder"
    $above = Split-Path -Parent $CodeRoot
    if ($sound -and $above) { $sound = Test-ReadOnly $above "The folder that holds the relay's code" }
    if ($sound -and $Deep) {
        # Links are not followed: one that leaves the folder is a problem, one inside is walked anyway.
        # The \\?\ form lifts the 260 character limit, which package folders pass.
        $long = "\\?\"
        $pending = New-Object System.Collections.Generic.Stack[string]
        $pending.Push($long + $CodeRoot)
        while ($pending.Count -gt 0 -and $problems.Count -lt 20) {
            foreach ($entry in [System.IO.Directory]::EnumerateFileSystemEntries($pending.Pop())) {
                $shown = $entry.Substring($long.Length)
                try {
                    $attributes = [System.IO.File]::GetAttributes($entry)
                    $access = Get-Access $entry
                    if ($trusted -notcontains $access.Owner -or @($access.Rules | Where-Object { $trusted -notcontains $_.IdentityReference.Value -and (([int]$_.FileSystemRights) -band $changeRights) -ne 0 }).Count -gt 0) {
                        [void](Test-ReadOnly $shown "A file of the relay's code")
                    }
                    if (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                        $target = [string]((Get-Item -LiteralPath $shown -Force).Target | Select-Object -First 1)
                        if (-not (Get-LongPath $target).StartsWith($CodeRoot + "\", [System.StringComparison]::OrdinalIgnoreCase)) {
                            $problems.Add("A link in the relay's code '$shown' points outside it, to '$target'. Make the copy again with make-relay-copy.ts.")
                        }
                    } elseif (($attributes -band [System.IO.FileAttributes]::Directory) -ne 0) {
                        $pending.Push($entry)
                    }
                } catch {
                    $problems.Add("A file of the relay's code '$shown' could not be checked: $($_.Exception.Message)")
                }
            }
        }
    }
}

foreach ($problem in $problems) { [Console]::Out.WriteLine($problem) }
if ($problems.Count -gt 0) { exit 1 }
exit 0
