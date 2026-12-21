# Run the real external recovery entry with a recording supervisor. This test
# checks dispatch only. Lifecycle and switch tests exercise the actual helper.
[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$Temp=Join-Path ([IO.Path]::GetTempPath()) ('portable-recovery-'+[guid]::NewGuid().ToString('N'))
$Install=Join-Path $Temp 'app [01]'
$ProfileRoot=Join-Path $Temp 'profile'
$Updates=Join-Path $ProfileRoot 'updates'
$Control=Join-Path $Install '.pangea-switch'
$Activate=Join-Path $Updates 'run-1/update-plan.json'
$Prepare=Join-Path $Updates 'run-2/update-plan.json'
$Captured=Join-Path $Temp 'captured.json'
$ScriptFile=Join-Path $Temp 'resume-portable-update.ps1'
$HostExe=[Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
function Put([string]$Path,$Content) {
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path)) | Out-Null
  [IO.File]::WriteAllText($Path,($Content|ConvertTo-Json -Depth 6))
}
function Run-External([string[]]$Extra,[bool]$ExpectSuccess) {
  if ([IO.File]::Exists($Captured)) { [IO.File]::Delete($Captured) }
  $Params=@('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',$ScriptFile,
    '-InstallRoot',$Install,'-UserDataRoot',$ProfileRoot,'-TargetVersion','3.0.35')+$Extra
  $Info=New-Object Diagnostics.ProcessStartInfo
  $Info.FileName=$HostExe
  $Info.Arguments=($Params|ForEach-Object {'"'+$_+'"'}) -join ' '
  $Info.UseShellExecute=$false
  $Info.RedirectStandardError=$true
  $Child=[Diagnostics.Process]::Start($Info)
  try {
    $Message=$Child.StandardError.ReadToEndAsync()
    if (-not $Child.WaitForExit(15000)) { $Child.Kill(); throw 'Recovery entry timed out' }
    if (($Child.ExitCode -eq 0) -ne $ExpectSuccess -or [IO.File]::Exists($Captured) -ne $ExpectSuccess) {
      throw "Wrong recovery dispatch ($($Child.ExitCode)): $($Message.Result)"
    }
  } finally { $Child.Dispose() }
}
try {
  [IO.Directory]::CreateDirectory($Control)|Out-Null
  [IO.File]::Copy((Join-Path $PSScriptRoot 'resume-portable-update.ps1'),$ScriptFile)
  [IO.File]::WriteAllText((Join-Path $Temp 'apply-portable-update.ps1'),@'
param([string]$PlanPath,[switch]$ResumeSwitch,[switch]$RecoverOnly)
$Plan=[IO.File]::ReadAllText($PlanPath)|ConvertFrom-Json
$Result=@{path=$PlanPath;resume=[bool]$ResumeSwitch;legacy=[bool]$RecoverOnly;plan=$Plan}
[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'captured.json'),($Result|ConvertTo-Json -Depth 6))
exit 0
'@)
  $Plan=@{schema_version=2;operation='activate';package_type='patch';install_root=$Install;parent_pid=123
    expected_version='3.0.35';result_path=(Join-Path $Updates 'last-update-result.json');handoff_required=$true
    allow_owned_process_cleanup=$true;health_marker=(Join-Path $Updates 'run-1/healthy.json');log_path='old'}
  Put $Activate $Plan
  $Other=$Plan.Clone();$Other.operation='prepare';Put $Prepare $Other
  Run-External @() $true
  $Call=[IO.File]::ReadAllText($Captured)|ConvertFrom-Json
  if ($Call.path -eq $Activate -or $Call.resume -or $Call.legacy -or $Call.plan.parent_pid -ne 0 -or
      $Call.plan.operation -ne 'activate' -or $Call.plan.handoff_required -or $Call.plan.allow_owned_process_cleanup -or
      [IO.Path]::GetFileName($Call.path) -ne 'update-plan.json' -or
      [IO.Path]::GetDirectoryName($Call.path) -ne [IO.Path]::GetDirectoryName($Call.plan.health_marker)) { throw 'Unsafe retry plan' }
  Run-External @('-PlanPath',$Prepare) $false
  Run-External @('-RecoverOnly','-PlanPath',$Activate) $true
  if (-not ([IO.File]::ReadAllText($Captured)|ConvertFrom-Json).legacy) { throw 'Lost legacy recovery request' }
  Write-Output 'PASS: independent retry marker, stale PID ignored, preparation refused and legacy recovery retained'
  $Tx=@{schema_version=2;install_root=$Install;target_version=$Plan.expected_version;plan_path=$Activate;state='testing';health_marker=$Plan.health_marker}
  Put (Join-Path $Control 'transaction.json') $Tx
  Run-External @() $false
  Run-External @('-RecoverOnly','-PlanPath',$Prepare) $false
  Run-External @('-RecoverOnly') $true
  $Call=[IO.File]::ReadAllText($Captured)|ConvertFrom-Json
  if (-not $Call.resume -or $Call.legacy -or $Call.path -ine $Activate) { throw 'Recovery did not reuse the interrupted transaction' }
  $Tx.state='committed'
  Put (Join-Path $Control 'transaction.json') $Tx
  Put (Join-Path $Control 'current.json') @{schema_version=1;active='v123456789abc'}
  Run-External @('-RecoverOnly') $false
  Write-Output 'PASS: resume only the interrupted activation and never replay committed state'
} finally {
  if ([IO.Directory]::Exists($Temp)) { [IO.Directory]::Delete($Temp,$true) }
}
$global:LASTEXITCODE=0
