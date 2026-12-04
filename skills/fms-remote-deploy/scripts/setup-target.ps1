<#
.SYNOPSIS
    Configure or inspect per-machine remote deployment targets and Windows DPAPI credentials for fms-remote-deploy.
.DESCRIPTION
    Stores target profiles in %LOCALAPPDATA%\fms-remote-deploy\targets.json and Windows DPAPI-encrypted
    PSCredential XML files in %LOCALAPPDATA%\fms-remote-deploy\creds\<target>.cred.xml.
    Zero plaintext passwords or server IPs are written into the skill directory.
#>
[CmdletBinding()]
param(
    [string]$Name = '',
    [string]$HostIp = '',
    [int]$Port = 30030,
    [string]$ContextPath = '/fms',
    [string]$AppRoot = '',
    [string]$FmscatDir = '',
    [string]$AppDir = '',
    [string]$BakRoot = '',
    [string]$StagingRoot = '',
    [string]$JarExe = '',
    [string]$ShutdownBat = '',
    [string]$StartBat = '',
    [string]$ProcessMatchRegex = '',
    [string]$LauncherMatchRegex = '',
    [string]$ServiceFlagRegex = '',
    [string[]]$ForbiddenPatterns = @(),
    [int[]]$VerifyUntouchedPorts = @(),
    [string]$VersionRelPath = 'WEB-INF\classes\version\project-version.md',
    [string]$DefaultWarSearchDir = '',
    [int]$KeepBackups = 5,
    [bool]$RequireProtectedWar = $true,
    [string]$Username = '',
    [string]$ReuseCredPath = '',
    [string]$ConfigRoot = (Join-Path $env:LOCALAPPDATA 'fms-remote-deploy'),
    [switch]$SetDefault,
    [switch]$List,
    [string]$Show = '',
    [string]$Remove = '',
    [switch]$TestConnection
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$TargetsFile = Join-Path $ConfigRoot 'targets.json'
$CredsDir    = Join-Path $ConfigRoot 'creds'

function Load-Registry([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) {
        return [ordered]@{
            schemaVersion = 1
            defaultTarget = ''
            targets       = [ordered]@{}
        }
    }
    $raw = Get-Content -LiteralPath $Path -Encoding UTF8 -Raw
    if ([string]::IsNullOrWhiteSpace($raw)) {
        return [ordered]@{
            schemaVersion = 1
            defaultTarget = ''
            targets       = [ordered]@{}
        }
    }
    $parsed = $raw | ConvertFrom-Json
    $targetsMap = [ordered]@{}
    if ($parsed.targets) {
        foreach ($prop in $parsed.targets.PSObject.Properties) {
            $targetsMap[$prop.Name] = $prop.Value
        }
    }
    return [ordered]@{
        schemaVersion = if ($parsed.PSObject.Properties['schemaVersion']) { [int]$parsed.schemaVersion } else { 1 }
        defaultTarget = if ($parsed.PSObject.Properties['defaultTarget']) { [string]$parsed.defaultTarget } else { '' }
        targets       = $targetsMap
    }
}

function Save-Registry([string]$Path, $Reg) {
    $parent = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $json = $Reg | ConvertTo-Json -Depth 8
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $json + "`r`n", $utf8NoBom)
}

function Read-WithDefault([string]$Prompt, [string]$DefaultVal) {
    $label = if ([string]::IsNullOrWhiteSpace($DefaultVal)) { $Prompt } else { ('{0} [{1}]' -f $Prompt, $DefaultVal) }
    $ans = Read-Host $label
    if ([string]::IsNullOrWhiteSpace($ans)) { return $DefaultVal }
    return $ans.Trim()
}

$reg = Load-Registry $TargetsFile

if ($List) {
    $items = @()
    foreach ($k in $reg.targets.Keys) {
        $t = $reg.targets[$k]
        $hasCred = Test-Path -LiteralPath ([string]$t.credPath)
        $items += [pscustomobject]@{
            name                = $k
            isDefault           = ($reg.defaultTarget -eq $k)
            host                = $t.host
            port                = $t.port
            contextPath         = $t.contextPath
            appDir              = $t.appDir
            requireProtectedWar = $t.requireProtectedWar
            credReady           = $hasCred
        }
    }
    [pscustomobject]@{
        ok            = $true
        configRoot    = $ConfigRoot
        defaultTarget = $reg.defaultTarget
        count         = $items.Count
        targets       = $items
    } | ConvertTo-Json -Depth 5
    return
}

