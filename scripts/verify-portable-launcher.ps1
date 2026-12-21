[CmdletBinding()]
param([string]$LauncherPath)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$OnWindows = $env:OS -eq 'Windows_NT'
$Temp = Join-Path ([IO.Path]::GetTempPath()) ('pangea-entry-' + [Guid]::NewGuid().ToString('N'))
$Root = Join-Path $Temp '带空格 PANGEA'
$State = Join-Path $Root '.pangea-switch'
$Id = 'v123456789abc'
$Version = Join-Path $Root ('versions/' + $Id)
$Update = Join-Path $Version 'resources/update'
$CurrentPath = Join-Path $State 'current.json'
$TransactionPath = Join-Path $State 'transaction.json'
$OriginalProfile = $env:PANGEA_USER_DATA_DIR
$RunDir = Join-Path $Temp 'profile/updates/run-test'
$Plan = Join-Path $RunDir 'update-plan.json'
$Arguments = [string[]]@('--safe-mode', '含空格 的参数', '', 'C:\末尾\', 'a\"b', 'normal')
$Desktop = Join-Path $Version 'PANGEA Desktop.exe'
$Helper = Join-Path $Update 'apply-portable-update.ps1'
$Manifest = Join-Path $Update 'pangea-package-manifest.json'

function Write-FixtureJson([string]$Path, $Value) {
  [IO.File]::WriteAllText($Path, (ConvertTo-Json -InputObject $Value -Depth 6), (New-Object Text.UTF8Encoding($false)))
}

function Require-Rejection([string]$Name) {
  try { $null = [Pangea.PortableLauncher]::Resolve($Root, $Arguments) }
  catch [System.Management.Automation.MethodInvocationException] { return }
  throw "Launcher accepted invalid state ($Name)."
}

try {
  foreach ($Directory in @($State, $Update, $RunDir)) { [IO.Directory]::CreateDirectory($Directory) | Out-Null }
  $env:PANGEA_USER_DATA_DIR = Join-Path $Temp 'profile'
  if ($OnWindows) {
    if (-not $LauncherPath) {
      $LauncherPath = Join-Path $Temp 'pangea-launcher.exe'
      & (Join-Path $ProjectRoot 'build/launcher/build.ps1') -Output $LauncherPath
    }
    [void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($LauncherPath))
    # This process writes the actual arguments seen after Windows command-line decoding.
    $Fixture = Join-Path $Temp 'DesktopFixture.cs'
    [IO.File]::WriteAllText($Fixture, @'
using System;
using System.IO;
public static class DesktopFixture {
    public static void Main(string[] args) {
        File.WriteAllLines("received.tmp", args);
        File.Move("received.tmp", "received.txt");
    }
}
'@)
    $Compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    & $Compiler /nologo /target:winexe "/out:$Desktop" $Fixture
    if ($LASTEXITCODE -ne 0) { throw 'Could not compile Desktop argument fixture.' }
  } else {
    # PowerShell Core can test the resolver and the recovery command without
    # invoking a Windows process. The packaged launcher is exercised on Windows.
    Add-Type -Path (Join-Path $ProjectRoot 'build/launcher/PortableLauncher.cs')
    [IO.File]::WriteAllText($Desktop, 'desktop fixture')
  }

  [IO.File]::WriteAllText($Helper, '# helper fixture')
  Write-FixtureJson $Manifest @{
    schema_version = 1; version = '3.0.35'
    files = @(@{path = 'resources/update/apply-portable-update.ps1'; sha256 = (Get-FileHash -LiteralPath $Helper).Hash.ToLowerInvariant()})
  }
  $Current = @{
    schema_version = 1; active = $Id; previous = 'legacy'; version = '3.0.35'
    manifest_sha256 = (Get-FileHash -LiteralPath $Manifest).Hash.ToLowerInvariant()
    transaction_id = [Guid]::NewGuid().ToString('N'); generation = 1
  }
  Write-FixtureJson $CurrentPath $Current
  $Resolved = [Pangea.PortableLauncher]::Resolve($Root, $Arguments)
  if ($Resolved.FileName -ne $Desktop -or $Resolved.WorkingDirectory -ne $Version -or $Resolved.UseShellExecute) {
    throw 'Wrong active version or working directory.'
  }
  if ($OnWindows) {
    $Entry = Join-Path $Root 'PANGEA Desktop.exe'
    [IO.File]::Copy($LauncherPath, $Entry)
    $Start = New-Object Diagnostics.ProcessStartInfo
    $Start.FileName = $Entry
    $Start.Arguments = $Resolved.Arguments
    $Start.UseShellExecute = $false
    $Start.WorkingDirectory = $Temp
    $Process = [Diagnostics.Process]::Start($Start)
    try {
      if (-not $Process.WaitForExit(15000)) { $Process.Kill(); $Process.WaitForExit(); throw 'Launcher did not exit.' }
      if ($Process.ExitCode -ne 0) { throw "Launcher failed with exit code $($Process.ExitCode)." }
    } finally { $Process.Dispose() }
    $Received = Join-Path $Version 'received.txt'
    $Deadline = [DateTime]::UtcNow.AddSeconds(10)
    while (-not [IO.File]::Exists($Received) -and [DateTime]::UtcNow -lt $Deadline) { Start-Sleep -Milliseconds 50 }
    $Actual = [IO.File]::ReadAllLines($Received)
    if ($Actual.Length -ne $Arguments.Length) { throw 'Argument count changed.' }
    for ($Index = 0; $Index -lt $Arguments.Length; $Index++) {
      if ($Actual[$Index] -cne $Arguments[$Index]) { throw "Argument $Index changed." }
    }
    Write-Host 'PASS: packaged launcher started the version EXE with the original arguments and working directory.'
  }

  $Current.active = '../v123456789abc'
  Write-FixtureJson $CurrentPath $Current
  Require-Rejection 'version path traversal'
  $Current.active = $Id
  Write-FixtureJson $CurrentPath $Current
  $ManifestBytes = [IO.File]::ReadAllBytes($Manifest)
  [IO.File]::AppendAllText($Manifest, ' ')
  Require-Rejection 'manifest changed'
  [IO.File]::WriteAllBytes($Manifest, $ManifestBytes)
  $Alias = Join-Path $Root 'versions/vffffffffffff'
  try {
    $Type = if ($OnWindows) { 'Junction' } else { 'SymbolicLink' }
    New-Item -ItemType $Type -Path $Alias -Target $Version | Out-Null
    $Current.active = 'vffffffffffff'
    Write-FixtureJson $CurrentPath $Current
    Require-Rejection 'version directory link'
  } finally {
    if ([IO.Directory]::Exists($Alias)) { [IO.Directory]::Delete($Alias) }
    $Current.active = $Id
    Write-FixtureJson $CurrentPath $Current
  }

  $Transaction = @{
    schema_version = 2; candidate_id = $Id; worker_pid = $PID; state = 'switching'
    worker_started_at = (Get-Process -Id $PID).StartTime.ToUniversalTime().ToString('o')
    plan_path = $Plan; manifest_sha256 = $Current.manifest_sha256
  }
  Write-FixtureJson $TransactionPath $Transaction
  $Notice = [Pangea.PortableLauncher]::Resolve($Root, $Arguments)
  if (-not $Notice.CreateNoWindow -or $Notice.UseShellExecute -or
      -not $Notice.FileName.EndsWith('powershell.exe') -or -not $Notice.Arguments.Contains('MessageBox') -or
      $Notice.Arguments.Contains('ResumeSwitch') -or $Notice.Arguments.Contains('--safe-mode')) {
    throw 'The live upgrade notice must release the root executable without starting Desktop or recovery.'
  }
  $Transaction.state = 'testing'
  $Transaction.worker_started_at = [DateTime]::UtcNow.AddDays(-1).ToString('o')
  Write-FixtureJson $TransactionPath $Transaction
  Write-FixtureJson $Plan @{schema_version = 2; install_root = $Temp}
  Require-Rejection 'wrong installation in plan'
  Write-FixtureJson $Plan @{schema_version = 2; install_root = $Root}
  $Recovery = [Pangea.PortableLauncher]::Resolve($Root, $Arguments)
  if (-not $Recovery.CreateNoWindow -or $Recovery.UseShellExecute -or
      $Recovery.WorkingDirectory -ne $RunDir -or -not $Recovery.Arguments.Contains(' -ResumeSwitch') -or
      -not $Recovery.Arguments.Contains($Plan) -or -not $Recovery.Arguments.Contains($Helper) -or
      $Recovery.Arguments.Contains('--safe-mode')) { throw 'Wrong recovery command for a reused worker PID.' }
  [IO.File]::AppendAllText($Helper, ' changed')
  Require-Rejection 'modified helper'
  $Transaction.state = 'committed'
  Write-FixtureJson $TransactionPath $Transaction
  if ([Pangea.PortableLauncher]::Resolve($Root, $Arguments).FileName -ne $Desktop) {
    throw 'Committed transaction replayed recovery.'
  }
  Write-Host 'PASS: version selection, link checks, manifest binding, live worker, recovery plan and helper identity.'
} finally {
  $env:PANGEA_USER_DATA_DIR = $OriginalProfile
  if ([IO.Directory]::Exists($Temp)) {
    # The small child may be releasing its image while its result is already visible.
    for ($Try = 0; $Try -lt 20; $Try++) {
      try { Remove-Item -LiteralPath $Temp -Force -Recurse -ErrorAction Stop; break }
      catch { if ($Try -eq 19) { throw }; Start-Sleep -Milliseconds 100 }
    }
  }
}
