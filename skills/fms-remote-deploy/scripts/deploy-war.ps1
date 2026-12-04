<#
.SYNOPSIS
    Portable Windows remote WAR deployer, restarter, and rollback tool over SMB (445) + WMI/CIM DCOM (135).
.DESCRIPTION
    Reads target profiles and Windows DPAPI credentials from %LOCALAPPDATA%\fms-remote-deploy\
    (zero hardcoded IPs, paths, or passwords). Uploads WAR via Python shutil.copy2 (upload_war_raw.py)
    to prevent enterprise DLP (effsoft) write-encryption headers, extracts on the remote host via jar.exe,
    verifies fresh PID + TCP listener + HTTP readiness, protects forbidden sibling services (e.g. WCS),
    and rolls back automatically if startup verification fails.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $false)]
    [string]$Target = '',

    [Parameter(Mandatory = $false)]
    [string]$WarPath = '',

    [Parameter(Mandatory = $false)]
    [string]$ConfigRoot = (Join-Path $env:LOCALAPPDATA 'fms-remote-deploy'),

    [Parameter(Mandatory = $false)]
    [int]$KeepBackups = 0,

    [Parameter(Mandatory = $false)]
    [int]$ShutdownTimeoutSeconds = 35,

    [Parameter(Mandatory = $false)]
    [int]$StartupTimeoutSeconds = 150,

    [Parameter(Mandatory = $false)]
    [string]$BackupName = '',

    [switch]$ListTargets,
    [switch]$AllowUnprotected,
    [switch]$DryRun,
    [switch]$RestartOnly,
    [switch]$Rollback,
    [switch]$SkipCleanupStaging
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$TargetsFile = Join-Path $ConfigRoot 'targets.json'
$DriveName   = 'FmsRemoteDeploy'

function Write-Step([string]$Msg) {
    $now = (Get-Date).ToString('HH:mm:ss')
    Write-Host ('[{0}] [REMOTE-DEPLOY] {1}' -f $now, $Msg)
}

function Load-TargetConfig([string]$Path, [string]$RequestedTarget) {
    if (-not (Test-Path -LiteralPath $Path)) {
        throw ('Target registry not found: {0}. Run setup-target.ps1 first.' -f $Path)
    }
    $parsed = (Get-Content -LiteralPath $Path -Encoding UTF8 -Raw) | ConvertFrom-Json
    if ($ListTargets) {
        $rows = @()
        if ($parsed.targets) {
            foreach ($p in $parsed.targets.PSObject.Properties) {
                $t = $p.Value
                $rows += [pscustomobject]@{
                    name        = $p.Name
                    isDefault   = ($parsed.defaultTarget -eq $p.Name)
                    host        = $t.host
                    port        = $t.port
                    contextPath = $t.contextPath
                    appDir      = $t.appDir
                    credReady   = (Test-Path -LiteralPath ([string]$t.credPath))
                }
            }
        }
        [pscustomobject]@{
            ok            = $true
            configRoot    = $ConfigRoot
            defaultTarget = $parsed.defaultTarget
            targets       = $rows
        } | ConvertTo-Json -Depth 5
        return $null
    }

    $selectedName = if (-not [string]::IsNullOrWhiteSpace($RequestedTarget)) { $RequestedTarget } else { [string]$parsed.defaultTarget }
    if ([string]::IsNullOrWhiteSpace($selectedName)) {
        throw 'No -Target specified and no defaultTarget configured in targets.json.'
    }
    $prop = $parsed.targets.PSObject.Properties[$selectedName]
    if (-not $prop) {
        $avail = @($parsed.targets.PSObject.Properties | Select-Object -ExpandProperty Name) -join ', '
        throw ('Target "{0}" not found in targets.json (available: {1})' -f $selectedName, $avail)
    }
    return [pscustomobject]@{
        Name    = $selectedName
        Profile = $prop.Value
    }
}

$loaded = Load-TargetConfig -Path $TargetsFile -RequestedTarget $Target
if ($ListTargets) {
    if ($loaded) { Write-Output $loaded }
    return
}
if ($null -eq $loaded) {
    return
}

$TargetName = $loaded.Name
$Cfg        = $loaded.Profile

