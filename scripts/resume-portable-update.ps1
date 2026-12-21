[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$InstallRoot,
  [Parameter(Mandatory = $true)][string]$TargetVersion,
  [string]$PlanPath,
  [string]$UserDataRoot,
  [switch]$RecoverOnly
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# Manual recovery runs outside the installation and never inherits process
# ownership from the old Desktop. The supervisor revalidates under its lock.
$Sep = [IO.Path]::DirectorySeparatorChar
$InstallRoot = [IO.Path]::GetFullPath($InstallRoot).TrimEnd($Sep)
$Prefix = $InstallRoot + $Sep
if (-not $UserDataRoot) {
  $UserDataRoot=if ($env:PANGEA_USER_DATA_DIR) { $env:PANGEA_USER_DATA_DIR } else { Join-Path $env:APPDATA 'pangea-desktop' }
}
$UpdateRoot = Join-Path ([IO.Path]::GetFullPath($UserDataRoot)) 'updates'
$Helper = Join-Path $PSScriptRoot 'apply-portable-update.ps1'
if (-not (Test-Path -LiteralPath $Helper -PathType Leaf)) {
  $Helper = Join-Path $PSScriptRoot '..\build\apply-portable-update.ps1'
}
if (-not (Test-Path -LiteralPath $Helper -PathType Leaf)) { throw 'The recovery helper apply-portable-update.ps1 is missing.' }
if ([IO.Path]::GetFullPath($Helper).StartsWith($Prefix, [StringComparison]::OrdinalIgnoreCase)) {
  throw 'Place the recovery scripts outside the installation directory.'
}
$Control = Join-Path $InstallRoot '.pangea-switch'
$Entry = Join-Path $InstallRoot 'PANGEA Desktop.exe'
$Active = $InstallRoot
$Current = Join-Path $Control 'current.json'
$Journal = Join-Path $Control 'transaction.json'
$ResumeSwitch = $false
if ([IO.File]::Exists($Current)) {
  $Pointer = [IO.File]::ReadAllText($Current) | ConvertFrom-Json
  if ($Pointer.schema_version -ne 1 -or $Pointer.active -cnotmatch '^v[0-9a-f]{12}$') { throw 'Cannot identify the active Desktop version.' }
  $Active = Join-Path (Join-Path $InstallRoot 'versions') $Pointer.active
}
if ([IO.File]::Exists($Journal)) {
  $Tx = [IO.File]::ReadAllText($Journal) | ConvertFrom-Json
  if ($Tx.schema_version -ne 2 -or $Tx.install_root -ine $InstallRoot -or
      $Tx.state -notin @('switching','testing','committed','restored')) { throw 'Invalid switch journal. No changes made.' }
  if ($Tx.state -in @('switching','testing')) {
    if (-not $RecoverOnly) { throw 'Finish the interrupted activation with -RecoverOnly before retrying.' }
    if ($Tx.target_version -ne $TargetVersion -or ($PlanPath -and [IO.Path]::GetFullPath($PlanPath) -ine $Tx.plan_path)) {
      throw 'Use the interrupted version and its original activation plan.'
    }
    $PlanPath = $Tx.plan_path
    $ResumeSwitch = $true
  }
}
if ($RecoverOnly -and -not $ResumeSwitch -and $Active -ine $InstallRoot) {
  throw 'There is no interrupted activation. Use the existing launcher.'
}
$Running = @(Get-Process | ForEach-Object {
  try {
    if ($_.Path -and ($_.Path -ieq $Entry -or $_.Path -ieq (Join-Path $Active 'PANGEA Desktop.exe'))) { $_ }
  } catch { }
})
if ($Running.Count) {
  throw "Close Desktop and its running tasks before recovery. Still running: $(($Running | ForEach-Object { "$($_.ProcessName) (PID $($_.Id))" }) -join ', ')"
}

if (-not $PlanPath) {
  $MatchingPlans = @(Get-ChildItem -LiteralPath $UpdateRoot -Directory | ForEach-Object {
    foreach ($Candidate in @(Get-ChildItem -LiteralPath $_.FullName -Filter 'update-plan*.json' -File | Where-Object { $_.Name -match '^update-plan(?:-[0-9a-f-]+)?\.json$' })) {
      $Saved = Get-Content -LiteralPath $Candidate.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($Saved.PSObject.Properties['operation'] -and $Saved.operation -ne 'activate') { continue }
      if ([IO.Path]::GetFullPath([string]$Saved.install_root).TrimEnd($Sep) -ieq $InstallRoot -and
          [string]$Saved.expected_version -eq $TargetVersion) { $Candidate }
    }
  } | Sort-Object LastWriteTime -Descending)
  if (-not $MatchingPlans.Count) { throw "No previously imported update to $TargetVersion found for $InstallRoot." }
  $PlanPath = $MatchingPlans[0].FullName
}
$PlanPath = (Resolve-Path -LiteralPath $PlanPath).Path
if (-not $PlanPath.StartsWith(([IO.Path]::GetFullPath($UpdateRoot).TrimEnd($Sep) + $Sep), [StringComparison]::OrdinalIgnoreCase)) {
  throw 'Use the original Desktop update plan from its profile updates directory.'
}
$Plan = Get-Content -LiteralPath $PlanPath -Raw -Encoding UTF8 | ConvertFrom-Json
$PackageType=if ($Plan.PSObject.Properties['package_type']) { [string]$Plan.package_type } else { 'full' }
if ($Plan.schema_version -notin @(1,2) -or $PackageType -notin @('patch','full') -or
    ($PackageType -eq 'patch' -and $Plan.schema_version -ne 2) -or
    [string]$Plan.expected_version -ne $TargetVersion -or
    [IO.Path]::GetFullPath([string]$Plan.install_root).TrimEnd($Sep) -ine $InstallRoot) {
  throw 'The saved update plan does not match this recovery request.'
}
if ($Plan.PSObject.Properties['operation'] -and $Plan.operation -ne 'activate') { throw 'A preparation plan cannot be activated manually.' }
if ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Plan.result_path)) -ine $UpdateRoot) { throw 'The plan belongs to a different profile.' }
# Keep both the shell and native working directories outside the installation.
Set-Location -LiteralPath ([IO.Path]::GetTempPath())
[Environment]::CurrentDirectory = [IO.Path]::GetTempPath()
$env:PANGEA_USER_DATA_DIR = [IO.Path]::GetDirectoryName($UpdateRoot)
if ($ResumeSwitch) {
  # The journal points to the exact plan. Never copy that plan or turn an
  # interrupted activation into a new installation.
  $Run = [IO.Path]::GetDirectoryName($PlanPath)
  if ([IO.Path]::GetDirectoryName($Run) -ine $UpdateRoot -or [IO.Path]::GetFileName($Run) -notmatch '^run-[a-zA-Z0-9_-]+$' -or
      [IO.Path]::GetFileName($PlanPath) -ine 'update-plan.json' -or $Plan.health_marker -ine $Tx.health_marker) {
    throw 'The interrupted activation plan does not match its journal.'
  }
  & $Helper -PlanPath $PlanPath -ResumeSwitch
  exit $LASTEXITCODE
}
# The old PID may have been reused. A retry uses a new launch marker and a
# fresh plan in the same format as Desktop, so launcher recovery also works.
$Plan.parent_pid = 0
$Plan | Add-Member -NotePropertyName allow_owned_process_cleanup -NotePropertyValue $false -Force
$Plan | Add-Member -NotePropertyName handoff_required -NotePropertyValue $false -Force
$Run = Join-Path $UpdateRoot ('run-' + [guid]::NewGuid().ToString('N').Substring(0,12))
[IO.Directory]::CreateDirectory($Run) | Out-Null
$ResumePlan = Join-Path $Run 'update-plan.json'
$Plan.health_marker = Join-Path $Run 'healthy.json'
$Plan.log_path = Join-Path $Run 'apply-update.log'
$Stream = [IO.File]::Open($ResumePlan, 'CreateNew', 'Write', 'None')
try {
  $Bytes = [Text.Encoding]::UTF8.GetBytes(($Plan | ConvertTo-Json -Depth 10))
  $Stream.Write($Bytes, 0, $Bytes.Length)
  $Stream.Flush($true)
} finally { $Stream.Dispose() }
Write-Output "Recovering or retrying the verified $PackageType update to $TargetVersion for $InstallRoot"
Write-Output "Log: $($Plan.log_path)"
& $Helper -PlanPath $ResumePlan -RecoverOnly:$RecoverOnly
exit $LASTEXITCODE