if (-not [string]::IsNullOrWhiteSpace($Show)) {
    if (-not $reg.targets.Contains($Show)) {
        throw ('Target not found: {0}' -f $Show)
    }
    $t = $reg.targets[$Show]
    [pscustomobject]@{
        ok        = $true
        name      = $Show
        isDefault = ($reg.defaultTarget -eq $Show)
        credReady = (Test-Path -LiteralPath ([string]$t.credPath))
        profile   = $t
    } | ConvertTo-Json -Depth 6
    return
}

if (-not [string]::IsNullOrWhiteSpace($Remove)) {
    if (-not $reg.targets.Contains($Remove)) {
        throw ('Target not found: {0}' -f $Remove)
    }
    $credFile = [string]$reg.targets[$Remove].credPath
    $reg.targets.Remove($Remove)
    if ($reg.defaultTarget -eq $Remove) {
        $reg.defaultTarget = if ($reg.targets.Count -gt 0) { @($reg.targets.Keys)[0] } else { '' }
    }
    Save-Registry $TargetsFile $reg
    if ($credFile -and (Test-Path -LiteralPath $credFile)) {
        Remove-Item -LiteralPath $credFile -Force -ErrorAction SilentlyContinue
    }
    [pscustomobject]@{
        ok            = $true
        removed       = $Remove
        defaultTarget = $reg.defaultTarget
    } | ConvertTo-Json -Depth 4
    return
}

