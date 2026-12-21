# Filesystem-level migration, committed-pointer recovery and repeated activation.
# The separate Windows lifecycle suite covers real processes, package IO and locks.
[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$ScriptPath=Join-Path $PSScriptRoot '../build/apply-portable-update.ps1'
$Tokens=$null; $Errors=$null
$Tree=[Management.Automation.Language.Parser]::ParseFile($ScriptPath,[ref]$Tokens,[ref]$Errors)
if ($Errors.Count) { throw ($Errors | Out-String) }
foreach ($Def in $Tree.FindAll({param($N) $N -is [Management.Automation.Language.FunctionDefinitionAst]},$true)) {
  Invoke-Expression $Def.Extent.Text
}

$Sandbox=Join-Path ([IO.Path]::GetTempPath()) ('pangea-switch-'+[guid]::NewGuid().ToString('N'))
$InstallRoot=Join-Path $Sandbox '程序 [parallel]'
$UserDataRoot=Join-Path $Sandbox 'data'
$LogPath=Join-Path $Sandbox 'fixture.log'
$StartupHealthTimeoutSeconds=30
$HealthMarker=Join-Path $UserDataRoot 'updates/run-1/healthy.json'
$PlanPath=Join-Path $UserDataRoot 'updates/run-1/update-plan.json'
$script:PortableIOWorker=$true
$script:FailedStart=$false
$script:TrialStopped=$false
$Asset='launch-root/.agents/pangea/dsh.md'
$Utf8=New-Object Text.UTF8Encoding($false)
function Put([string]$Path, [string]$Value) {
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path)) | Out-Null
  [IO.File]::WriteAllText($Path,$Value,$Utf8)
}
function Check([bool]$Success,[string]$Name) { if (-not $Success) { throw $Name } }
function Reject([scriptblock]$Action,[string]$Pattern) {
  try { & $Action } catch {
    if ($_.Exception.Message -notmatch $Pattern) { throw }
    return
  }
  throw "Expected rejection matching $Pattern"
}
function Invoke-PortableIOWorker($Operation, $Arguments) {
  if ($Operation -eq 'SnapshotWorkspace') { New-PortableWorkspaceSnapshot @Arguments; return }
  if ($Operation -eq 'RestoreWorkspace') { Restore-PortableWorkspaceSnapshot @Arguments; return }
  throw "Unexpected operation $Operation"
}
function Start-PortableDesktop([string]$Executable,[string]$Marker,[string]$LaunchLog) {
  $script:LastExecutable=$Executable
  Put (Join-Path $InstallRoot $Asset) $ExpectedVersion
  Put (Join-Path $UserDataRoot 'harness/profiles/web/package.json') $ExpectedVersion
  return [Diagnostics.Process]::GetCurrentProcess()
}
function Wait-PortableDesktopHealthy {
  param($Process,$Marker,$Version,$TimeoutSeconds)
  if ($script:FailedStart) { throw 'fixture: failed trial' }
}
# Never send process-control operations to the fixture runner.
function Stop-PortableTrial($Layout,$Tx) { $script:TrialStopped=$true }
function New-FixtureSlot($Layout,[string]$Id,[string]$Version) {
  $Target=Get-VersionRoot $Layout.Root $Id
  Put (Join-Path $Target 'PANGEA Desktop.exe') "app-$Version"
  Put (Join-Path $Target 'resources/pangea-manifest.json') (@{product=@{version=$Version}}|ConvertTo-Json)
  Put (Join-Path $Target 'resources/update/pangea-launcher.exe') "launcher-$Version"
  $Hash=Get-UpdateProfileHash ($Utf8.GetBytes($Version))
  $Manifest=Join-Path $Target 'resources/update/pangea-package-manifest.json'
  Put $Manifest (@{version=$Version;files=@(@{path='resources/pangea-runtime/.agents/pangea/dsh.md';sha256=$Hash})}|ConvertTo-Json -Depth 6)
  $Receipt=[pscustomobject]@{schema_version=1;id=$Id;version=$Version;manifest_sha256=(Get-SwitchHash $Manifest)
    base_sha256=(Get-PortableRootIdentity $Layout.Active).sha256;committed=$false;generation=$Layout.Generation}
  Write-PortableTransactionJson (Join-Path $Layout.Control "$Id.json") $Receipt
  return $Receipt
}
try {
  Put (Join-Path $InstallRoot 'PANGEA Desktop.exe') 'flat-app'
  Put (Join-Path $InstallRoot 'resources/pangea-manifest.json') '{"product":{"version":"3.0.34"}}'
  Put (Join-Path $InstallRoot $Asset) '3.0.34'
  Put (Join-Path $InstallRoot 'my-unlisted-note.txt') 'must survive'
  Put (Join-Path $InstallRoot 'launch-root/pangea-data/runs/history/report.md') 'history'
  Put (Join-Path $UserDataRoot 'harness/profiles/web/package.json') '3.0.34'
  Put $PlanPath '{}'
  $TransactionContext=Get-PortableTransactionContext $InstallRoot
  $InstallRoot=$TransactionContext.InstallRoot
  $Exe=Join-Path $InstallRoot 'PANGEA Desktop.exe'
  $Layout=Get-SwitchLayout $InstallRoot
  $LegacyPlan=[pscustomobject]@{executable_name='PANGEA Desktop.exe'}
  Assert-SwitchBase $Layout $LegacyPlan
  Reject { Get-VersionRoot $InstallRoot '../invalid' } '版本目录'
  Initialize-SwitchStore $Layout
  $ExpectedVersion='3.0.35'
  $Receipt=New-FixtureSlot $Layout 'v111111111111' $ExpectedVersion
  $script:FailedStart=$true
  Reject { Invoke-PortableSwitch $Layout $Receipt } 'fixture: failed trial'
  $Pending=Get-PortableSwitch $Layout
  Check ($Pending.state -eq 'testing' -and -not [IO.File]::Exists($Layout.CurrentPath)) 'Trial was published before health'
  Check ((Restore-PortableSwitch $Layout $Pending) -eq 'restored') 'First rollback failed'
  Check ($script:TrialStopped -and [IO.File]::ReadAllText($Exe) -ceq 'flat-app') 'Original entry not restored'
  Check ([IO.File]::ReadAllText((Join-Path $InstallRoot $Asset)) -ceq '3.0.34') 'Workspace not restored'
  Check ([IO.File]::ReadAllText((Join-Path $UserDataRoot 'harness/profiles/web/package.json')) -ceq '3.0.34') 'Profile not restored'
  Reject { Restore-PortableSwitch $Layout (Get-PortableSwitch $Layout) } '已结束'
  Write-Output 'PASS: original entry, profile and workspace after first trial failure'

  $script:FailedStart=$false
  Invoke-PortableSwitch $Layout $Receipt
  $Layout=Get-SwitchLayout $InstallRoot
  $First=Get-PortableSwitch $Layout
  Check ($Layout.Generation -eq 1 -and $Layout.ActiveId -eq $Receipt.id -and $Layout.Current.previous -eq 'legacy') 'First version pointer'
  Check ($script:LastExecutable -eq (Join-Path $Layout.Active 'PANGEA Desktop.exe')) 'Did not directly start versioned EXE'
  Check ([IO.File]::ReadAllText($Exe) -ceq 'launcher-3.0.35') 'Original shortcut missed launcher'
  Reject { Assert-SwitchBase $Layout $LegacyPlan } '旧版升级计划'
  Reject { Assert-SwitchBase $Layout ([pscustomobject]@{active_root=$Layout.Active;expected_generation=0}) } '当前版本已改变'
  Write-Output 'PASS: one-time entry replacement and stale-plan rejection'

  # Simulate loss of the final journal write, after the pointer was committed.
  $First.state='testing'
  Write-PortableTransactionJson $Layout.Journal $First
  $script:TrialStopped=$false
  Check ((Restore-PortableSwitch $Layout (Get-PortableSwitch $Layout)) -eq 'committed') 'Committed pointer was rolled back'
  Check (-not $script:TrialStopped) 'Published application was stopped'
  Check ([IO.File]::ReadAllText((Join-Path $InstallRoot $Asset)) -ceq '3.0.35') 'Post-commit replayed old assets'
  Write-Output 'PASS: post-commit interruption keeps the published candidate'

  $ExpectedVersion='3.0.36'
  $Second=New-FixtureSlot $Layout 'v222222222222' $ExpectedVersion
  $script:FailedStart=$true
  Reject { Invoke-PortableSwitch $Layout $Second } 'fixture: failed trial'
  $Pending=Get-PortableSwitch $Layout
  Check ((Restore-PortableSwitch $Layout $Pending) -eq 'restored') 'Second rollback failed'
  Check ((Get-SwitchLayout $InstallRoot).ActiveId -eq $Receipt.id) 'Prior slot lost after rollback'
  $script:FailedStart=$false
  Invoke-PortableSwitch $Layout $Second
  $Layout=Get-SwitchLayout $InstallRoot
  Check ($Layout.Generation -eq 2 -and $Layout.Current.previous -eq $Receipt.id -and $Layout.ActiveId -eq $Second.id) 'Second version pointer'
  Check ([IO.File]::ReadAllText($Exe) -ceq 'launcher-3.0.35') 'Active update replaced the stable entry'
  Check ([IO.File]::ReadAllText((Join-Path $InstallRoot 'my-unlisted-note.txt')) -ceq 'must survive') 'Lost user file'
  Check ([IO.File]::ReadAllText((Join-Path $InstallRoot 'launch-root/pangea-data/runs/history/report.md')) -ceq 'history') 'Lost history'
  Put (Join-Path $Layout.Active 'resources/update/pangea-package-manifest.json') '{}'
  Reject { Get-SwitchLayout $InstallRoot } '当前程序与版本记录不一致'
  Write-Output 'PASS: second switch, rollback, user files, prior Run and tamper detection'
} finally {
  if ([IO.Directory]::Exists($Sandbox)) { [IO.Directory]::Delete($Sandbox,$true) }
}
$global:LASTEXITCODE=0
