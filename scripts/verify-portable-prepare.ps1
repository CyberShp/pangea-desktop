# Full archive staging and handoff. Release-signature admission is tested separately.
# The prepare runs use the unmodified helper. Only the activation run substitutes
# the progress window and stops at the last boundary before changing the entry.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.IO.Compression.FileSystem
$Source = Join-Path $PSScriptRoot '../build/apply-portable-update.ps1'
$Text = [IO.File]::ReadAllText($Source)
$Tokens = $null
$Errors = $null
$Tree = [Management.Automation.Language.Parser]::ParseInput($Text, [ref]$Tokens, [ref]$Errors)
if ($Errors.Count) { throw ($Errors | Out-String) }
$Functions = @{}
foreach ($Node in $Tree.FindAll({param($N) $N -is [Management.Automation.Language.FunctionDefinitionAst]}, $true)) {
  $Functions[$Node.Name] = $Node.Extent.Text
}
Invoke-Expression $Functions['Initialize-PortableTransactionPaths']
Initialize-PortableTransactionPaths
$Temp = Join-Path ([IO.Path]::GetTempPath()) ('pangea-prepare-' + [guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($Temp) | Out-Null
$Temp = [PangeaTransactionPaths]::Parent($Temp)
$Root = Join-Path $Temp 'Desktop [full]'
$Control = Join-Path $Root '.pangea-switch'
$Id = 'v0123456789ab'
$Candidate = Join-Path $Root "versions/$Id"
$ReceiptPath = Join-Path $Control "$Id.json"
$ProfileRoot = Join-Path $Temp 'profile'
$Updates = Join-Path $ProfileRoot 'updates'
$Package = Join-Path $Temp 'package'
$Archive = Join-Path $Temp 'full.zip'
$Activation = Join-Path $Temp 'activate.ps1'
$Manifest = 'resources/update/pangea-package-manifest.json'
$Utf8 = New-Object Text.UTF8Encoding($false)
$Original = @{
  'PANGEA Desktop.exe' = 'fixture executable'
  'resources/pangea-manifest.json' = '{"product":{"version":"3.0.34"}}'
  'launch-root/.agents/pangea/dsh.md' = 'original instructions'
  'launch-root/repo/notes.txt' = 'unsaved changes'
  'local-skills/private.md' = 'private skill'
  'unmanaged.txt' = 'personal file'
}

function Put([string]$Path, [string]$Value) {
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path)) | Out-Null
  [IO.File]::WriteAllText($Path, $Value, $Utf8)
}
function Digest([string]$Path) {
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}
function Assert-Original {
  foreach ($Name in $Original.Keys) {
    if ([IO.File]::ReadAllText((Join-Path $Root $Name)) -cne $Original[$Name]) { throw "Changed original file: $Name" }
  }
  foreach ($Name in @('current.json','transaction.json')) {
    if (Test-Path -LiteralPath (Join-Path $Control $Name)) { throw "Premature switch: $Name" }
  }
}
function Invoke-Plan([string]$Run, [string]$Reject = '', [switch]$Activate) {
  $Directory = Join-Path $Updates "run-$Run"
  $Path = Join-Path $Directory 'update-plan.json'
  $Plan = $BasePlan.Clone()
  $Plan.log_path = Join-Path $Directory 'update.log'
  $Plan.health_marker = Join-Path $Directory 'healthy.json'
  $Plan.operation = if ($Activate) { 'activate' } else { 'prepare' }
  $Plan.handoff_required = [bool]$Activate
  Put $Path ($Plan | ConvertTo-Json -Depth 5)
  $Engine = Join-Path $PSHOME 'powershell.exe'
  if ($Activate) {
    Put "$Path.continue" 'ready'
    & $Engine -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Activation -PlanPath $Path
  } else {
    & $Engine -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Source -PlanPath $Path -PrepareOnly
  }
  $Code = $LASTEXITCODE
  Assert-Original
  $Log = [IO.File]::ReadAllText($Plan.log_path)
  if ($Reject) {
    if ($Code -eq 0 -or [IO.File]::ReadAllText("$Path.prepare-error") -notmatch $Reject) {
      throw "Unexpected result for $Run ($Code): $Log"
    }
  } elseif ($Code -ne 0) { throw "$Run failed ($Code): $Log" }
  if ($Log -notmatch 'operation=ValidatePackage;' -or $Log -notmatch 'operation=VerifySlot;') {
    throw "Missing archive or candidate verification worker: $Log"
  }
  if (($Run -eq 'first') -ne ($Log -match 'operation=Extract;')) { throw "Unexpected extraction for $Run." }
  if ($Activate) {
    if ([IO.File]::ReadAllText("$Path.selected") -cne $Id) { throw 'Activation did not reuse the prepared version.' }
  } elseif ([IO.File]::Exists("$Path.ready")) { throw 'Background preparation requested Desktop shutdown.' }
  Write-Output "PASS: full ZIP $Run"
}

