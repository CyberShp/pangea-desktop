[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$PackageDirectory,
  [Parameter(Mandatory=$true)][string]$ExpectedSha256,
  [Parameter(Mandatory=$true)][string]$Receipt
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# This test actually installs, damages its new pending version, and uninstalls.
# Never run it against a developer profile or on a persistent self-hosted runner.
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
    $env:RUNNER_OS -cne 'Windows' -or $env:RUNNER_ARCH -cne 'X64' -or
    -not [OperatingSystem]::IsWindows() -or -not [Environment]::Is64BitProcess) {
  throw 'A disposable GitHub-hosted Windows x64 runner is required.'
}

$Version = (Get-Content -LiteralPath (Join-Path $PSScriptRoot '../package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
if ($Version -cnotmatch '^\d+\.\d+\.\d+\z') { throw 'Expected the exact installer version.' }
$Setup = (Get-Item -LiteralPath (Join-Path $PackageDirectory "PANGEA-Desktop-Setup-$Version-x64.exe")).FullName
$Hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $Setup).Hash.ToLowerInvariant()
if ($ExpectedSha256 -cnotmatch '^[a-f0-9]{64}\z' -or $Hash -cne $ExpectedSha256) { throw 'Unexpected installer digest.' }

$Local = [Environment]::GetFolderPath('LocalApplicationData')
if (-not $Local -or $Local -ne $env:LOCALAPPDATA) { throw 'Unexpected runner profile.' }
$Root = Join-Path $Local 'Programs/PANGEA'
$Data = Join-Path $Local 'PANGEA-Data'
$Launcher = Join-Path $Root 'PANGEA.exe'
$Uninstaller = Join-Path $Root 'Uninstall.exe'
$StateFile = Join-Path $Root 'current.json'
$Key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\PANGEADesktop'
$Links = @(
  Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'PANGEA Desktop.lnk'
  Join-Path ([Environment]::GetFolderPath('Programs')) 'PANGEA Desktop.lnk'
)
foreach ($Path in (@($Root, $Data, $Key, $Receipt) + $Links)) {
  if (Test-Path -LiteralPath $Path) { throw "Refusing to reuse existing path: $Path" }
}

function Invoke-Program([string]$File, [string]$Argument) {
  Write-Host "Running $(Split-Path -Leaf $File) $Argument"
  $Process = Start-Process -FilePath $File -ArgumentList $Argument -WorkingDirectory (Split-Path -Parent $File) -Wait -PassThru
  if ($Process.ExitCode -ne 0) { throw "$File $Argument failed with exit code $($Process.ExitCode)." }
}

function Read-State {
  $State = Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8 | ConvertFrom-Json
  foreach ($Id in $State.active, $State.pending, $State.previous) {
    if ($Id -isnot [string] -or ($Id -and $Id -cnotmatch ('^' + [regex]::Escape($Version) + '-[0-9a-f]{12}\z'))) {
      throw 'Unexpected release ID in current.json.'
    }
  }
  return $State
}

# WScript.Shell can lose characters outside the runner's ANSI code page.
# Read the same Unicode shell link that Explorer uses, including on en-US.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

public static class ShortcutReader {
    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    private class ShellLink {}
    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellLinkW {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path,
                     int capacity, IntPtr findData, uint flags);
    }
    public static string Target(string file) {
        object link = new ShellLink();
        try {
            ((IPersistFile)link).Load(file, 0);
            var path = new StringBuilder(32768);
            ((IShellLinkW)link).GetPath(path, path.Capacity, IntPtr.Zero, 0);
            return path.ToString();
        } finally {
            Marshal.FinalReleaseComObject(link);
        }
    }
}
'@

function Install-Candidate([string]$Options = '/S') {
  Invoke-Program $Setup $Options
  $Entry = Get-ItemProperty -LiteralPath $Key
  if ($Entry.DisplayVersion -cne $Version -or $Entry.UninstallString.Trim('"') -ne $Uninstaller -or
      $Entry.InstallLocation -ne $Root -or $Entry.DataLocation -ne $Data -or
      -not (Test-Path -LiteralPath $Uninstaller -PathType Leaf)) {
    throw 'Invalid per-user uninstall entry.'
  }
  foreach ($Link in $Links) {
    if (-not (Test-Path -LiteralPath $Link -PathType Leaf)) { throw "Missing shortcut: $Link" }
    $Target = [ShortcutReader]::Target($Link)
    if ($Target -ne $Launcher -or -not (Test-Path -LiteralPath $Target -PathType Leaf)) {
      throw "Invalid shortcut $Link, expected '$Launcher', got '$Target'."
    }
  }
  & (Join-Path $PSScriptRoot 'start-acp-dev.ps1') -PackageDirectory $Root -WhatIf
  $State = Read-State
  if ($State.program -ne $Root -or $State.data -ne $Data) { throw 'Launcher and installer disagree about the paths.' }
  if (-not $State.pending -or $State.pending -ceq $State.active -or $State.trying) { throw 'No distinct pending version.' }
  return $State
}

