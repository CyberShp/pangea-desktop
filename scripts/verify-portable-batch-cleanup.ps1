$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$Updater = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../build/apply-portable-update.ps1'))
$Tokens=$null; $Errors=$null
$Ast = [Management.Automation.Language.Parser]::ParseFile($Updater, [ref]$Tokens, [ref]$Errors)
if ($Errors.Count) { throw ($Errors | Out-String) }
foreach ($Function in $Ast.FindAll({param($Node) $Node -is [Management.Automation.Language.FunctionDefinitionAst]}, $true)) { Invoke-Expression $Function.Extent.Text }

# Cross-platform policy checks. A directory scan must never confer permission
# to stop a process, even if a known runtime happens to hold the handle.
$script:ActiveProgramRoot=Join-Path ([IO.Path]::GetTempPath()) 'fixture/versions/vabcdef123456'
$Session=[Diagnostics.Process]::GetCurrentProcess().SessionId
function New-HolderFixture {
  param([int]$ProcessId, [string]$Path)
  return [pscustomobject]@{
    Id=$ProcessId; Created=[long](1000+$ProcessId)
    Name=[IO.Path]::GetFileNameWithoutExtension($Path); Executable=$Path
    Critical=$false; SameUser=$true; Session=$Session
  }
}
function Assert-Protected {
  param($Holder,$Owned, [int[]]$ServiceIds=@(), [int[]]$ProtectedIds=@())
  if ((Get-UpdateHolderPolicy $Holder $Owned $ServiceIds $ProtectedIds) -ne 'protected') {
    throw "Unexpected authorization for $($Holder.Executable), process $($Holder.Id)"
  }
}

$Counter=30
$script:FixtureHolders=@()
foreach ($Name in @('DSH','DSH Desktop','node','python','pythonw','bun','cmd','powershell','pwsh',
    'WindowsTerminal','OpenConsole','TGitCache','explorer','Code','electron','PANGEA Desktop','opencode',
    'nga','codeagent','codeagentcli','claude','uv','uvx','SGTool')) {
  $Counter++
  $Holder=New-HolderFixture $Counter (Join-Path ([IO.Path]::GetTempPath()) "external/$Name.exe")
  Assert-Protected $Holder @()
  Assert-Protected $Holder @($Holder)
  $script:FixtureHolders+=$Holder
}
foreach ($Relative in @('launch-root/python.exe','local-skills/node.exe','resources/node.exe','terminal.exe')) {
  $Holder=New-HolderFixture 220 (Join-Path $script:ActiveProgramRoot $Relative)
  Assert-Protected $Holder @($Holder)
}
Write-Output 'PASS: external DSH, shells, all named runtimes and project binaries remain protected'

foreach ($Relative in @('PANGEA Desktop.exe','resources/app/node_modules/node/bin/node.exe',
                         'resources/pangea-python/python.exe','resources/pangea-python/pythonw.exe')) {
  $Holder=New-HolderFixture 110 (Join-Path $script:ActiveProgramRoot $Relative)
  $Owned=@($Holder | Select-Object *)
  if ((Get-UpdateHolderPolicy $Holder $Owned @() @()) -ne 'owned') { throw "Packaged runtime missing from eligibility: $Relative" }
  Assert-Protected $Holder @()
  Assert-Protected $Holder $Owned @($Holder.Id)
  Assert-Protected $Holder $Owned @() @($Holder.Id)
  foreach ($Field in @('Id','Created','Session','Name','Executable','Critical','SameUser')) {
    $Other=$Holder | Select-Object *
    switch ($Field) {
      'Name' { $Other.Name='DSH' }
      'Executable' { $Other.Executable=Join-Path ([IO.Path]::GetTempPath()) ('another-version/'+$Relative) }
      'Critical' { $Other.Critical=$true }
      'SameUser' { $Other.SameUser=$false }
      default { $Other.$Field++ }
    }
    Assert-Protected $Other $Owned
  }
}
$Date=[DateTime]::UtcNow
$Row=[pscustomobject]@{CreationDate=$Date}
if (-not (Test-PortableProcessRow $Row ($Date.ToFileTimeUtc()+9)) -or
    (Test-PortableProcessRow $Row $Date.AddSeconds(1).ToFileTimeUtc()) -or
    (Test-PortableProcessRow ([pscustomobject]@{}) $Date.ToFileTimeUtc())) { throw 'Stale PID snapshot accepted or valid snapshot rejected.' }
Write-Output 'PASS: exact bundled runtime and captured instance identity required, including process birth time'