$TargetHost           = [string]$Cfg.host
$AppPort              = [int]$Cfg.port
$ContextPath          = ([string]$Cfg.contextPath).TrimEnd('/')
$RemoteAppRoot        = ([string]$Cfg.appRoot).TrimEnd('\')
$RemoteFmscat         = ([string]$Cfg.fmscatDir).TrimEnd('\')
$RemoteAppDir         = ([string]$Cfg.appDir).TrimEnd('\')
$RemoteBakRoot        = ([string]$Cfg.bakRoot).TrimEnd('\')
$RemoteStagingRoot    = ([string]$Cfg.stagingRoot).TrimEnd('\')
$RemoteJarExe         = [string]$Cfg.jarExe
$RemoteShutdownBat    = [string]$Cfg.shutdownBat
$RemoteStartBat       = [string]$Cfg.startBat
$ProcessMatchRegex    = [string]$Cfg.processMatchRegex
$LauncherMatchRegex   = [string]$Cfg.launcherMatchRegex
$ServiceFlagRegex     = if ($Cfg.PSObject.Properties['serviceFlagRegex']) { [string]$Cfg.serviceFlagRegex } else { '' }
$ForbiddenPatterns    = @()
if ($Cfg.PSObject.Properties['forbiddenPatterns'] -and $Cfg.forbiddenPatterns) {
    $ForbiddenPatterns = @($Cfg.forbiddenPatterns | ForEach-Object { [string]$_ } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
}
$VerifyUntouchedPorts = @()
if ($Cfg.PSObject.Properties['verifyUntouchedPorts'] -and $Cfg.verifyUntouchedPorts) {
    $VerifyUntouchedPorts = @($Cfg.verifyUntouchedPorts | ForEach-Object { [int]$_ })
}
$VersionRelPath       = if ($Cfg.PSObject.Properties['versionRelPath'] -and -not [string]::IsNullOrWhiteSpace([string]$Cfg.versionRelPath)) { [string]$Cfg.versionRelPath } else { 'WEB-INF\classes\version\project-version.md' }
$DefaultWarSearchDir  = if ($Cfg.PSObject.Properties['defaultWarSearchDir']) { [string]$Cfg.defaultWarSearchDir } else { '' }
$RequireProtectedWar  = if ($Cfg.PSObject.Properties['requireProtectedWar']) { [bool]$Cfg.requireProtectedWar } else { $true }
$CredPath             = [string]$Cfg.credPath
if ($KeepBackups -le 0) {
    $KeepBackups = if ($Cfg.PSObject.Properties['keepBackups'] -and [int]$Cfg.keepBackups -gt 0) { [int]$Cfg.keepBackups } else { 5 }
}

if ($RemoteAppRoot -notmatch '^([A-Za-z]):\\') {
    throw ('Invalid appRoot drive path in target "{0}": {1}' -f $TargetName, $RemoteAppRoot)
}
$DriveLetter = $Matches[1].ToUpper()
$ShareRoot   = '\\{0}\{1}$' -f $TargetHost, $DriveLetter

function To-SmbPath([string]$RemoteLocalPath, [string]$SmbRoot) {
    $prefix = '{0}:\' -f $DriveLetter
    if (-not $RemoteLocalPath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw ('Remote path "{0}" is not on expected drive {1}' -f $RemoteLocalPath, $prefix)
    }
    return Join-Path $SmbRoot $RemoteLocalPath.Substring($prefix.Length)
}

function To-UncPath([string]$RemoteLocalPath) {
    $prefix = '{0}:\' -f $DriveLetter
    if (-not $RemoteLocalPath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw ('Remote path "{0}" is not on expected drive {1}' -f $RemoteLocalPath, $prefix)
    }
    return '{0}\{1}' -f $ShareRoot, $RemoteLocalPath.Substring($prefix.Length)
}

function Assert-NotForbidden([string]$Text, [string]$Label) {
    if ([string]::IsNullOrWhiteSpace($Text)) { return }
    foreach ($pat in $ForbiddenPatterns) {
        if ($Text -match ('(?i)' + [regex]::Escape($pat))) {
            throw ('SAFETY ABORT: {0} matched forbidden guard "{1}": {2}' -f $Label, $pat, $Text)
        }
    }
}

Assert-NotForbidden $RemoteAppRoot 'appRoot'
Assert-NotForbidden $RemoteFmscat 'fmscatDir'
Assert-NotForbidden $RemoteAppDir 'appDir'
Assert-NotForbidden $RemoteShutdownBat 'shutdownBat'
Assert-NotForbidden $RemoteStartBat 'startBat'

function Resolve-WarFile([string]$InputPath) {
    if (-not [string]::IsNullOrWhiteSpace($InputPath)) {
        if (-not (Test-Path -LiteralPath $InputPath)) {
            throw ('Specified WAR not found: {0}' -f $InputPath)
        }
        return (Resolve-Path -LiteralPath $InputPath).Path
    }
    $filter = if ($AllowUnprotected -or -not $RequireProtectedWar) { '*.war' } else { '*.protect.war' }
    $searchDirs = @()
    if (-not [string]::IsNullOrWhiteSpace($DefaultWarSearchDir) -and (Test-Path -LiteralPath $DefaultWarSearchDir)) {
        $searchDirs += $DefaultWarSearchDir
    }
    $cwd = (Get-Location).Path
    foreach ($rel in @('target', 'fms-project-starter\target')) {
        $cand = Join-Path $cwd $rel
        if (Test-Path -LiteralPath $cand) { $searchDirs += $cand }
    }
    $nested = Get-ChildItem -Path $cwd -Directory -ErrorAction SilentlyContinue | ForEach-Object {
        $p1 = Join-Path $_.FullName 'fms-project-starter\target'
        if (Test-Path -LiteralPath $p1) { $p1 }
    }
    if ($nested) { $searchDirs += $nested }
    $searchDirs = @($searchDirs | Select-Object -Unique)

    $candidates = @()
    foreach ($dir in $searchDirs) {
        $found = Get-ChildItem -Path $dir -Filter $filter -File -ErrorAction SilentlyContinue
        if ($found) { $candidates += $found }
    }
    $latest = $candidates | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $latest) {
        throw ('No -WarPath specified and no {0} found (searched: {1})' -f $filter, ($searchDirs -join '; '))
    }
    return $latest.FullName
}

function Inspect-LocalWar([string]$Path) {
    Assert-NotForbidden $Path 'WarPath'
    $item = Get-Item -LiteralPath $Path
    if ($RequireProtectedWar -and -not $AllowUnprotected -and -not $item.Name.EndsWith('.protect.war', [System.StringComparison]::OrdinalIgnoreCase)) {
        throw ('Safety guard: target "{0}" expects .protect.war (got {1}); pass -AllowUnprotected to override' -f $TargetName, $item.Name)
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = $null
    $version = 'unknown'
    $hasMetaInf = $false
    $hasWebClasses = $false
    $zipVerEntryName = $VersionRelPath.Replace('\', '/')
    try {
        $zip = [System.IO.Compression.ZipFile]::OpenRead($Path)
        $verEntry = $zip.GetEntry($zipVerEntryName)
        if ($verEntry) {
            $reader = New-Object System.IO.StreamReader($verEntry.Open(), [System.Text.Encoding]::UTF8)
            try { $version = ($reader.ReadToEnd()).Trim() } finally { $reader.Dispose() }
        }
        foreach ($e in $zip.Entries) {
            if ($e.FullName -like 'META-INF/*') { $hasMetaInf = $true }
            if ($e.FullName -like 'WEB-INF/classes/*') { $hasWebClasses = $true }
            if ($hasMetaInf -and $hasWebClasses) { break }
        }
    } finally {
        if ($zip) { $zip.Dispose() }
    }
    if (-not $hasMetaInf -or -not $hasWebClasses) {
        throw ('Invalid WAR archive (missing META-INF or WEB-INF/classes): {0}' -f $Path)
    }
    $hash = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
    return [pscustomobject]@{
        Path      = $Path
        Name      = $item.Name
        SizeBytes = [int64]$item.Length
        SizeMB    = [Math]::Round($item.Length / 1MB, 2)
        Version   = $version
        Sha256    = $hash
    }
}

function Get-RemotePortListeners($CimSession, [int]$Port) {
    $lastErr = $null
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            $conns = @(Get-CimInstance -CimSession $CimSession -Namespace 'root/StandardCimv2' -ClassName 'MSFT_NetTCPConnection' -Filter ('LocalPort = {0} AND State = 2' -f $Port) -ErrorAction Stop)
            return @($conns | Select-Object -ExpandProperty OwningProcess -Unique | Where-Object { $_ -gt 0 } | ForEach-Object { [int]$_ })
        } catch {
            $lastErr = $_
            Start-Sleep -Seconds 1
        }
    }
    throw ('Failed to query remote TCP listeners on port {0} after 3 attempts: {1}' -f $Port, $lastErr.Exception.Message)
}

function Test-ProcessMatchesTarget([string]$Cmd) {
    if ([string]::IsNullOrWhiteSpace($Cmd)) { return $false }
    if ($Cmd -notmatch ('(?i)' + $ProcessMatchRegex)) { return $false }
    if (-not [string]::IsNullOrWhiteSpace($ServiceFlagRegex) -and ($Cmd -notmatch ('(?i)' + $ServiceFlagRegex))) { return $false }
    foreach ($pat in $ForbiddenPatterns) {
        if ($Cmd -match ('(?i)' + [regex]::Escape($pat))) { return $false }
    }
    return $true
}

function Get-RemoteTargetProcesses($CimSession) {
    $allJava = $null
    $lastErr = $null
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            $allJava = @(Get-CimInstance -CimSession $CimSession -ClassName 'Win32_Process' -Filter "Name = 'java.exe'" -ErrorAction Stop)
            break
        } catch {
            $lastErr = $_
            Start-Sleep -Seconds 1
        }
    }
    if ($null -eq $allJava) {
        throw ('Failed to query remote Win32_Process java.exe after 3 attempts: {0}' -f $lastErr.Exception.Message)
    }

    $byPid = @{}
    foreach ($proc in $allJava) {
        $cmd = [string]$proc.CommandLine
        if (Test-ProcessMatchesTarget $cmd) {
            $byPid[[int]$proc.ProcessId] = $proc
        }
    }

    $listenerPids = @(Get-RemotePortListeners -CimSession $CimSession -Port $AppPort)
    foreach ($lp in $listenerPids) {
        if (-not $byPid.ContainsKey($lp)) {
            $proc = Get-CimInstance -CimSession $CimSession -ClassName 'Win32_Process' -Filter ('ProcessId = {0}' -f $lp) -ErrorAction SilentlyContinue
            if (-not $proc) { continue }
            $cmd = [string]$proc.CommandLine
            Assert-NotForbidden $cmd ('Port {0} listener PID={1}' -f $AppPort, $lp)
            if (-not (Test-ProcessMatchesTarget $cmd)) {
                throw ('SAFETY ABORT: Port {0} listener PID={1} does not match target "{2}" signature: {3}' -f $AppPort, $lp, $TargetName, $cmd)
            }
            $byPid[$lp] = $proc
        }
    }
    return @($byPid.Values)
}

function Invoke-RemoteProcess($CimSession, [string]$CommandLine, [string]$WorkDir, [switch]$WaitForExit, [int]$WaitSeconds = 180) {
    Assert-NotForbidden $CommandLine 'RemoteCommandLine'
    Assert-NotForbidden $WorkDir 'RemoteWorkDir'
    $res = Invoke-CimMethod -CimSession $CimSession -ClassName 'Win32_Process' -MethodName 'Create' -Arguments @{
        CommandLine      = $CommandLine
        CurrentDirectory = $WorkDir
    }
    if ($res.ReturnValue -ne 0) {
        throw ('Remote Win32_Process.Create failed (ReturnValue={0}): {1}' -f $res.ReturnValue, $CommandLine)
    }
    $remotePid = [int]$res.ProcessId
    if ($WaitForExit) {
        $deadline = (Get-Date).AddSeconds($WaitSeconds)
        while ((Get-Date) -lt $deadline) {
            $alive = Get-CimInstance -CimSession $CimSession -ClassName 'Win32_Process' -Filter ('ProcessId = {0}' -f $remotePid) -ErrorAction SilentlyContinue
            if (-not $alive) { return $remotePid }
            Start-Sleep -Seconds 2
        }
        throw ('Remote process PID={0} did not exit within {1}s: {2}' -f $remotePid, $WaitSeconds, $CommandLine)
    }
    return $remotePid
}

function Invoke-RawHttpProbe([string]$Url) {
    $code = 0
    $loc = ''
    $req = [System.Net.HttpWebRequest]::Create($Url)
    $req.Method = 'GET'
    $req.AllowAutoRedirect = $false
    $req.Timeout = 8000
    $req.ReadWriteTimeout = 8000
    $resp = $null
    try {
        $resp = $req.GetResponse()
        $code = [int]$resp.StatusCode
        $loc = [string]$resp.Headers['Location']
    } catch [System.Net.WebException] {
        if ($_.Exception.Response) {
            $resp = $_.Exception.Response
            $code = [int]$resp.StatusCode
            $loc = [string]$resp.Headers['Location']
        }
    } catch {
        $code = 0
    } finally {
        if ($resp) { $resp.Close() }
    }
    return [pscustomobject]@{ Code = $code; Location = $loc }
}

function Test-AppHttpHealth([string]$HostIp, [int]$Port, [string]$Ctx) {
    $baseUrl = 'http://{0}:{1}{2}' -f $HostIp, $Port, $Ctx
    $p1 = Invoke-RawHttpProbe $baseUrl
    $p2 = Invoke-RawHttpProbe ($baseUrl + '/')
    $ok = (($p1.Code -in @(200, 302, 401)) -and ($p2.Code -in @(200, 302, 401)))
    return [pscustomobject]@{
        Ok        = $ok
        RootCode  = $p1.Code
        RootLoc   = $p1.Location
        SlashCode = $p2.Code
    }
}

function Stop-TargetGracefully($CimSession) {
    $procs = @(Get-RemoteTargetProcesses $CimSession)
    if ($procs.Count -eq 0) {
        $stillListeners = @(Get-RemotePortListeners -CimSession $CimSession -Port $AppPort)
        if ($stillListeners.Count -gt 0) {
            throw ('Unexpected listener PID={0} on port {1} with no verified target java process' -f ($stillListeners -join ','), $AppPort)
        }
        Write-Step ('No active target process on {0}:{1}; skip stop' -f $TargetHost, $AppPort)
        return
    }
    $targetPids = @($procs | Select-Object -ExpandProperty ProcessId | ForEach-Object { [int]$_ })
    $parentCmdPids = @()
    foreach ($pr in $procs) {
        if ($pr.ParentProcessId -gt 0) {
            $pp = Get-CimInstance -CimSession $CimSession -ClassName 'Win32_Process' -Filter ('ProcessId = {0}' -f $pr.ParentProcessId) -ErrorAction SilentlyContinue
            if ($pp -and ([string]$pp.CommandLine -match ('(?i)' + $LauncherMatchRegex))) {
                $safeParent = $true
                foreach ($pat in $ForbiddenPatterns) {
                    if ([string]$pp.CommandLine -match ('(?i)' + [regex]::Escape($pat))) { $safeParent = $false }
                }
                if ($safeParent) { $parentCmdPids += [int]$pp.ProcessId }
            }
        }
    }
    $parentCmdPids = @($parentCmdPids | Select-Object -Unique)

    Write-Step ('Gracefully stopping target "{0}" (PID={1}) via shutdown.bat...' -f $TargetName, ($targetPids -join ','))
    $stopCmd = 'cmd.exe /c "set JAVA_HOME={0}\jdk17&& set JRE_HOME={0}\jdk17&& set CATALINA_HOME={0}\cat&& {1}"' -f $RemoteFmscat, $RemoteShutdownBat
    [void](Invoke-RemoteProcess -CimSession $CimSession -CommandLine $stopCmd -WorkDir (Split-Path -Parent $RemoteShutdownBat) -WaitForExit -WaitSeconds 20)

    $deadline = (Get-Date).AddSeconds($ShutdownTimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        $still = @(Get-RemoteTargetProcesses $CimSession)
        $listeners = @(Get-RemotePortListeners -CimSession $CimSession -Port $AppPort)
        if ($still.Count -eq 0 -and $listeners.Count -eq 0) {
            Write-Step ('Target exited gracefully and port {0} is released' -f $AppPort)
            return
        }
        Start-Sleep -Seconds 2
    }

    $remainNow = @(Get-RemoteTargetProcesses $CimSession)
    $killPids = @($remainNow | Select-Object -ExpandProperty ProcessId | ForEach-Object { [int]$_ })
    Write-Step ('Graceful shutdown timed out ({0}s); terminating verified PID={1}...' -f $ShutdownTimeoutSeconds, ($killPids -join ','))
    foreach ($pObj in $remainNow) {
        $tp = [int]$pObj.ProcessId
        Assert-NotForbidden ([string]$pObj.CommandLine) ('Terminate PID={0}' -f $tp)
        if (-not (Test-ProcessMatchesTarget ([string]$pObj.CommandLine))) {
            throw ('SAFETY ABORT: Refusing to terminate non-matching PID={0}' -f $tp)
        }
        $tRes = Invoke-CimMethod -CimSession $CimSession -InputObject $pObj -MethodName 'Terminate' -ErrorAction SilentlyContinue
        $rv = if ($tRes) { [int]$tRes.ReturnValue } else { -1 }
        Write-Step ('CIM Terminate PID={0} (ReturnValue={1})' -f $tp, $rv)
        if ($rv -ne 0) {
            Write-Step ('Falling back to remote taskkill /F /PID {0}...' -f $tp)
            [void](Invoke-RemoteProcess -CimSession $CimSession -CommandLine ('taskkill.exe /F /PID {0}' -f $tp) -WorkDir $RemoteFmscat -WaitForExit -WaitSeconds 15)
        }
    }
    foreach ($ppid in $parentCmdPids) {
        $ppObj = Get-CimInstance -CimSession $CimSession -ClassName 'Win32_Process' -Filter ('ProcessId = {0}' -f $ppid) -ErrorAction SilentlyContinue
        if ($ppObj) {
            Assert-NotForbidden ([string]$ppObj.CommandLine) ('Terminate Parent PID={0}' -f $ppid)
            if ([string]$ppObj.CommandLine -notmatch ('(?i)' + $LauncherMatchRegex)) { continue }
            $ptRes = Invoke-CimMethod -CimSession $CimSession -InputObject $ppObj -MethodName 'Terminate' -ErrorAction SilentlyContinue
            $prv = if ($ptRes) { [int]$ptRes.ReturnValue } else { -1 }
            Write-Step ('CIM Terminate launcher PID={0} (ReturnValue={1})' -f $ppid, $prv)
            if ($prv -ne 0) {
                [void](Invoke-RemoteProcess -CimSession $CimSession -CommandLine ('taskkill.exe /F /PID {0}' -f $ppid) -WorkDir $RemoteFmscat -WaitForExit -WaitSeconds 15)
            }
        }
    }
    Start-Sleep -Seconds 3
    $remain = @(Get-RemoteTargetProcesses $CimSession)
    $remainListeners = @(Get-RemotePortListeners -CimSession $CimSession -Port $AppPort)
    if ($remain.Count -gt 0 -or $remainListeners.Count -gt 0) {
        throw ('Target process/port {0} still active after termination (procs={1}, listeners={2})' -f $AppPort, $remain.Count, ($remainListeners -join ','))
    }
    Write-Step ('Target terminated cleanly and port {0} is released' -f $AppPort)
}

function Clear-TomcatCache([string]$SmbRoot) {
    foreach ($sub in @('cat\work', 'cat\temp')) {
        $p = To-SmbPath -RemoteLocalPath (Join-Path $RemoteFmscat $sub) -SmbRoot $SmbRoot
        if (Test-Path -LiteralPath $p) {
            Get-ChildItem -LiteralPath $p -Force -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Start-TargetAndVerify($CimSession, [string]$ExpectedVersion, [string]$SmbRoot, [int[]]$ExcludePids = @()) {
    Write-Step ('Starting target "{0}" via {1}...' -f $TargetName, (Split-Path -Leaf $RemoteStartBat))
    $startCmd = 'cmd.exe /c "{0}"' -f $RemoteStartBat
    $launcherPid = Invoke-RemoteProcess -CimSession $CimSession -CommandLine $startCmd -WorkDir $RemoteFmscat
    Write-Step ('Triggered launcher shell PID={0}; polling fresh listener & HTTP health up to {1}s...' -f $launcherPid, $StartupTimeoutSeconds)

    $deadline = (Get-Date).AddSeconds($StartupTimeoutSeconds)
    $seenJavaPid = 0
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 3
        $procs = @(Get-RemoteTargetProcesses $CimSession)
        $listenerPids = @(Get-RemotePortListeners -CimSession $CimSession -Port $AppPort)
        $freshListeners = @($listenerPids | Where-Object { $_ -notin $ExcludePids })
        if ($freshListeners.Count -gt 0) {
            $candidatePid = [int]$freshListeners[0]
            $matchedProc = @($procs | Where-Object { [int]$_.ProcessId -eq $candidatePid })
            if ($matchedProc.Count -eq 0) { continue }
            $seenJavaPid = $candidatePid
            $http = Test-AppHttpHealth -HostIp $TargetHost -Port $AppPort -Ctx $ContextPath
            if ($http.Ok) {
                $verFile = To-SmbPath -RemoteLocalPath (Join-Path $RemoteAppDir $VersionRelPath) -SmbRoot $SmbRoot
                $liveVer = if (Test-Path -LiteralPath $verFile) { (Get-Content -LiteralPath $verFile -Encoding UTF8 -Raw).Trim() } else { '' }
                Write-Step ('Health check PASS! Fresh PID={0} (created {1}) | HTTP {2}={3} {2}/={4} | version={5}' -f $seenJavaPid, $matchedProc[0].CreationDate, $ContextPath, $http.RootCode, $http.SlashCode, $liveVer)
                if ($ExpectedVersion -and $ExpectedVersion -ne 'unknown' -and $liveVer -ne $ExpectedVersion) {
                    throw ('Version mismatch: expected={0}, actual={1}' -f $ExpectedVersion, $liveVer)
                }
                return [pscustomobject]@{
                    Pid          = $seenJavaPid
                    CreationDate = [string]$matchedProc[0].CreationDate
                    Version      = $liveVer
                    Http         = $http
                }
            }
        }
    }
    throw ('Startup health check timed out after {0}s (last observed fresh listener PID={1})' -f $StartupTimeoutSeconds, $seenJavaPid)
}

function Show-RemoteTailLogs([string]$SmbRoot) {
    $today = (Get-Date).ToString('yyyy-MM-dd')
    $candidates = @(
        (Join-Path $RemoteFmscat ('cat-log\catalina.{0}.log' -f $today)),
        (Join-Path $RemoteFmscat ('fms-log\app-{0}.log' -f $today))
    )
    foreach ($rp in $candidates) {
        $lf = To-SmbPath -RemoteLocalPath $rp -SmbRoot $SmbRoot
        if (Test-Path -LiteralPath $lf) {
            Write-Host ('--- Tail: {0} ---' -f (Split-Path -Leaf $lf))
            Get-Content -LiteralPath $lf -Tail 25 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host $_ }
        }
    }
}

function Get-UntouchedPortsStatus($CimSession) {
    $status = [ordered]@{}
    foreach ($p in $VerifyUntouchedPorts) {
        try {
            $status[[string]$p] = @(Get-RemotePortListeners -CimSession $CimSession -Port $p)
        } catch {
            $status[[string]$p] = @()
        }
    }
    return $status
}

# ===================== Main Flow =====================
if (-not (Test-Path -LiteralPath $CredPath)) {
    throw ('DPAPI credential file not found: {0}. Run setup-target.ps1.' -f $CredPath)
}
$warInfo = $null
if (-not $RestartOnly -and -not $Rollback) {
    $warResolved = Resolve-WarFile $WarPath
    $warInfo = Inspect-LocalWar $warResolved
    Write-Step ('Target "{0}" ({1}:{2}{3}) | Local WAR: {4} ({5} MB) | version={6} | SHA256={7}...' -f $TargetName, $TargetHost, $AppPort, $ContextPath, $warInfo.Name, $warInfo.SizeMB, $warInfo.Version, $warInfo.Sha256.Substring(0, 16))
}

$cred = Import-Clixml -Path $CredPath
$cimOpt = New-CimSessionOption -Protocol Dcom
$cim = $null
$drv = $null
$smbRoot = $DriveName + ':\'
$ts = (Get-Date).ToString('yyyyMMdd-HHmmss')

try {
    Write-Step ('Connecting to {0} via SMB (445 -> {1}) + CIM/DCOM (135)...' -f $TargetHost, $ShareRoot)
    $drv = New-PSDrive -Name $DriveName -PSProvider FileSystem -Root $ShareRoot -Credential $cred -ErrorAction Stop
    $cim = New-CimSession -ComputerName $TargetHost -Credential $cred -SessionOption $cimOpt -ErrorAction Stop

    $disk = Get-CimInstance -CimSession $cim -ClassName 'Win32_LogicalDisk' -Filter ("DeviceID = '{0}:'" -f $DriveLetter)
    $freeGB = [Math]::Round($disk.FreeSpace / 1GB, 2)
    if (-not $RestartOnly -and -not $Rollback -and $freeGB -lt 5) {
        throw ('Insufficient free space on remote {0}: ({1} GB < 5 GB)' -f $DriveLetter, $freeGB)
    }

    $curVerFile = To-SmbPath -RemoteLocalPath (Join-Path $RemoteAppDir $VersionRelPath) -SmbRoot $smbRoot
    $oldVer = if (Test-Path -LiteralPath $curVerFile) { (Get-Content -LiteralPath $curVerFile -Encoding UTF8 -Raw).Trim() } else { 'unknown' }
    $curProcs = @(Get-RemoteTargetProcesses $cim)
    $oldPids = @($curProcs | Select-Object -ExpandProperty ProcessId | ForEach-Object { [int]$_ })
    $curPidStr = if ($oldPids.Count -gt 0) { ($oldPids -join ',') } else { 'STOPPED' }
    $preHttp = Test-AppHttpHealth -HostIp $TargetHost -Port $AppPort -Ctx $ContextPath

    Write-Step ('Remote preflight: {0}: free={1} GB | PID={2} | version={3} | HTTP={4}/{5}' -f $DriveLetter, $freeGB, $curPidStr, $oldVer, $preHttp.RootCode, $preHttp.SlashCode)

    foreach ($mustExist in @($RemoteJarExe, $RemoteShutdownBat, $RemoteStartBat)) {
        if (-not (Test-Path -LiteralPath (To-SmbPath -RemoteLocalPath $mustExist -SmbRoot $smbRoot))) {
            throw ('Missing required remote runtime file: {0}' -f $mustExist)
        }
    }

    if ($DryRun) {
        Write-Step '[DRY-RUN] All preflight checks passed! Zero remote writes or restarts performed.'
        [pscustomobject]@{
            ok                   = $true
            mode                 = 'dry-run'
            target               = $TargetName
            targetHost           = $TargetHost
            port                 = $AppPort
            contextPath          = $ContextPath
            freeDiskGB           = $freeGB
            currentPids          = $oldPids
            currentVersion       = $oldVer
            newVersion           = if ($warInfo) { $warInfo.Version } else { $oldVer }
            warName              = if ($warInfo) { $warInfo.Name } else { '' }
            warSizeMB            = if ($warInfo) { $warInfo.SizeMB } else { 0 }
            untouchedPortPids    = (Get-UntouchedPortsStatus $cim)
        } | ConvertTo-Json -Depth 5
        return
    }

    if ($RestartOnly) {
        Write-Step '[RESTART-ONLY] Stopping target JVMs, clearing Tomcat cache, and starting a single fresh instance...'
        Stop-TargetGracefully -CimSession $cim
        Clear-TomcatCache -SmbRoot $smbRoot
        $verify = Start-TargetAndVerify -CimSession $cim -ExpectedVersion $oldVer -SmbRoot $smbRoot -ExcludePids $oldPids
        [pscustomobject]@{
            ok                = $true
            mode              = 'restart-only'
            target            = $TargetName
            targetHost        = $TargetHost
            port              = $AppPort
            stoppedPids       = $oldPids
            newPid            = $verify.Pid
            creationDate      = $verify.CreationDate
            liveVersion       = $verify.Version
            httpRootCode      = $verify.Http.RootCode
            httpSlashCode     = $verify.Http.SlashCode
            untouchedPortPids = (Get-UntouchedPortsStatus $cim)
        } | ConvertTo-Json -Depth 5
        return
    }

    if ($Rollback) {
        $smbBakRoot = To-SmbPath -RemoteLocalPath $RemoteBakRoot -SmbRoot $smbRoot
        if (-not (Test-Path -LiteralPath $smbBakRoot)) {
            throw ('Backup directory does not exist: {0}' -f $RemoteBakRoot)
        }
        $chosenBak = if (-not [string]::IsNullOrWhiteSpace($BackupName)) {
            Get-Item -LiteralPath (Join-Path $smbBakRoot $BackupName) -ErrorAction Stop
        } else {
            Get-ChildItem -LiteralPath $smbBakRoot -Directory -Filter 'app_*' | Sort-Object CreationTime -Descending | Select-Object -First 1
        }
        if (-not $chosenBak) {
            $chosenBak = Get-ChildItem -LiteralPath $smbBakRoot -Directory -Filter 'fms_*' | Sort-Object CreationTime -Descending | Select-Object -First 1
        }
        if (-not $chosenBak) {
            throw ('No backup folders found under {0}' -f $RemoteBakRoot)
        }
        $bakVerFile = Join-Path $chosenBak.FullName $VersionRelPath
        $bakVer = if (Test-Path -LiteralPath $bakVerFile) { (Get-Content -LiteralPath $bakVerFile -Encoding UTF8 -Raw).Trim() } else { 'unknown' }
        Write-Step ('[ROLLBACK] Restoring backup {0} (version={1})...' -f $chosenBak.Name, $bakVer)
        Stop-TargetGracefully -CimSession $cim
        $smbAppDir = To-SmbPath -RemoteLocalPath $RemoteAppDir -SmbRoot $smbRoot
        $rolledOutDir = Join-Path $smbBakRoot ('pre_rollback_{0}' -f $ts)
        if (Test-Path -LiteralPath $smbAppDir) {
            Move-Item -LiteralPath $smbAppDir -Destination $rolledOutDir -Force
        }
        Move-Item -LiteralPath $chosenBak.FullName -Destination $smbAppDir -Force
        Clear-TomcatCache -SmbRoot $smbRoot
        $verify = Start-TargetAndVerify -CimSession $cim -ExpectedVersion $bakVer -SmbRoot $smbRoot -ExcludePids $oldPids
        [pscustomobject]@{
            ok                = $true
            mode              = 'rollback'
            target            = $TargetName
            targetHost        = $TargetHost
            port              = $AppPort
            restoredBackup    = $chosenBak.Name
            previousVersion   = $oldVer
            liveVersion       = $verify.Version
            newPid            = $verify.Pid
            creationDate      = $verify.CreationDate
            untouchedPortPids = (Get-UntouchedPortsStatus $cim)
        } | ConvertTo-Json -Depth 5
        return
    }

    # Step 1: Raw upload via py shutil.copy2 (immune to powershell.exe DLP write-encryption) & remote CIM size verify
    $remoteStageWarDir = Join-Path $RemoteStagingRoot $ts
    $smbStageWarDir = To-SmbPath -RemoteLocalPath $remoteStageWarDir -SmbRoot $smbRoot
    New-Item -ItemType Directory -Path $smbStageWarDir -Force | Out-Null
    $remoteStageWarPath = Join-Path $remoteStageWarDir $warInfo.Name
    $uncStageWarFile = To-UncPath $remoteStageWarPath
    $pyHelper = Join-Path $PSScriptRoot 'upload_war_raw.py'
    if (-not (Test-Path -LiteralPath $pyHelper)) {
        throw ('Missing raw upload helper: {0}' -f $pyHelper)
    }

    Write-Step ('[1/6] Uploading {0} ({1} MB) via py shutil.copy2 to remote staging...' -f $warInfo.Name, $warInfo.SizeMB)
    $pyCopyOut = & py -B $pyHelper $warInfo.Path $uncStageWarFile 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw ('Raw py upload/verify failed (exit={0}): {1}' -f $LASTEXITCODE, ($pyCopyOut -join ' '))
    }
    $pyLine = @($pyCopyOut | Where-Object { $_ -match '^\d+\|[0-9A-F]{64}$' } | Select-Object -Last 1)
    if (-not $pyLine) {
        throw ('Unexpected upload_war_raw.py output: {0}' -f ($pyCopyOut -join ' '))
    }
    $parts = ([string]$pyLine[0]).Split('|')
    $verifiedSize = [int64]$parts[0]
    $remoteHash = [string]$parts[1]
    $wmiStageWar = $remoteStageWarPath.Replace('\', '\\')
    $cimFile = Get-CimInstance -CimSession $cim -ClassName 'CIM_DataFile' -Filter ("Name = '{0}'" -f $wmiStageWar)
    if (-not $cimFile -or [int64]$cimFile.FileSize -ne $verifiedSize) {
        $actualRemoteSize = if ($cimFile) { [int64]$cimFile.FileSize } else { -1 }
        throw ('Remote CIM_DataFile size mismatch! expected={0} actual={1}' -f $verifiedSize, $actualRemoteSize)
    }
    Write-Step ('Upload verified: raw ZIP OK | remote size={0} B | SHA-256={1}...' -f $verifiedSize, $remoteHash.Substring(0, 16))

    # Step 2: Pre-extract WAR locally on remote host BEFORE stopping live service
    $remoteStageAppDir = Join-Path $RemoteFmscat ('app_staging_{0}' -f $ts)
    $smbStageAppDir = To-SmbPath -RemoteLocalPath $remoteStageAppDir -SmbRoot $smbRoot
    New-Item -ItemType Directory -Path $smbStageAppDir -Force | Out-Null
    Write-Step ('[2/6] Extracting WAR locally on remote {0}: into {1}...' -f $DriveLetter, $remoteStageAppDir)
    $extractCmd = '"{0}" -xf "{1}"' -f $RemoteJarExe, $remoteStageWarPath
    [void](Invoke-RemoteProcess -CimSession $cim -CommandLine $extractCmd -WorkDir $remoteStageAppDir -WaitForExit -WaitSeconds 180)
    $stagedVerFile = Join-Path $smbStageAppDir $VersionRelPath
    if (-not (Test-Path -LiteralPath (Join-Path $smbStageAppDir 'META-INF')) -or -not (Test-Path -LiteralPath $stagedVerFile)) {
        throw ('Extracted staging dir incomplete: {0}' -f $remoteStageAppDir)
    }
    $stagedVer = (Get-Content -LiteralPath $stagedVerFile -Encoding UTF8 -Raw).Trim()
    Write-Step ('Remote pre-extraction complete; staged version={0}' -f $stagedVer)

    # Step 3: Stop target JVMs cleanly
    Write-Step '[3/6] Stopping target service (forbidden services strictly untouched)...'
    Stop-TargetGracefully -CimSession $cim

    # Step 4: Backup & swap exploded app dir + clear Tomcat cache
    $smbBakRoot = To-SmbPath -RemoteLocalPath $RemoteBakRoot -SmbRoot $smbRoot
    if (-not (Test-Path -LiteralPath $smbBakRoot)) { New-Item -ItemType Directory -Path $smbBakRoot -Force | Out-Null }
    $safeOldVer = ($oldVer -replace '[^a-zA-Z0-9._-]', '_')
    $bakDirName = 'app_{0}_{1}' -f $ts, $safeOldVer
    $remoteBakDir = Join-Path $RemoteBakRoot $bakDirName
    $smbBakDir = Join-Path $smbBakRoot $bakDirName
    $smbAppDir = To-SmbPath -RemoteLocalPath $RemoteAppDir -SmbRoot $smbRoot

    Write-Step ('[4/6] Swapping exploded app dir (old backup -> {0})...' -f $remoteBakDir)
    $swapped = $false
    try {
        if (Test-Path -LiteralPath $smbAppDir) {
            Move-Item -LiteralPath $smbAppDir -Destination $smbBakDir -Force
        }
        Move-Item -LiteralPath $smbStageAppDir -Destination $smbAppDir -Force
        $swapped = $true
        Clear-TomcatCache -SmbRoot $smbRoot
        Write-Step 'App dir swapped and Tomcat work/temp cleaned'

        # Step 5: Start fresh instance and verify multi-dimensionally
        Write-Step '[5/6] Starting target and verifying fresh PID + HTTP readiness...'
        $verify = Start-TargetAndVerify -CimSession $cim -ExpectedVersion $stagedVer -SmbRoot $smbRoot -ExcludePids $oldPids

        # Step 6: Clean staging & prune old backups
        Write-Step ('[6/6] Cleaning staging and pruning backups (keep {0})...' -f $KeepBackups)
        if (-not $SkipCleanupStaging -and (Test-Path -LiteralPath $smbStageWarDir)) {
            Remove-Item -LiteralPath $smbStageWarDir -Recurse -Force -ErrorAction SilentlyContinue
        }
        $allBaks = @(Get-ChildItem -LiteralPath $smbBakRoot -Directory | Where-Object { $_.Name -match '^(app|fms)_' } | Sort-Object CreationTime -Descending)
        if ($allBaks.Count -gt $KeepBackups) {
            $allBaks | Select-Object -Skip $KeepBackups | ForEach-Object {
                Write-Step ('Pruning old backup: {0}' -f $_.Name)
                Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
            }
        }

        [pscustomobject]@{
            ok                = $true
            mode              = 'deploy'
            target            = $TargetName
            targetHost        = $TargetHost
            port              = $AppPort
            contextPath       = $ContextPath
            previousVersion   = $oldVer
            newVersion        = $verify.Version
            stoppedPids       = $oldPids
            newPid            = $verify.Pid
            creationDate      = $verify.CreationDate
            backupPath        = $remoteBakDir
            warName           = $warInfo.Name
            warSha256         = $remoteHash
            httpRootCode      = $verify.Http.RootCode
            httpSlashCode     = $verify.Http.SlashCode
            untouchedPortPids = (Get-UntouchedPortsStatus $cim)
        } | ConvertTo-Json -Depth 5
    } catch {
        $deployErr = $_.Exception.Message
        Write-Warning ('Deploy/verify failed: {0}' -f $deployErr)
        Show-RemoteTailLogs -SmbRoot $smbRoot
        if ($swapped -and (Test-Path -LiteralPath $smbBakDir)) {
            Write-Step ('Auto-rolling back to {0}...' -f $remoteBakDir)
            try { Stop-TargetGracefully -CimSession $cim } catch { Write-Warning ('Stop before rollback warning: {0}' -f $_.Exception.Message) }
            $failedDir = Join-Path $smbBakRoot ('failed_{0}' -f $ts)
            if (Test-Path -LiteralPath $smbAppDir) {
                Move-Item -LiteralPath $smbAppDir -Destination $failedDir -Force
            }
            Move-Item -LiteralPath $smbBakDir -Destination $smbAppDir -Force
            Clear-TomcatCache -SmbRoot $smbRoot
            [void](Start-TargetAndVerify -CimSession $cim -ExpectedVersion $oldVer -SmbRoot $smbRoot -ExcludePids $oldPids)
            Write-Step ('Auto-rollback succeeded! Restored to {0}' -f $oldVer)
        }
        throw ('Deploy failed (auto-rollback completed if swapped): {0}' -f $deployErr)
    }
} finally {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        if ($cim) { Remove-CimSession -CimSession $cim -ErrorAction SilentlyContinue }
        if ($drv) { Remove-PSDrive -Name $DriveName -Force -ErrorAction SilentlyContinue }
        & cmd.exe /c ('net use {0} /delete /y >nul 2>&1' -f $ShareRoot)
        & cmd.exe /c ('net use \\{0}\IPC$ /delete /y >nul 2>&1' -f $TargetHost)
    } catch {} finally {
        $ErrorActionPreference = $prevEap
    }
}
