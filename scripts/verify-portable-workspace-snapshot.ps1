$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$Updater = Join-Path $PSScriptRoot '../build/apply-portable-update.ps1'
$Tokens = $null; $Errors = $null
$Ast = [Management.Automation.Language.Parser]::ParseFile($Updater,[ref]$Tokens,[ref]$Errors)
if ($Errors.Count) { throw ($Errors | Out-String) }
foreach ($Function in $Ast.FindAll({param($Node) $Node -is [Management.Automation.Language.FunctionDefinitionAst]},$true)) {
  Invoke-Expression $Function.Extent.Text
}
function Write-UpdateLog { param($Message) }
$Root = Join-Path ([IO.Path]::GetTempPath()) ('pangea-workspace-' + [guid]::NewGuid().ToString('N'))
$Install = Join-Path $Root 'installation [中文]'
$Candidate = Join-Path $Install 'versions/v3456789abcde'
$Snapshot = Join-Path $Root 'snapshot'
$Workspace = Join-Path $Install 'launch-root'
$ManifestPath = Join-Path $Candidate 'resources/update/pangea-package-manifest.json'
$RecordPath = Join-Path $Snapshot 'workspace.json'
$Encoding = New-Object Text.UTF8Encoding($false)
$Windows = [Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT
function Put-Text([string]$Path,[string]$Value) {
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path)) | Out-Null
  [IO.File]::WriteAllText($Path,$Value,$Encoding)
}
function Put-Asset([string]$Relative,[string]$Value) {
  Put-Text (Join-Path $Workspace $Relative) $Value
}
function Assert-Asset([string]$Relative,[string]$Expected) {
  if ([IO.File]::ReadAllText((Join-Path $Workspace $Relative)) -cne $Expected) { throw "Unexpected content: $Relative" }
}
function Expect-Failure([string]$Pattern,[scriptblock]$Action) {
  try { & $Action } catch {
    if ($_.Exception.Message -notmatch $Pattern) { throw }
    return
  }
  throw "Expected failure matching $Pattern."
}
function Save-Record($Record) {
  Put-Text $RecordPath (ConvertTo-Json -InputObject $Record -Depth 5)
}
function Read-Record { return ([IO.File]::ReadAllText($RecordPath) | ConvertFrom-Json) }
function Restore-Assets { Restore-PortableWorkspaceSnapshot -InstallRoot $Install -SnapshotRoot $Snapshot }
function New-Manifest($Assets) {
  $Files = @(foreach ($Relative in $Assets.Keys) {
    @{path="resources/pangea-runtime/$Relative"; sha256=(Get-UpdateProfileHash ($Encoding.GetBytes($Assets[$Relative])))}
  })
  Put-Text $ManifestPath (ConvertTo-Json -InputObject @{schema_version=1; files=$Files} -Depth 5)
}
$Agent = '.agents/pangea/dsh.md'
$Plugin = '.opencode/plugins/pangea.ts'
$Package = '.opencode/skills/[汉字]/package-lock.json'
$Dependencies = '.opencode/package.json'
$Lock = '.opencode/package-lock.json'
$LocalDependencies = @('{', '  "dependencies": {', '    "@opencode-ai/plugin": "1.2.27"', '  }', '}') -join [char]10
$Doc = 'docs/source-first-cli-worker.md'
$Skill = '.opencode/skills/[汉字]/SKILL.md'
$Report = 'pangea-data/runs/old/report.md'
try {
  Put-Asset $Agent 'original'
  Put-Asset $Plugin ''
  Put-Asset $Doc 'same'
  Put-Asset $Report 'untouched report'
  Put-Asset '.opencode/plugins/custom.ts' 'untouched custom'
  Put-Asset $Dependencies $LocalDependencies
  Put-Asset $Lock 'local lock'
  New-Manifest ([ordered]@{
    $Agent='candidate'; $Plugin='new plugin'; $Doc='same'; $Package='new package'; $Skill='new skill'
    $Dependencies='{"dependencies":{}}'; $Lock='{}'
    $Report='not a managed asset'; 'docs/other.md'='unrelated'
  })
  New-PortableWorkspaceSnapshot -InstallRoot $Install -CandidateRoot $Candidate -SnapshotRoot $Snapshot
  $Record = Read-Record
  if ($Record.files.path -contains $Dependencies -or $Record.files.path -contains $Lock) {
    throw 'OpenCode dependency files must not be tracked as trial writes.'
  }
  if ($Record.files.Count -ne 4 -or @([IO.Directory]::GetFiles($Snapshot,'*.bin')).Count -ne 2) {
    throw 'Snapshot must contain exactly two originals and two predictions, no unchanged files.'
  }
  Expect-Failure 'already exists' { New-PortableWorkspaceSnapshot $Install $Candidate $Snapshot }
  Put-Asset $Agent 'candidate'
  Put-Asset $Plugin 'new plugin'
  Put-Asset $Package 'new package'
  Put-Asset $Skill 'new skill'
  Put-Asset $Dependencies 'runtime rewrite'
  Put-Asset $Lock 'rewritten lock'
  Put-Text (Join-Path $Snapshot '1.bin') 'corrupt'
  Expect-Failure 'integrity check' { Restore-Assets }
  Assert-Asset $Agent 'candidate'
  Put-Text (Join-Path $Snapshot '1.bin') ''
  $Bad = Read-Record; $Bad.files[0].path='.agents/../pangea-data/runs/old/report.md'; Save-Record $Bad
  Expect-Failure 'Invalid workspace asset' { Restore-Assets }
  Save-Record $Record
  [IO.Directory]::CreateDirectory((Join-Path $Candidate 'launch-root')) | Out-Null
  Expect-Failure 'does not match' { Restore-PortableWorkspaceSnapshot $Candidate $Snapshot }
  Restore-Assets
  Restore-Assets
  Assert-Asset $Agent 'original'
  Assert-Asset $Plugin ''
  Assert-Asset $Doc 'same'
  Assert-Asset $Report 'untouched report'
  Assert-Asset '.opencode/plugins/custom.ts' 'untouched custom'
  Assert-Asset $Dependencies 'runtime rewrite'
  Assert-Asset $Lock 'rewritten lock'
  foreach ($Created in @($Package,$Skill)) {
    if ([IO.File]::Exists((Join-Path $Workspace $Created))) { throw "Left candidate file $Created" }
  }
  Write-Output 'PASS: differential snapshot, empty file, trial creations, traversal, integrity, identity and replay'
  Put-Asset $Agent 'later edit'
  Put-Asset $Plugin 'new plugin'
  Put-Asset $Package 'edited by user'
  Expect-Failure 'dsh\.md.*package-lock\.json' { Restore-Assets }
  Assert-Asset $Agent 'later edit'
  Expect-Failure 'dsh\.md' { Set-PortableWorkspaceOriginal (Join-Path $Workspace $Agent) $null ('a' * 64) }
  Assert-Asset $Agent 'later edit'
  Assert-Asset $Plugin ''
  Assert-Asset $Package 'edited by user'
  if ([IO.File]::ReadAllText((Join-Path $Snapshot '0.bin')) -cne 'original') { throw 'Conflict lost its original backup.' }
  Write-Output 'PASS: external edits are retained while other files are restored'
  [IO.File]::Delete((Join-Path $Workspace $Dependencies))
  [IO.File]::Delete((Join-Path $Workspace $Lock))
  New-Manifest ([ordered]@{$Doc='same'; $Dependencies='{}'; $Lock='{}'})
  $Empty = Join-Path $Root 'unchanged'
  New-PortableWorkspaceSnapshot $Install $Candidate $Empty
  $EmptyRecord = [IO.File]::ReadAllText((Join-Path $Empty 'workspace.json')) | ConvertFrom-Json
  if ($EmptyRecord.files.Count -ne 0) { throw 'Missing OpenCode dependencies should not register as trial creations.' }
  Put-Asset $Dependencies '{}'
  Put-Asset $Lock '{}'
  Restore-PortableWorkspaceSnapshot $Install $Empty
  Assert-Asset $Dependencies '{}'
  Assert-Asset $Lock '{}'
  Write-Output 'PASS: empty snapshot ignores OpenCode dependency files created or changed during trial'

  # Simulate an interrupted upgrade whose older helper tracked both files.
  $Legacy = Join-Path $Root 'legacy'
  $TrialHash = Get-UpdateProfileHash ($Encoding.GetBytes('{}'))
  $LegacyRecord = @{
    schema_version=1; root=$Record.root; identity=$Record.identity
    files=@(
      @{path=$Dependencies; before=(Get-UpdateProfileHash ($Encoding.GetBytes($LocalDependencies))); trial=$TrialHash}
      @{path=$Lock; before=$null; trial=$TrialHash}
    )
  }
  Put-Text (Join-Path $Legacy '0.bin') $LocalDependencies
  Put-Text (Join-Path $Legacy 'workspace.json') (ConvertTo-Json -InputObject $LegacyRecord -Depth 5)
  Restore-PortableWorkspaceSnapshot $Install $Legacy
  Assert-Asset $Dependencies $LocalDependencies
  if ([IO.File]::Exists((Join-Path $Workspace $Lock))) { throw 'Legacy trial lock not removed.' }
  Put-Asset $Lock 'later user edit'
  Expect-Failure 'package-lock\.json' { Restore-PortableWorkspaceSnapshot $Install $Legacy }
  Assert-Asset $Lock 'later user edit'
  Write-Output 'PASS: legacy dependency snapshots still restore originals and protect subsequent edits'
  $Nested = '.agents/' + ('nested-folder/' * 20) + 'long.md'
  $LongSnapshot = Join-Path $Root 'long'
  New-Manifest ([ordered]@{$Nested='trial'})
  $LongTarget = Get-PortableWorkspaceFile $Workspace $Nested
  if ($Windows) {
    $Stream = [PangeaPortableFileIO]::Open($LongTarget,$true)
    try { $Stream.WriteByte(97) } finally { $Stream.Dispose() }
  } else { Put-Asset $Nested 'a' }
  New-PortableWorkspaceSnapshot $Install $Candidate $LongSnapshot
  Set-PortableWorkspaceOriginal $LongTarget ($Encoding.GetBytes('trial')) (Get-UpdateProfileHash ($Encoding.GetBytes('a')))
  Restore-PortableWorkspaceSnapshot $Install $LongSnapshot
  if ($Encoding.GetString((Read-PortableWorkspaceFile $LongTarget)) -cne 'a') { throw 'Long asset not restored.' }
  Write-Output 'PASS: nested path beyond MAX_PATH'
  $Linked = Join-Path $Workspace '.agents/linked'
  $External = Join-Path $Root 'external'
  Put-Text (Join-Path $External 'keep.md') 'unrelated file'
  if ($Windows) { [PangeaPortableFileIO]::NewJunction($Linked,$External) }
  else { New-Item -ItemType SymbolicLink -Path $Linked -Target $External | Out-Null }
  try {
    New-Manifest ([ordered]@{'.agents/linked/keep.md'='trial'})
    Expect-Failure 'linked path|reparse point' { New-PortableWorkspaceSnapshot $Install $Candidate (Join-Path $Root 'links') }
  } finally { [IO.Directory]::Delete($Linked) }
  if ([IO.File]::ReadAllText((Join-Path $External 'keep.md')) -cne 'unrelated file') { throw 'Followed an external link.' }
  Write-Output 'PASS: links nested in the workspace cannot redirect a snapshot'
  if ($Windows) {
    $Data = Join-Path $Root 'persistent'
    [IO.Directory]::Move($Workspace,$Data)
    [PangeaPortableFileIO]::NewJunction($Workspace,$Data)
    try {
      $JunctionSnapshot = Join-Path $Root 'junction'
      New-Manifest ([ordered]@{$Agent='trial'})
      New-PortableWorkspaceSnapshot $Install $Candidate $JunctionSnapshot
      Put-Asset $Agent 'trial'
      Restore-PortableWorkspaceSnapshot $Install $JunctionSnapshot
      Assert-Asset $Agent 'later edit'
      Write-Output 'PASS: managed launch-root junction'
    } finally { [IO.Directory]::Delete($Workspace) }
  }
} finally {
  if ($Windows) { & cmd.exe /d /c "rd /s /q ""$Root""" }
  elseif ([IO.Directory]::Exists($Root)) { [IO.Directory]::Delete($Root,$true) }
}
