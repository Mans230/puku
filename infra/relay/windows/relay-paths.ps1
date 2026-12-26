# Shared by the relay's scripts. Dot-source it: . (Join-Path $PSScriptRoot "relay-paths.ps1")

# Reads one setting from the settings file without loading the file into a process.
function Get-RelaySetting([string]$EnvFile, [string]$Name) {
    $line = Select-String -LiteralPath $EnvFile -Pattern "^\s*$([regex]::Escape($Name))\s*=\s*(.+?)\s*$" | Select-Object -Last 1
    if ($null -eq $line) { throw "Add $Name to $EnvFile first." }
    $line.Matches[0].Groups[1].Value.Trim('"', "'")
}

# make-relay-copy.ts puts Node beside the code, so the relay runs the version it was proven with.
function Get-RelayNode([string]$RelayDir) {
    $copied = Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $RelayDir))) "node\node.exe"
    if (Test-Path -LiteralPath $copied) { return $copied }
    (Get-Command node -ErrorAction Stop).Source
}

# The folder make-relay-copy.ts made, or the checkout: everything the relay loads code from.
function Get-RelayCodeRoot([string]$RelayDir) {
    Split-Path -Parent (Split-Path -Parent $RelayDir)
}

function Resolve-RelayAccountSid([string]$Name) {
    if ($Name -match '^S-1-') { return $Name }
    (New-Object System.Security.Principal.NTAccount($Name)).Translate([System.Security.Principal.SecurityIdentifier]).Value
}

# Replaces the whole access list of a folder or file in one call, so there is no moment with a
# wider one: SYSTEM and Administrators get full access, the relay's account reads ("Read") or
# reads and changes ("Change"), nobody else gets anything, and Administrators own it.
function Set-RelayPathAccess([string]$Path, [string]$Account, [string]$RelayAccess) {
    $sid = Resolve-RelayAccountSid $Account
    # 0x1200a9 is read and run, 0x1301bf is read and change.
    $rights = if ($RelayAccess -eq "Change") { "0x1301bf" } else { "0x1200a9" }
    if (Test-Path -LiteralPath $Path -PathType Container) {
        $acl = New-Object System.Security.AccessControl.DirectorySecurity
        $acl.SetSecurityDescriptorSddlForm("O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;$rights;;;$sid)")
        [System.IO.Directory]::SetAccessControl($Path, $acl)
    } else {
        $acl = New-Object System.Security.AccessControl.FileSecurity
        $acl.SetSecurityDescriptorSddlForm("O:BAD:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;$rights;;;$sid)")
        [System.IO.File]::SetAccessControl($Path, $acl)
    }
}