function Invoke-Workbench([string]$Argument, [string]$Mode) {
  $Before = @(Get-ChildItem -LiteralPath $Data -Filter 'status-*.jsonl' -File | ForEach-Object FullName)
  try {
    Invoke-Program $Launcher $Argument
  } catch {
    # Only stage identifiers and stable error codes belong in public CI logs.
    foreach ($EventFile in (Get-ChildItem -LiteralPath $Data -Filter 'status-*.jsonl' -File)) {
      if ($EventFile.FullName -in $Before) { continue }
      foreach ($Line in (Get-Content -LiteralPath $EventFile.FullName -Encoding UTF8)) {
        if ($Line -cmatch '"stage":"([a-zA-Z0-9_-]{1,64})"') { Write-Host "Reached $($Matches[1])" }
        if ($Line -cmatch '"reason":"([A-Z0-9_]{1,80})"') { Write-Host "Failure code $($Matches[1])" }
        if ($Mode -ceq '--self-test' -and $Line -cmatch '"stage":"failed"') {
          if ($Line -cmatch '"suite":"(cold|navigation|spaces|restoreSpaces|extensions)"') { Write-Host "Failed suite $($Matches[1])" }
          if ($Line -cmatch '"step":"([a-zA-Z][a-zA-Z0-9_-]{0,79})"') { Write-Host "Failed step $($Matches[1])" }
          if ($Line -cmatch '"sourceLine":([1-9][0-9]{0,4})[,}]') { Write-Host "Check script line $($Matches[1])" }
          if ($Line -cmatch '"screenshot":true') { Write-Host 'A local failed.png was saved in the disposable check instance.' }
        }
      }
    }
    throw
  }
  $Logs = @(Get-ChildItem -LiteralPath $Data -Filter 'status-*.jsonl' -File | Where-Object {
    $_.FullName -notin $Before -and (Get-Content -LiteralPath $_.FullName -TotalCount 1 -Encoding UTF8 | ConvertFrom-Json).mode -ceq $Mode
  })
  if ($Logs.Count -ne 1) { throw "No unique new $Mode log." }
  return $Logs[0].FullName
}

function Confirm-Activation([string]$Id, [bool]$FirstRun) {
  $Log = Invoke-Workbench '--verify' '--verify'
  $Events = @(Get-Content -LiteralPath $Log -Encoding UTF8 | ForEach-Object { $_ | ConvertFrom-Json })
  if (($Events.stage -join ',') -cne 'start,host,window,done' -or $Events[1].firstRun -isnot [bool] -or
      $Events[1].firstRun -ne $FirstRun -or $Events[2].policyApplied -ne $true -or
      $Events[2].securityAlerts -ne 0 -or $Events[3].ok -ne $true) {
    throw 'Workbench failed to open the expected profile with its security policy.'
  }
  $State = Read-State
  if ($State.active -cne $Id -or $State.pending -or $State.trying) {
    throw "Version activation or rollback failed: expected $Id."
  }
  Write-Host "Confirmed active version $Id, first run $FirstRun"
}

$First = Install-Candidate
if ($First.active) { throw 'Unexpected previous installation.' }
Confirm-Activation $First.pending $true
$Workbench = Join-Path $Data 'instances/workbench'
$Marker = Join-Path $Workbench 'work/pangea-data/installer-ci.txt'
$Token = [guid]::NewGuid().ToString('N')
New-Item -ItemType File -Path $Marker -Value $Token | Out-Null
function Confirm-Data {
  if ((Get-Content -LiteralPath $Marker -Raw -Encoding UTF8) -cne $Token -or
      -not (Test-Path -LiteralPath (Join-Path $Workbench 'dsh/profiles/web/package.json') -PathType Leaf)) {
    throw 'The existing workbench was lost.'
  }
}