$Held = $null
try {
  foreach ($Name in $Original.Keys) { Put (Join-Path $Root $Name) $Original[$Name] }
  $Held = [IO.File]::Open((Join-Path $Root 'PANGEA Desktop.exe'), 'Open', 'Read', 'Read')
  Put (Join-Path $Package 'PANGEA Desktop.exe') 'new executable'
  Put (Join-Path $Package 'resources/pangea-manifest.json') '{"product":{"version":"3.0.35"}}'
  Put (Join-Path $Package 'resources/pangea-runtime/.agents/pangea/dsh.md') 'new instructions'
  $Update = Join-Path $Package 'resources/update'
  [IO.Directory]::CreateDirectory($Update) | Out-Null
  [IO.File]::Copy($Source, (Join-Path $Update 'apply-portable-update.ps1'))
  & (Join-Path $PSScriptRoot '../build/launcher/build.ps1') -Output (Join-Path $Update 'pangea-launcher.exe')
  $Files = foreach ($Path in [IO.Directory]::EnumerateFiles($Package, '*', 'AllDirectories')) {
    @{path=$Path.Substring($Package.Length+1).Replace('\','/'); size=(Get-Item -LiteralPath $Path).Length; sha256=(Digest $Path)}
  }
  $Inventory = @{schema_version=1; product='PANGEA Desktop'; version='3.0.35'; channel='stable'; files=@($Files)}
  Put (Join-Path $Package $Manifest) ($Inventory | ConvertTo-Json -Depth 5)
  Put (Join-Path $Package "$Manifest.sig") 'fixture-signature'
  [IO.Compression.ZipFile]::CreateFromDirectory($Package, $Archive)
  $BasePlan = @{
    schema_version=2; install_root=$Root; active_root=$Root; expected_generation=0; candidate_id=$Id
    executable_name='PANGEA Desktop.exe'; expected_version='3.0.35'; package_type='full'; package_channel='stable'
    package_path=$Archive; expected_sha256=(Digest $Archive); expected_size=(Get-Item -LiteralPath $Archive).Length
    parent_pid=0; allow_owned_process_cleanup=$false; user_data_root=$ProfileRoot
    result_path=(Join-Path $Updates 'last-update-result.json')
  }
  Invoke-Plan 'first'
  $ReceiptHash = Digest $ReceiptPath
  $Receipt = [IO.File]::ReadAllText($ReceiptPath) | ConvertFrom-Json
  if ($Receipt.committed -or $Receipt.id -cne $Id -or $Receipt.generation -ne 0 -or
      $Receipt.manifest_sha256 -cne (Digest (Join-Path $Package $Manifest)) -or
      $Receipt.signature_sha256 -cne (Digest (Join-Path $Package "$Manifest.sig"))) { throw 'Invalid preparation receipt.' }
  $Signature = Join-Path $Candidate "$Manifest.sig"
  Put $Signature 'changed-signature'
  Invoke-Plan 'reject-modified-signature' '清单签名'
  Put $Signature 'fixture-signature'
  $Exe = Join-Path $Candidate 'PANGEA Desktop.exe'
  Put $Exe 'bad executable'
  Invoke-Plan 'reject-modified-program' '候选文件已改变'
  Put $Exe 'new executable'

  $Harness = $Text.Replace($Functions['Open-UpdateWindow'], 'function Open-UpdateWindow { $script:UpdateMonitor=[Diagnostics.Process]::GetCurrentProcess() }')
  $Harness = $Harness.Replace($Functions['Invoke-PortableSwitch'], 'function Invoke-PortableSwitch($Layout,$Receipt) { [IO.File]::WriteAllText("$PlanPath.selected",$Receipt.id); exit 0 }')
  [IO.File]::WriteAllText($Activation, $Harness, (New-Object Text.UTF8Encoding($true)))
  Invoke-Plan 'activate-reuse' -Activate
  if ((Digest $ReceiptPath) -cne $ReceiptHash) { throw 'Existing receipt was replaced.' }
} finally {
  if ($Held) { $Held.Dispose() }
  [IO.Directory]::Delete($Temp, $true)
}
$global:LASTEXITCODE = 0
