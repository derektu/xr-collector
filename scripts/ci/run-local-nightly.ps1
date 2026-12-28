<#
.SYNOPSIS
Runs the scheduled local Windows nightly verification suite for XR Collector and reports results
through scripts/ci/nightly-report.mjs.

.DESCRIPTION
Designed for Windows PowerShell 5.1+ and PowerShell 7+ in a dedicated clean checkout. Acquires a
per-checkout lock, verifies the working tree is clean before synchronizing one-way to
origin/<Branch>, skips when that commit has already been reported (unless -Force is set), checks
Node major version against .nvmrc after sync, executes all Windows verification stages, cleans up
lingering workspace processes, and writes a stage summary JSON for nightly-report.mjs.
#>
[CmdletBinding()]
param(
  [string]$WorkDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,
  [string]$Repo = 'derektu/xr-collector',
  [string]$Branch = 'main',
  [string]$HostLabel = 'win32-x64 (local)',
  [string]$NpmRegistry = '',
  [string]$NpmCache = '',
  [int]$WebJobs = 3,
  [int]$RetentionDays = 14,
  [switch]$Force,
  [switch]$SkipReport
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {
  $null = $_
}

$WorkDir = (Resolve-Path $WorkDir).Path
Set-Location $WorkDir

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$localDir = Join-Path $WorkDir '.local'
$logsRoot = Join-Path $localDir 'nightly-logs'
$stateFile = Join-Path $localDir 'nightly-state.json'
$lockFile = Join-Path $localDir 'nightly.lock'
$runDir = Join-Path $logsRoot $stamp
$runEvidenceDir = Join-Path $runDir 'evidence'
$jobsFile = Join-Path $runDir 'jobs.json'
$logFile = Join-Path $logsRoot "$stamp.log"
$relativeLogPath = ".local/nightly-logs/$stamp.log"
$relativeEvidenceDir = ".local/nightly-logs/$stamp/evidence"
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

New-Item -ItemType Directory -Path $logsRoot -Force | Out-Null

function Write-NightlyLog {
  param([string]$Message)
  $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $Message"
  Write-Host $line
  [System.IO.File]::AppendAllText($logFile, "$line`r`n", $utf8NoBom)
}

function Write-Utf8NoBomFile {
  param([string]$Path, [string]$Content)
  $parent = Split-Path -Parent $Path
  if ($parent -and -not (Test-Path $parent)) {
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
  }
  [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

function Acquire-NightlyLock {
  for ($attempt = 0; $attempt -lt 2; $attempt++) {
    try {
      $stream = [System.IO.File]::Open(
        $lockFile,
        [System.IO.FileMode]::CreateNew,
        [System.IO.FileAccess]::Write,
        [System.IO.FileShare]::None
      )
      try {
        $bytes = $utf8NoBom.GetBytes("$PID`n")
        $stream.Write($bytes, 0, $bytes.Length)
      } finally {
        $stream.Dispose()
      }
      return $true
    } catch [System.IO.IOException] {
      $existingPidText = ''
      try {
        $existingPidText = (Get-Content -Path $lockFile -Raw -ErrorAction Stop).Trim()
      } catch {
        $existingPidText = ''
      }
      $existingPid = 0
      if ([int]::TryParse($existingPidText, [ref]$existingPid) -and $existingPid -gt 0) {
        if (Get-Process -Id $existingPid -ErrorAction SilentlyContinue) {
          Write-NightlyLog "ERROR: another nightly run (PID $existingPid) already holds $lockFile; exiting."
          return $false
        }
      }
      Remove-Item -Path $lockFile -Force -ErrorAction SilentlyContinue
    }
  }
  Write-NightlyLog "ERROR: unable to acquire lock $lockFile."
  return $false
}

function Release-NightlyLock {
  if (-not (Test-Path $lockFile)) { return }
  try {
    $holder = (Get-Content -Path $lockFile -Raw -ErrorAction SilentlyContinue).Trim()
    if ($holder -eq [string]$PID) {
      Remove-Item -Path $lockFile -Force -ErrorAction SilentlyContinue
    }
  } catch {
    $null = $_
  }
}

function Invoke-LoggedCommand {
  param(
    [string]$Executable,
    [string[]]$Arguments = @()
  )
  Write-NightlyLog "RUN: $Executable $($Arguments -join ' ')"
  $previousPreference = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $Executable @Arguments 2>&1 | ForEach-Object {
      $text = if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.ToString() } else { [string]$_ }
      Write-Host $text
      [System.IO.File]::AppendAllText($logFile, "$text`r`n", $utf8NoBom)
    }
    return $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previousPreference
  }
}

function Get-ProtectedAncestorPids {
  $protected = [System.Collections.Generic.HashSet[int]]::new()
  $table = @{}
  try {
    foreach ($proc in Get-CimInstance Win32_Process) {
      $table[[int]$proc.ProcessId] = [int]$proc.ParentProcessId
    }
  } catch {
    [void]$protected.Add($PID)
    return $protected
  }
  $current = $PID
  while ($current -gt 0 -and $protected.Add($current)) {
    if ($table.ContainsKey($current)) {
      $current = $table[$current]
    } else {
      break
    }
  }
  return $protected
}

function Stop-WorkspaceProcesses {
  $protected = Get-ProtectedAncestorPids
  $prefixLower = $WorkDir.TrimEnd('\', '/').ToLowerInvariant() + '\'
  $cmdPattern = "(?:^|[\s`"'])$([regex]::Escape($prefixLower))"
  try {
    $candidates = @(Get-CimInstance Win32_Process | Where-Object {
      if ($protected.Contains([int]$_.ProcessId)) { return $false }
      $exe = if ($_.ExecutablePath) { $_.ExecutablePath.ToLowerInvariant() } else { '' }
      $cmd = if ($_.CommandLine) { $_.CommandLine.ToLowerInvariant() } else { '' }
      ($exe -and $exe.StartsWith($prefixLower)) -or ($cmd -and ($cmd -match $cmdPattern))
    })
    foreach ($proc in $candidates) {
      Write-NightlyLog "Cleanup: terminating lingering workspace process PID=$($proc.ProcessId) ($($proc.Name))"
      try {
        & taskkill.exe /PID $proc.ProcessId /T /F 2>$null | Out-Null
      } catch {
        Write-NightlyLog "Cleanup note: taskkill for PID=$($proc.ProcessId) threw: $($_.Exception.Message)"
      }
    }
  } catch {
    Write-NightlyLog "Cleanup warning: unable to enumerate workspace processes: $($_.Exception.Message)"
  }
}

function Remove-OldEntries {
  param([string]$Directory, [int]$Days)
  if (-not (Test-Path $Directory)) { return }
  $cutoff = (Get-Date).AddDays(-$Days)
  Get-ChildItem -Path $Directory -Force | Where-Object { $_.LastWriteTime -lt $cutoff } | ForEach-Object {
    try {
      Remove-Item -Path $_.FullName -Recurse -Force
      Write-NightlyLog "Retention cleanup removed: $($_.FullName)"
    } catch {
      Write-NightlyLog "Retention cleanup warning for $($_.FullName): $($_.Exception.Message)"
    }
  }
}

function Copy-FlowEvidence {
  param([string]$LabelPrefix, [string]$DestinationDir)
  $artifactsRoot = Join-Path $localDir 'ticket-artifacts\nightly'
  if (-not (Test-Path $artifactsRoot)) { return }
  $matchedDirs = @(Get-ChildItem -Path $artifactsRoot -Directory -Filter "$LabelPrefix*" -ErrorAction SilentlyContinue)
  if ($matchedDirs.Count -eq 0) { return }
  New-Item -ItemType Directory -Path $DestinationDir -Force | Out-Null
  foreach ($dir in $matchedDirs) {
    try {
      Copy-Item -Path $dir.FullName -Destination (Join-Path $DestinationDir $dir.Name) -Recurse -Force
    } catch {
      Write-NightlyLog "Warning: failed to copy flow evidence $($dir.FullName): $($_.Exception.Message)"
    }
  }
}

function Assert-CleanCheckout {
  $statusOutput = (& git status --porcelain 2>&1 | Out-String).Trim()
  if ($LASTEXITCODE -ne 0) {
    throw "git status --porcelain failed with exit code $LASTEXITCODE"
  }
  if ($statusOutput) {
    throw "Refusing to reset a dirty checkout; run this script only in a dedicated clean nightly checkout."
  }
}

function Test-NodeMajorVersion {
  $nvmrcPath = Join-Path $WorkDir '.nvmrc'
  if (-not (Test-Path $nvmrcPath)) {
    Write-NightlyLog "ERROR: .nvmrc not found at $nvmrcPath"
    return $false
  }
  $expectedNode = (Get-Content -Path $nvmrcPath -Raw).Trim()
  $actualNodeRaw = (& node -v 2>&1 | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $actualNodeRaw) {
    Write-NightlyLog "ERROR: unable to read node version."
    return $false
  }
  $actualNode = $actualNodeRaw.TrimStart('v')
  $expectedMajor = ($expectedNode -split '\.')[0]
  $actualMajor = ($actualNode -split '\.')[0]
  if ($actualMajor -ne $expectedMajor) {
    Write-NightlyLog "ERROR: Node major version mismatch. Expected $expectedMajor.x (.nvmrc pins $expectedNode), got $actualNodeRaw."
    return $false
  }
  if ($actualNode -ne $expectedNode) {
    Write-NightlyLog "Note: Node $actualNodeRaw matches major $expectedMajor (.nvmrc pins $expectedNode)."
  } else {
    Write-NightlyLog "Node version OK: $actualNodeRaw"
  }
  return $true
}

function Invoke-Stage {
  param(
    [string]$Name,
    [scriptblock]$Action
  )
  Write-NightlyLog "=== Stage: $Name ==="
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $passed = $false
  $note = ''
  try {
    $result = & $Action
    if ($result -is [array] -and $result.Length -gt 0) {
      $result = $result[-1]
    }
    if ($result -is [int]) {
      $passed = ($result -eq 0)
      if (-not $passed) { $note = "exit code $result" }
    } elseif ($result -is [bool]) {
      $passed = $result
    } else {
      $passed = ($LASTEXITCODE -eq 0)
      if (-not $passed) { $note = "exit code $LASTEXITCODE" }
    }
  } catch {
    $passed = $false
    $note = $_.Exception.Message
    Write-NightlyLog "Stage exception in ${Name}: $note"
  }
  $sw.Stop()
  $conclusion = if ($passed) { 'success' } else { 'failure' }
  $duration = [Math]::Round($sw.Elapsed.TotalSeconds, 1)
  Write-NightlyLog "=== Stage result: $Name -> $conclusion (${duration}s) ==="
  $entry = [ordered]@{
    name = $Name
    conclusion = $conclusion
    durationSeconds = $duration
  }
  if (-not $passed -and $note) {
    $entry.log = $note
  }
  $stages.Add($entry)
  return $passed
}

function Add-SkippedStage {
  param([string]$Name)
  $stages.Add([ordered]@{
    name = $Name
    conclusion = 'skipped'
    durationSeconds = 0
  })
}

function Add-AllVerificationSkippedStages {
  Add-SkippedStage 'Verify (win32-x64)'
  Add-SkippedStage 'Verify skill tests (win32-x64)'
  Add-SkippedStage 'Startup (dev, win32-x64)'
  Add-SkippedStage 'Web flows (win32-x64)'
  Add-SkippedStage 'Desktop flows (win32-x64)'
  Add-SkippedStage 'Package and startup (win32-x64)'
}

function Report-AndUpdateState {
  param(
    [string]$CommitSha,
    [bool]$AllPassed
  )
  $summary = [ordered]@{
    repo = $Repo
    branch = $Branch
    sha = $CommitSha
    hostLabel = $HostLabel
    finishedAt = (Get-Date).ToUniversalTime().ToString('o')
    jobs = @($stages)
  }
  Write-Utf8NoBomFile -Path $jobsFile -Content ($summary | ConvertTo-Json -Depth 5)

  if ($SkipReport) {
    Write-NightlyLog 'SkipReport is set; skipped nightly-report.mjs and did not advance nightly-state.json.'
    return $true
  }

  $projectOwner = ($Repo -split '/')[0]
  $savedEnv = @{
    JOBS_FILE = $env:JOBS_FILE
    RESULTS_DIR = $env:RESULTS_DIR
    GITHUB_REPOSITORY = $env:GITHUB_REPOSITORY
    REF_NAME = $env:REF_NAME
    SHA = $env:SHA
    HOST_LABEL = $env:HOST_LABEL
    LOG_PATH = $env:LOG_PATH
    EVIDENCE_DIR = $env:EVIDENCE_DIR
    PROJECT_OWNER = $env:PROJECT_OWNER
    PROJECT_NUMBER = $env:PROJECT_NUMBER
  }
  $env:JOBS_FILE = $jobsFile
  $env:RESULTS_DIR = $runEvidenceDir
  $env:GITHUB_REPOSITORY = $Repo
  $env:REF_NAME = $Branch
  $env:SHA = $CommitSha
  $env:HOST_LABEL = $HostLabel
  $env:LOG_PATH = $relativeLogPath
  $env:EVIDENCE_DIR = $relativeEvidenceDir
  $env:PROJECT_OWNER = $projectOwner
  $env:PROJECT_NUMBER = '3'
  try {
    $reportCode = Invoke-LoggedCommand -Executable 'node' -Arguments @('scripts/ci/nightly-report.mjs')
    $reportSucceeded = ($reportCode -eq 0)
  } finally {
    foreach ($key in $savedEnv.Keys) {
      if ($null -eq $savedEnv[$key]) {
        Remove-Item "Env:$key" -ErrorAction SilentlyContinue
      } else {
        Set-Item "Env:$key" -Value $savedEnv[$key]
      }
    }
  }

  if ($reportSucceeded) {
    $statePayload = [ordered]@{
      lastRunSha = $CommitSha
      lastRunAt = (Get-Date).ToUniversalTime().ToString('o')
      passed = $AllPassed
    }
    Write-Utf8NoBomFile -Path $stateFile -Content ($statePayload | ConvertTo-Json -Depth 3)
  } else {
    Write-NightlyLog 'ERROR: nightly-report.mjs failed; nightly-state.json was not advanced.'
  }
  return $reportSucceeded
}

if (-not (Acquire-NightlyLock)) {
  exit 1
}

try {
  Write-NightlyLog "Starting local Windows nightly in $WorkDir (repo=$Repo, branch=$Branch, host=$HostLabel)"

  Assert-CleanCheckout

  Remove-OldEntries -Directory $logsRoot -Days $RetentionDays
  Remove-OldEntries -Directory (Join-Path $localDir 'ticket-artifacts\nightly') -Days $RetentionDays

  New-Item -ItemType Directory -Path $runEvidenceDir -Force | Out-Null
  $stages = [System.Collections.Generic.List[object]]::new()

  $fallbackSha = (& git rev-parse HEAD 2>&1 | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $fallbackSha) { $fallbackSha = '0000000' }
  $sha = $fallbackSha
  $syncPassed = $false

  $fetchCode = Invoke-LoggedCommand -Executable 'git' -Arguments @('fetch', 'origin', $Branch)
  if ($fetchCode -ne 0) {
    $stages.Add([ordered]@{
      name = 'Sync repository (win32-x64)'
      conclusion = 'failure'
      durationSeconds = 0
      log = "git fetch exited with $fetchCode"
    })
  } else {
    $resolvedSha = (& git rev-parse "origin/$Branch" 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $resolvedSha) {
      $stages.Add([ordered]@{
        name = 'Sync repository (win32-x64)'
        conclusion = 'failure'
        durationSeconds = 0
        log = "unable to resolve origin/$Branch"
      })
    } else {
      $sha = $resolvedSha
      if (-not $Force -and (Test-Path $stateFile)) {
        try {
          $previousState = Get-Content -Path $stateFile -Raw | ConvertFrom-Json
          if ($previousState.PSObject.Properties['lastRunSha'] -and $previousState.lastRunSha -eq $sha) {
            Write-NightlyLog "Commit $sha on origin/$Branch was already verified; skipping (pass -Force to rerun)."
            exit 0
          }
        } catch {
          Write-NightlyLog "Warning: unreadable nightly state file $stateFile; continuing with run."
        }
      }

      $syncPassed = Invoke-Stage -Name 'Sync repository (win32-x64)' -Action {
        $code = Invoke-LoggedCommand -Executable 'git' -Arguments @('reset', '--hard', "origin/$Branch")
        if ($code -ne 0) { return $code }
        return (Invoke-LoggedCommand -Executable 'git' -Arguments @('clean', '-fd', '-e', '.local'))
      }
    }
  }

  if (-not $syncPassed) {
    Add-SkippedStage 'Install dependencies and runtimes (win32-x64)'
    Add-AllVerificationSkippedStages
  } else {
    if ($NpmRegistry) {
      $env:npm_config_registry = $NpmRegistry
      Write-NightlyLog 'Configured npm_config_registry from -NpmRegistry.'
    }
    if ($NpmCache) {
      $env:npm_config_cache = $NpmCache
      Write-NightlyLog 'Configured npm_config_cache from -NpmCache.'
    }

    $verifyPassed = $false
    try {
      $setupPassed = Invoke-Stage -Name 'Install dependencies and runtimes (win32-x64)' -Action {
        if (-not (Test-NodeMajorVersion)) { return $false }
        $code = Invoke-LoggedCommand -Executable 'npm.cmd' -Arguments @('ci', '--prefer-offline')
        if ($code -ne 0) { return $code }
        $code = Invoke-LoggedCommand -Executable 'npm.cmd' -Arguments @('run', 'prepare:runtime', '--', 'win')
        if ($code -ne 0) { return $code }
        $code = Invoke-LoggedCommand -Executable 'node' -Arguments @('node_modules/electron/install.js')
        if ($code -ne 0) { return $code }
        return (Invoke-LoggedCommand -Executable 'node' -Arguments @('node_modules/playwright/cli.js', 'install', 'chromium'))
      }

      if (-not $setupPassed) {
        Add-AllVerificationSkippedStages
      } else {
        $verifyPassed = Invoke-Stage -Name 'Verify (win32-x64)' -Action {
          $prevRandom = $env:PBT_RANDOM
          $prevRuns = $env:PBT_RUNS
          $env:PBT_RANDOM = '1'
          $env:PBT_RUNS = '500'
          try {
            return (Invoke-LoggedCommand -Executable 'npm.cmd' -Arguments @('run', 'verify'))
          } finally {
            if ($null -eq $prevRandom) { Remove-Item Env:PBT_RANDOM -ErrorAction SilentlyContinue } else { $env:PBT_RANDOM = $prevRandom }
            if ($null -eq $prevRuns) { Remove-Item Env:PBT_RUNS -ErrorAction SilentlyContinue } else { $env:PBT_RUNS = $prevRuns }
          }
        }

        [void](Invoke-Stage -Name 'Verify skill tests (win32-x64)' -Action {
          return (Invoke-LoggedCommand -Executable 'npm.cmd' -Arguments @('run', 'test:verify-skill'))
        })

        $buildReady = $verifyPassed
        if (-not $buildReady) {
          Write-NightlyLog 'Verify failed before or during build; running npm run build before dev startup and Desktop flows.'
          $buildReady = ((Invoke-LoggedCommand -Executable 'npm.cmd' -Arguments @('run', 'build')) -eq 0)
        }

        if ($buildReady) {
          [void](Invoke-Stage -Name 'Startup (dev, win32-x64)' -Action {
            $ev = Join-Path $runEvidenceDir 'startup-dev'
            return (Invoke-LoggedCommand -Executable 'node' -Arguments @('.claude/skills/verify/scripts/startup.mjs', '--evidence', $ev))
          })
        } else {
          Add-SkippedStage 'Startup (dev, win32-x64)'
        }

        $webLabel = "$stamp-web"
        [void](Invoke-Stage -Name 'Web flows (win32-x64)' -Action {
          $code = Invoke-LoggedCommand -Executable 'node' -Arguments @(
            '.claude/skills/verify/scripts/verify.mjs', 'flows', 'run',
            '--web', '--jobs', [string]$WebJobs, '--issue', 'nightly', '--label', $webLabel
          )
          Copy-FlowEvidence -LabelPrefix $webLabel -DestinationDir (Join-Path $runEvidenceDir 'web')
          return $code
        })

        if ($buildReady) {
          $desktopLabel = "$stamp-desktop"
          [void](Invoke-Stage -Name 'Desktop flows (win32-x64)' -Action {
            $code = Invoke-LoggedCommand -Executable 'node' -Arguments @(
              '.claude/skills/verify/scripts/verify.mjs', 'flows', 'run',
              '--desktop', '--issue', 'nightly', '--label', $desktopLabel
            )
            Copy-FlowEvidence -LabelPrefix $desktopLabel -DestinationDir (Join-Path $runEvidenceDir 'desktop')
            return $code
          })
        } else {
          Add-SkippedStage 'Desktop flows (win32-x64)'
        }

        [void](Invoke-Stage -Name 'Package and startup (win32-x64)' -Action {
          $releaseDir = Join-Path $WorkDir 'release'
          if (Test-Path $releaseDir) {
            Remove-Item -Path $releaseDir -Recurse -Force
          }
          $code = Invoke-LoggedCommand -Executable 'npm.cmd' -Arguments @('run', 'package:win')
          if ($code -ne 0) { return $code }
          $ev = Join-Path $runEvidenceDir 'startup-packaged'
          return (Invoke-LoggedCommand -Executable 'node' -Arguments @(
            '.claude/skills/verify/scripts/startup.mjs',
            '--app', 'release\win-unpacked\XR Collector.exe',
            '--evidence', $ev
          ))
        })
      }
    } finally {
      Stop-WorkspaceProcesses
    }
  }

  $allPassed = ($stages.Count -gt 0) -and (@($stages | Where-Object { $_.conclusion -ne 'success' }).Count -eq 0)
  $reportSucceeded = Report-AndUpdateState -CommitSha $sha -AllPassed $allPassed

  if ($allPassed -and $reportSucceeded) {
    Write-NightlyLog "Local Windows nightly PASSED for $sha."
    exit 0
  }
  Write-NightlyLog "Local Windows nightly FAILED for $sha."
  exit 1
} finally {
  Release-NightlyLock
}