# Create or update target profile
if ([string]::IsNullOrWhiteSpace($Name)) {
    $Name = Read-WithDefault 'Target alias (e.g. 74-fms)' 'fms-test'
}
if ($Name -notmatch '^[a-zA-Z0-9._-]+$') {
    throw ('Invalid target alias (use letters, digits, ., _, -): {0}' -f $Name)
}
if ([string]::IsNullOrWhiteSpace($HostIp)) {
    $HostIp = Read-WithDefault 'Remote Windows host/IP' ''
}
if ([string]::IsNullOrWhiteSpace($HostIp)) {
    throw 'HostIp is required.'
}
if ([string]::IsNullOrWhiteSpace($AppRoot)) {
    $AppRoot = Read-WithDefault 'Remote FMS root dir' 'D:\master\launcher\fms'
}
$AppRoot = $AppRoot.TrimEnd('\')
if ($AppRoot -notmatch '^[A-Za-z]:\\') {
    throw ('AppRoot must be an absolute Windows drive path (e.g. D:\master\launcher\fms): {0}' -f $AppRoot)
}

if ([string]::IsNullOrWhiteSpace($FmscatDir))   { $FmscatDir   = Join-Path $AppRoot 'fmscat' }
if ([string]::IsNullOrWhiteSpace($AppDir))      { $AppDir      = Join-Path $FmscatDir 'fms' }
if ([string]::IsNullOrWhiteSpace($BakRoot))     { $BakRoot     = Join-Path $AppRoot 'bak' }
if ([string]::IsNullOrWhiteSpace($StagingRoot)) { $StagingRoot = Join-Path $AppRoot 'deploy_staging' }
if ([string]::IsNullOrWhiteSpace($JarExe))      { $JarExe      = Join-Path $FmscatDir 'jdk17\bin\jar.exe' }
if ([string]::IsNullOrWhiteSpace($ShutdownBat)) { $ShutdownBat = Join-Path $FmscatDir 'cat\bin\shutdown.bat' }
if ([string]::IsNullOrWhiteSpace($StartBat))    { $StartBat    = Join-Path $FmscatDir 'cat-console-run.bat' }

if ([string]::IsNullOrWhiteSpace($ProcessMatchRegex)) {
    $ProcessMatchRegex = [regex]::Escape($FmscatDir)
}
if ([string]::IsNullOrWhiteSpace($LauncherMatchRegex)) {
    $LauncherMatchRegex = [regex]::Escape($StartBat)
}
if ($ForbiddenPatterns.Count -eq 0) {
    $ForbiddenPatterns = @('wcs', '30010')
}
if (-not $ContextPath.StartsWith('/')) {
    $ContextPath = '/' + $ContextPath
}
$ContextPath = $ContextPath.TrimEnd('/')

if (-not (Test-Path -LiteralPath $CredsDir)) {
    New-Item -ItemType Directory -Path $CredsDir -Force | Out-Null
}
$credPath = Join-Path $CredsDir ('{0}.cred.xml' -f $Name)

if (-not [string]::IsNullOrWhiteSpace($ReuseCredPath)) {
    if (-not (Test-Path -LiteralPath $ReuseCredPath)) {
        throw ('ReuseCredPath not found: {0}' -f $ReuseCredPath)
    }
    $existingCred = Import-Clixml -Path $ReuseCredPath
    $existingCred | Export-Clixml -Path $credPath
    Write-Host ('[SETUP] Reused existing DPAPI credential -> {0}' -f $credPath)
} elseif (-not (Test-Path -LiteralPath $credPath) -or -not [string]::IsNullOrWhiteSpace($Username)) {
    if ([string]::IsNullOrWhiteSpace($Username)) {
        $Username = Read-WithDefault 'Remote Windows username (e.g. HOSTNAME\user or user)' ''
    }
    if ([string]::IsNullOrWhiteSpace($Username)) {
        throw 'Username is required to store DPAPI credentials.'
    }
    $secPwd = Read-Host ('Enter password for {0} (hidden)' -f $Username) -AsSecureString
    $credObj = New-Object System.Management.Automation.PSCredential($Username, $secPwd)
    $credObj | Export-Clixml -Path $credPath
    Write-Host ('[SETUP] Encrypted DPAPI credential saved -> {0}' -f $credPath)
} else {
    Write-Host ('[SETUP] Keeping existing DPAPI credential -> {0}' -f $credPath)
}

$profile = [ordered]@{
    host                 = $HostIp
    port                 = $Port
    contextPath          = $ContextPath
    appRoot              = $AppRoot
    fmscatDir            = $FmscatDir
    appDir               = $AppDir
    bakRoot              = $BakRoot
    stagingRoot          = $StagingRoot
    jarExe               = $JarExe
    shutdownBat          = $ShutdownBat
    startBat             = $StartBat
    processMatchRegex    = $ProcessMatchRegex
    launcherMatchRegex   = $LauncherMatchRegex
    serviceFlagRegex     = $ServiceFlagRegex
    forbiddenPatterns    = @($ForbiddenPatterns)
    verifyUntouchedPorts = @($VerifyUntouchedPorts)
    versionRelPath       = $VersionRelPath
    defaultWarSearchDir  = $DefaultWarSearchDir
    keepBackups          = $KeepBackups
    requireProtectedWar  = $RequireProtectedWar
    credPath             = $credPath
    updatedAt            = (Get-Date).ToString('yyyy-MM-ddTHH:mm:ssK')
}

$reg.targets[$Name] = $profile
if ($SetDefault -or [string]::IsNullOrWhiteSpace($reg.defaultTarget)) {
    $reg.defaultTarget = $Name
}
Save-Registry $TargetsFile $reg

$connResult = $null
if ($TestConnection) {
    $deployScript = Join-Path $PSScriptRoot 'deploy-war.ps1'
    Write-Host ('[SETUP] Running -DryRun connectivity check for target "{0}"...' -f $Name)
    $connResult = & $deployScript -Target $Name -ConfigRoot $ConfigRoot -DryRun
}

[pscustomobject]@{
    ok            = $true
    action        = 'configured'
    target        = $Name
    isDefault     = ($reg.defaultTarget -eq $Name)
    targetsFile   = $TargetsFile
    credPath      = $credPath
    host          = $HostIp
    port          = $Port
    appDir        = $AppDir
    testConnected = [bool]$TestConnection
} | ConvertTo-Json -Depth 5