# Keep the existing product-level tests. Their isolated self-test has its own log.
$SelfTestLog = Invoke-Workbench '--check' '--self-test'

# Run the exact installer over the installed version, then make only the new
# candidate unbootable. The launcher must select the known-good ID by itself.
# Reproduce the 5.0.0 location records (only InstallLocation was registered).
$LegacyState = Read-State
$LegacyState.PSObject.Properties.Remove('program')
$LegacyState.PSObject.Properties.Remove('data')
$LegacyState | ConvertTo-Json | Set-Content -LiteralPath $StateFile -Encoding utf8NoBOM
Remove-ItemProperty -LiteralPath $Key -Name DataLocation
$Repair = Install-Candidate
if ($Repair.active -cne $First.pending) { throw 'Setup replaced the active version before the trial.' }
$CandidateNode = Join-Path $Root "versions/$($Repair.pending)/rc4/node/bin/node.exe"
Rename-Item -LiteralPath $CandidateNode -NewName 'node.exe.disabled'
Confirm-Activation $First.pending $false
Confirm-Data

function Uninstall-Candidate {
  Invoke-Program $Uninstaller '/S'
  $Deadline = [DateTime]::UtcNow.AddSeconds(90)
  do {
    $Remaining = @((@($Root, $Key) + $Links) | Where-Object { Test-Path -LiteralPath $_ })
    if (-not $Remaining.Count) { break }
    Start-Sleep -Milliseconds 300
  } while ([DateTime]::UtcNow -lt $Deadline)
  if ($Remaining.Count) { throw "Uninstall left application files or entries: $Remaining" }
  Confirm-Data
}
Uninstall-Candidate
Write-Host 'Verified removal of program, shortcuts and uninstall entry with workbench retained.'

$Reinstall = Install-Candidate
if ($Reinstall.active) { throw 'Reinstall reused an old program directory.' }
Confirm-Activation $Reinstall.pending $false
Confirm-Data
Uninstall-Candidate

# A real release appends its signed proof after Windows acceptance. Check that
# this NSIS build also runs with a trailing block, without using a signing key.
$DefaultMarker = $Marker
$Overlay = Join-Path (Split-Path -Parent $Setup) 'offline-proof-smoke.exe'
Copy-Item -LiteralPath $Setup -Destination $Overlay -ErrorAction Stop
[IO.File]::AppendAllText($Overlay, ('x' * 1500) + 'PANGEA-OFFLINE-1', [Text.Encoding]::ASCII)
$Setup = $Overlay
$Root = Join-Path $Local '自选 程序'
$Data = Join-Path $env:RUNNER_TEMP 'PANGEA 工作数据'
$Launcher = Join-Path $Root 'PANGEA.exe'
$Uninstaller = Join-Path $Root 'Uninstall.exe'
$StateFile = Join-Path $Root 'current.json'
if ((Test-Path -LiteralPath $Root) -or (Test-Path -LiteralPath $Data)) { throw 'Custom test directories must be new.' }
$Custom = Install-Candidate ('/S /DATA="' + $Data + '" /D=' + $Root)
Confirm-Activation $Custom.pending $true
$Workbench = Join-Path $Data 'instances/workbench'
$Marker = Join-Path $Workbench 'work/pangea-data/custom-ci.txt'
New-Item -ItemType File -Path $Marker -Value $Token | Out-Null
$CustomRepair = Install-Candidate
Confirm-Activation $CustomRepair.pending $false
Confirm-Data
Uninstall-Candidate
$CustomReinstall = Install-Candidate
Confirm-Activation $CustomReinstall.pending $false
Confirm-Data
if ((Get-Content -LiteralPath $DefaultMarker -Raw) -cne $Token) { throw 'The original workbench changed.' }
Write-Host 'Verified custom paths and original workbench across repair, removal and reinstallation.'
$Node = Join-Path $Root "versions/$($CustomReinstall.pending)/rc4/node/bin/node.exe"
$Lock = Get-Content -LiteralPath (Join-Path $PSScriptRoot '../rc4/components.json') -Raw -Encoding UTF8 | ConvertFrom-Json
& $Node (Join-Path $PSScriptRoot 'check-fresh-events.mjs') $SelfTestLog $Receipt $Hash $Lock.dsh
if ($LASTEXITCODE -ne 0) { throw 'Windows receipt validation failed. See the event check above.' }
