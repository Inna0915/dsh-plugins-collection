#Requires -Version 7
<#
.SYNOPSIS
  Build and verify the six local DSH plugins in one bounded run.

.DESCRIPTION
  Runs the shared-source checks, each plugin's Node test suite, the installed
  Desktop compatibility contracts, and (when the profile uses a link) compares
  the client/package files the running profile would load with this checkout.
  Builds and tests are owned by the bounded-run scripts (Job Object + timeout).
  The long Python engine suites remain available through the individual
  plugins' verify.ps1 scripts and are intentionally not started here.

.PARAMETER DesktopDirectory
  Installed DeepSeek Harness Desktop directory (used for the bundled Node and
  the compatibility check).

.PARAMETER DshHome
  DSH home used to find the active profile (default ~/.dsh).

.PARAMETER SkipBuild
  Do not rebuild dist outputs before testing.

.PARAMETER SkipCompatibility
  Skip scripts/Check-DshCompatibility.ps1.

.PARAMETER SkipInstallCheck
  Skip comparing the active profile's linked/copied plugin files with the
  checkout.
#>
[CmdletBinding()]
param(
  [string]$DesktopDirectory = (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'),
  [string]$DshHome = (Join-Path $env:USERPROFILE '.dsh'),
  [switch]$SkipBuild,
  [switch]$SkipCompatibility,
  [switch]$SkipInstallCheck
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$root = Split-Path -Parent $PSScriptRoot
$runner = Join-Path $root 'plugins\dsh-project-package\scripts\run-bounded.ps1'
$node = (Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $node) { throw 'node was not found on PATH' }
$desktopNode = Join-Path $DesktopDirectory 'DeepSeek Harness.exe'
if (-not (Test-Path -LiteralPath $desktopNode -PathType Leaf)) {
  throw "DeepSeek Harness executable not found: $desktopNode"
}
$failures = [System.Collections.Generic.List[string]]::new()

function Invoke-Step {
  param(
    [Parameter(Mandatory)][string]$Label,
    [Parameter(Mandatory)][string]$Executable,
    [string[]]$CommandArgs = @(),
    [Parameter(Mandatory)][string]$WorkingDirectory,
    [int]$TimeoutSeconds = 180
  )
  Write-Host "`n=== $Label" -ForegroundColor Cyan
  & $runner -Executable $Executable -CommandArgs $CommandArgs -WorkingDirectory $WorkingDirectory -TimeoutSeconds $TimeoutSeconds
  $code = $LASTEXITCODE
  if ($code -ne 0) {
    $script:failures.Add("$Label (exit $code)")
    Write-Host "FAIL: $Label" -ForegroundColor Red
  } else {
    Write-Host "PASS: $Label" -ForegroundColor Green
  }
}

function Read-PackageJson([string]$Directory) {
  Get-Content -LiteralPath (Join-Path $Directory 'package.json') -Raw | ConvertFrom-Json
}

$previousElectron = $env:ELECTRON_RUN_AS_NODE
try {
  $env:ELECTRON_RUN_AS_NODE = '1'

  Invoke-Step 'shared sidebar style is in sync' $node @('scripts/sync-sidebar-style.mjs', '--check') $root 60
  Invoke-Step 'shared sidebar entry helper is in sync' $node @('scripts/sync-sidebar-entry.mjs', '--check') $root 60

  $projectDir = Join-Path $root 'plugins\dsh-project-package'
  $codexDir = Join-Path $root 'plugins\codex-monitor'
  $jiraDir = Join-Path $root 'plugins\jira-flow'
  $vibeDir = Join-Path $root 'plugins\dsh-vibe-reader'
  $mealDir = Join-Path $root 'plugins\meal-panel'
  $recentsDir = Join-Path $root 'plugins\dsh-sidebar-recents'

  if (-not $SkipBuild) {
    Invoke-Step 'build dsh-project-package' $node @('scripts/build.mjs') $projectDir 120
    Invoke-Step 'build jira-flow' $node @('scripts/build.mjs') $jiraDir 180
    Invoke-Step 'build dsh-sidebar-recents' $node @('scripts/build.mjs') $recentsDir 120
  }

  $projectTests = Get-ChildItem -LiteralPath (Join-Path $projectDir 'tests') -Filter '*.test.mjs' | Sort-Object Name | ForEach-Object { "tests/$($_.Name)" }
  Invoke-Step 'tests: dsh-project-package' $node (@('--test') + $projectTests) $projectDir 120

  $codexPackage = Read-PackageJson $codexDir
  $codexCommand = (($codexPackage.scripts.test -split '&&')[0]).Trim()
  $codexParts = $codexCommand -split '\s+'
  if ($codexParts[0] -ne 'node' -or $codexParts[1] -ne '--test') {
    throw "Unexpected codex-monitor test command: $codexCommand"
  }
  Invoke-Step 'tests: codex-monitor (Desktop Node)' $desktopNode $codexParts[1..($codexParts.Length - 1)] $codexDir 240

  Invoke-Step 'typecheck jira-flow' $node @('node_modules/typescript/bin/tsc', '--noEmit') $jiraDir 180
  $jiraTests = Get-ChildItem -LiteralPath (Join-Path $jiraDir 'tests') -Filter '*.test.mjs' | Sort-Object Name | ForEach-Object { "tests/$($_.Name)" }
  Invoke-Step 'tests: jira-flow' $node (@('--test', '--test-timeout=20000') + $jiraTests) $jiraDir 240

  Invoke-Step 'tests: dsh-vibe-reader' $node @('--test') $vibeDir 180
  Invoke-Step 'tests: meal-panel reminder' $node @('test/reminder.mjs') $mealDir 120
  Invoke-Step 'tests: meal-panel batch' $node @('test/batch.mjs') $mealDir 120
  Invoke-Step 'tests: meal-panel popover layout' $node @('test/popover.mjs') $mealDir 120

  Invoke-Step 'tests: dsh-sidebar-recents' $node @('tests/run-tests.js') $recentsDir 120
  Invoke-Step 'check dsh-sidebar-recents dist' $node @('scripts/check-dist.mjs') $recentsDir 60

  if (-not $SkipCompatibility) {
    $pwsh = (Get-Command pwsh -ErrorAction Stop | Select-Object -First 1).Source
    Invoke-Step 'DSH 0.3 compatibility contracts' $pwsh @(
      '-NoProfile', '-File', (Join-Path $root 'scripts\Check-DshCompatibility.ps1'),
      '-DesktopDirectory', $DesktopDirectory
    ) $root 120
  }

  if (-not $SkipInstallCheck) {
    $profilePath = Join-Path $DshHome 'profiles\desktop\package.json'
    if (-not (Test-Path -LiteralPath $profilePath -PathType Leaf)) {
      Write-Host "`nSKIP install copies: desktop profile not found at $profilePath" -ForegroundColor Yellow
    } else {
      $profile = Get-Content -LiteralPath $profilePath -Raw | ConvertFrom-Json
      $checks = @(
        [pscustomobject]@{ Name = 'dsh-project-package'; Source = 'plugins\dsh-project-package'; Files = @('package.json', 'README.md', 'dist\plugin.js', 'dist\runtime.js', 'dist\client.js', 'dist\panel.js') }
        [pscustomobject]@{ Name = 'dsh-sidebar-recents'; Source = 'plugins\dsh-sidebar-recents'; Files = @('package.json', 'README.md', 'dist\plugin.js', 'dist\client.js') }
        [pscustomobject]@{ Name = 'codex-monitor'; Source = 'plugins\codex-monitor'; Files = @('client.js', 'package.json') }
        [pscustomobject]@{ Name = 'dsh-jira-flow'; Source = 'plugins\jira-flow'; Files = @('dist\client.js', 'package.json') }
        [pscustomobject]@{ Name = 'dsh-vibe-reader'; Source = 'plugins\dsh-vibe-reader'; Files = @('client.js', 'package.json') }
        [pscustomobject]@{ Name = '@local/dsh-meal-panel'; Source = 'plugins\meal-panel'; Files = @('client.js', 'package.json') }
      )
      foreach ($check in $checks) {
        $linkValue = $profile.dependencies.PSObject.Properties[$check.Name]?.Value
        if (-not $linkValue -or -not ([string]$linkValue).StartsWith('link:')) {
          Write-Host "SKIP install copy: $($check.Name) is not a link in the desktop profile" -ForegroundColor Yellow
          continue
        }
        $installPath = [string]$linkValue -replace '^link:', ''
        if (-not [IO.Path]::IsPathRooted($installPath)) {
          $installPath = Join-Path (Split-Path -Parent $profilePath) $installPath
        }
        $installPath = [IO.Path]::GetFullPath($installPath)
        $sourcePath = Join-Path $root $check.Source
        $differences = [System.Collections.Generic.List[string]]::new()
        foreach ($relative in $check.Files) {
          $sourceFile = Join-Path $sourcePath $relative
          $installFile = Join-Path $installPath $relative
          if (-not (Test-Path -LiteralPath $sourceFile -PathType Leaf)) {
            $differences.Add("source missing: $relative")
            continue
          }
          if (-not (Test-Path -LiteralPath $installFile -PathType Leaf)) {
            $differences.Add("installed missing: $relative")
            continue
          }
          if ((Get-FileHash -LiteralPath $sourceFile -Algorithm SHA256).Hash -ne
              (Get-FileHash -LiteralPath $installFile -Algorithm SHA256).Hash) {
            $differences.Add("different: $relative")
          }
        }
        if ($differences.Count -gt 0) {
          $script:failures.Add("install copy $($check.Name): " + ($differences -join ', '))
          Write-Host "`nFAIL install copy: $($check.Name) ($installPath)" -ForegroundColor Red
          $differences | ForEach-Object { Write-Host "  $_" -ForegroundColor Red }
        } else {
          Write-Host "`nPASS install copy: $($check.Name) ($installPath)" -ForegroundColor Green
        }
      }
    }
  }
} finally {
  if ($null -eq $previousElectron) {
    Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
  } else {
    $env:ELECTRON_RUN_AS_NODE = $previousElectron
  }
}

if ($failures.Count -gt 0) {
  Write-Host "`n$($failures.Count) check(s) failed:" -ForegroundColor Red
  foreach ($failure in $failures) { Write-Host "  - $failure" -ForegroundColor Red }
  exit 1
}
Write-Host "`nAll local plugin checks passed." -ForegroundColor Green