# Include an unrelated terminal launched by Desktop as well as an independent
# DSH. A path match must not extend ownership through either process.
& {
  $Desktop=Join-Path $script:ActiveProgramRoot 'PANGEA Desktop.exe'
  $Node=Join-Path $script:ActiveProgramRoot 'resources/app/node_modules/node/bin/node.exe'
  $Python=Join-Path $script:ActiveProgramRoot 'resources/pangea-python/python.exe'
  $External=Join-Path ([IO.Path]::GetTempPath()) 'DSH.exe'
  $Processes=@{}
  function Add-ProcessFixture([int]$Id,[int]$ParentId,[string]$Executable,[int]$ReuseOffset=0) {
    $Born=$Date.AddSeconds($Id)
    $Processes[$Id]=[pscustomobject]@{Path=$Executable;StartTime=$Born.AddSeconds($ReuseOffset)}
    return [pscustomobject]@{ProcessId=$Id;ParentProcessId=$ParentId;CreationDate=$Born}
  }
  function Get-Process([int]$Id) { return $Processes[$Id] }
  $Rows=@(
    Add-ProcessFixture 300 0 $Desktop
    Add-ProcessFixture 302 301 $Python
    Add-ProcessFixture 301 300 $Node
    Add-ProcessFixture 303 300 $External
    Add-ProcessFixture 304 303 $Node
    Add-ProcessFixture 305 0 $External
    Add-ProcessFixture 306 305 $Node
    Add-ProcessFixture 307 300 $Node 1
    Add-ProcessFixture 308 307 $Python
    Add-ProcessFixture 309 0 $Desktop
    Add-ProcessFixture 310 309 $Node
  )
  $Descendants=@(Get-OwnedUpdateProcesses 300 $Desktop -ProcessRows $Rows)
  if (($Descendants.Id -join ',') -ne '301,302') { throw 'Ownership crossed an external parent, another Desktop instance, or a stale PID.' }
  if (@(Get-OwnedUpdateProcesses 305 $External -ProcessRows $Rows).Count) { throw 'Independent DSH was accepted as Desktop.' }
}
Write-Output 'PASS: only this Desktop instance and uninterrupted bundled runtime descendants qualify'

$script:ScanCalls=0; $script:StopCalls=0; $script:FixtureLogs=@()
$script:OwnedUpdateProcesses=$Owned
$script:FixtureHolders+=$Holder
function Set-UpdateStage { param($Message,$Percent,$Stage) }
function Write-UpdateLog { param($Message) $script:FixtureLogs+=$Message }
function Stop-UpdateHolder { param($Holder) $script:StopCalls++; throw 'Unexpected stop' }
function Get-UpdateLockHolders {
  param($Root, $TimeoutMilliseconds)
  $script:ScanCalls++
  if ($TimeoutMilliseconds -lt 1 -or $TimeoutMilliseconds -gt 15000) { throw 'Invalid scan budget' }
  return $script:FixtureHolders
}
$Report=Resolve-UpdateDirectoryLocks $script:ActiveProgramRoot
if ($script:StopCalls -or $script:ScanCalls -ne 1 -or $script:FixtureLogs.Count -ne $script:FixtureHolders.Count) {
  throw 'Legacy holder diagnosis modified a process or did not inspect every holder.'
}
foreach ($Entry in $script:FixtureHolders) {
  if (-not $Report.Detail.Contains("$($Entry.Name) (PID $($Entry.Id))")) {
    throw "Missing PID in diagnostic: $($Entry.Id)"
  }
}
$Expired=Resolve-UpdateDirectoryLocks $script:ActiveProgramRoot -Deadline ([DateTime]::UtcNow.AddMilliseconds(-1))
if ($script:ScanCalls -ne 1 -or $script:StopCalls -or -not $Expired.Detail.Contains('time limit')) { throw 'Expired scan must stop before touching processes.' }
Write-Output 'PASS: bounded legacy diagnostics report every holder and never stop a process'

# Exercise the real rename loop with a missing destination parent as its
# deterministic OS failure boundary. The holder releases on the second pass.
$RetryRoot=Join-Path ([IO.Path]::GetTempPath()) ('pangea-cleanup-retry-'+[guid]::NewGuid())
$Source=Join-Path $RetryRoot 'installed'
$script:RetryDestination=Join-Path $RetryRoot 'new-parent/old'
New-Item -ItemType Directory -Path $Source -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $Source 'run.json'), 'existing-run')
$script:RetryPasses=0; $script:ReleaseOnPass=2
function Write-InstallationProcesses { param($Root) }
function Resolve-UpdateDirectoryLocks {
  param($Root, $Deadline)
  $script:RetryPasses++
  if ($script:RetryPasses -eq $script:ReleaseOnPass) { [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($script:RetryDestination)) | Out-Null }
  return [pscustomobject]@{Detail='受保护占用：TGitCache (PID 23192)'}
}
try {
  Move-UpdateDirectory $Source $script:RetryDestination -ResolveLocks -TimeoutSeconds 1 -CleanupTimeoutSeconds 2
  if ($script:RetryPasses -ne 2 -or [IO.File]::ReadAllText((Join-Path $script:RetryDestination 'run.json')) -ne 'existing-run') { throw 'A later retry did not complete the rename and preserve Run data.' }
  Write-Output 'PASS: legacy recovery retries a transient lock without stopping the holder'

  $Source=Join-Path $RetryRoot 'persistent'
  New-Item -ItemType Directory -Path $Source -Force | Out-Null
  $script:RetryDestination=Join-Path $RetryRoot 'still-missing/old'
  $script:RetryPasses=0; $script:ReleaseOnPass=99
  $Failure=''; $Timer=[Diagnostics.Stopwatch]::StartNew()
  try { Move-UpdateDirectory $Source $script:RetryDestination -ResolveLocks -TimeoutSeconds 1 -CleanupTimeoutSeconds 2 -MaxCleanupPasses 3 }
  catch { $Failure=$_.Exception.Message }
  if ($script:RetryPasses -ne 3 -or $Failure -notlike '*TGitCache (PID 23192)*' -or -not (Test-Path -LiteralPath $Source)) { throw 'Legacy recovery exceeded its count, lost holder diagnostics, or changed the original installation.' }
  if ($Timer.Elapsed.TotalSeconds -gt 5) { throw 'Legacy recovery exceeded its overall time budget.' }
  Write-Output 'PASS: persistent locks stop after three passes within the time budget, preserve the original, and name the blocking process'
} finally { Remove-Item -LiteralPath $RetryRoot -Recurse -Force }
$global:LASTEXITCODE=0
