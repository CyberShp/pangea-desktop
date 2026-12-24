[CmdletBinding()]
param(
  [string]$DshPangeaSource,
  [string]$PangeaAgentSource,
  [string]$PangeaVerifySource,
  [string]$UpdatePrivateKeyPath,
  [ValidateSet('stable', 'test')]
  [string]$PackageChannel,
  [switch]$ResolveComponentBranches,
  [switch]$RequireCurrentComponentHeads,
  [switch]$SkipTests,
  [switch]$SkipPackage
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ($SkipTests -and -not $SkipPackage) {
  throw 'SkipTests is only allowed with SkipPackage; deliverable packages require validation.'
}

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$StageRoot = Join-Path $ProjectRoot '.pangea-build'
$SourceRoot = Join-Path $StageRoot 'sources'
$PluginRoot = Join-Path $StageRoot 'plugins'
$RuntimeRoot = Join-Path $StageRoot 'runtime'
$CacheRoot = Join-Path $StageRoot 'cache'
$UpdateRoot = Join-Path $StageRoot 'update'
$Components = Get-Content (Join-Path $ProjectRoot 'pangea.components.json') -Raw | ConvertFrom-Json
$Requirements = Join-Path $ProjectRoot $Components.pythonRequirements.file
if ((Get-FileHash -LiteralPath $Requirements -Algorithm SHA256).Hash.ToLowerInvariant() -cne $Components.pythonRequirements.sha256) {
  throw 'Python dependency lock hash does not match pangea.components.json.'
}

if (-not $PackageChannel) {
  $PackageChannel = if ($env:PANGEA_PACKAGE_CHANNEL) { $env:PANGEA_PACKAGE_CHANNEL } else { 'stable' }
}
if ($PackageChannel -notin @('stable', 'test')) {
  throw "Unsupported package channel: $PackageChannel"
}

# The source floor is independent of the requested product/release version.
$UpgradePolicy = Get-Content (Join-Path $ProjectRoot 'build/portable-update-policy.json') -Raw | ConvertFrom-Json
$MinimumUpgradeSource = [string]$UpgradePolicy.minimum_source_version
if ($MinimumUpgradeSource -notmatch '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$') {
  throw "Invalid minimum upgrade source version: $MinimumUpgradeSource"
}
$UpdaterScriptPath = Join-Path $ProjectRoot 'build/apply-portable-update.ps1'
$UpdaterBytes = [System.IO.File]::ReadAllBytes($UpdaterScriptPath)
if ($UpdaterBytes.Length -lt 3 -or $UpdaterBytes[0] -ne 0xEF -or $UpdaterBytes[1] -ne 0xBB -or $UpdaterBytes[2] -ne 0xBF) {
  throw 'Portable updater script must keep UTF-8 BOM for Windows PowerShell 5.1.'
}
$UpdaterSource = Get-Content $UpdaterScriptPath -Raw
$HelperMinimum = [regex]::Match($UpdaterSource, '\$MinimumSourceVersion\s*=\s*''([^'']+)''')
if (-not $HelperMinimum.Success -or $HelperMinimum.Groups[1].Value -ne $MinimumUpgradeSource) {
  throw 'Portable updater minimum source version does not match the shared upgrade policy.'
}
Write-Host "Minimum supported upgrade source: $MinimumUpgradeSource"

$UpdaterTokens = $null
$UpdaterErrors = $null
[void][System.Management.Automation.Language.Parser]::ParseFile(
  $UpdaterScriptPath,
  [ref]$UpdaterTokens,
  [ref]$UpdaterErrors
)
if ($UpdaterErrors.Count -gt 0) {
  throw "Portable updater script is invalid: $($UpdaterErrors[0].Message)"
}
if ($env:OS -eq 'Windows_NT') {
  $WinPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  if (Test-Path -LiteralPath $WinPowerShell -PathType Leaf) {
    $PreviousUpdaterPath = $env:PANGEA_UPDATER_SCRIPT_PATH
    try {
      $env:PANGEA_UPDATER_SCRIPT_PATH = $UpdaterScriptPath
      & $WinPowerShell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command '$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile($env:PANGEA_UPDATER_SCRIPT_PATH,[ref]$t,[ref]$e);if($e.Count -gt 0){throw $e[0].Message}' | Out-Host
      if ($LASTEXITCODE -ne 0) {
        throw "Windows PowerShell 5.1 rejected build/apply-portable-update.ps1 (exit $LASTEXITCODE)."
      }
    } finally {
      $env:PANGEA_UPDATER_SCRIPT_PATH = $PreviousUpdaterPath
    }
  }
}

function Invoke-Checked {
  param([string]$FilePath, [string[]]$Arguments, [string]$WorkingDirectory = $ProjectRoot)
  Push-Location $WorkingDirectory
  try {
    & $FilePath @Arguments | Out-Host
    if ($LASTEXITCODE -ne 0) {
      throw "$FilePath exited with code $LASTEXITCODE"
    }
  } finally {
    Pop-Location
  }
}

function Reset-StageDirectory {
  param([string]$Path)
  $ResolvedStage = [System.IO.Path]::GetFullPath($StageRoot)
  $ResolvedTarget = [System.IO.Path]::GetFullPath($Path)
  if (-not $ResolvedTarget.StartsWith($ResolvedStage, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to reset a path outside the PANGEA staging directory: $Path"
  }
  if (Test-Path $Path) { Remove-Item $Path -Recurse -Force }
  New-Item $Path -ItemType Directory -Force | Out-Null
}

function Get-ExactSource {
  param(
    [string]$Name,
    [string]$Repository,
    [string]$Commit,
    [string]$LocalSource
  )
  $Destination = Join-Path $SourceRoot $Name
  Reset-StageDirectory $Destination
  if ($LocalSource) {
    $Source = (Resolve-Path $LocalSource).Path
    Invoke-Checked 'git' @('clone', '--no-checkout', '--no-hardlinks', $Source, $Destination)
  } else {
    Invoke-Checked 'git' @('clone', '--no-checkout', $Repository, $Destination)
  }
  Invoke-Checked 'git' @('-C', $Destination, 'checkout', '--detach', $Commit)
  $Actual = (& git -C $Destination rev-parse HEAD).Trim()
  if ($LASTEXITCODE -ne 0 -or $Actual -ne $Commit) {
    throw "$Name resolved to $Actual instead of locked commit $Commit"
  }
  return $Destination
}

function Resolve-BranchCommit {
  param(
    [string]$Name,
    [string]$Repository,
    [string]$Branch
  )
  if (-not $Branch) { throw "$Name does not declare a source branch." }
  $Output = @(& git ls-remote --exit-code --heads $Repository "refs/heads/$Branch")
  if ($LASTEXITCODE -ne 0 -or $Output.Count -ne 1) {
    throw "$Name branch could not be resolved: $Repository#$Branch"
  }
  $Commit = ($Output[0] -split '\s+')[0].ToLowerInvariant()
  if ($Commit -notmatch '^[0-9a-f]{40}$') {
    throw "$Name branch returned an invalid commit: $Commit"
  }
  return $Commit
}

function Get-VerifiedDownload {
  param([string]$Url, [string]$Sha256, [string]$Destination)
  if (Test-Path $Destination) {
    $Existing = (Get-FileHash $Destination -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($Existing -eq $Sha256) { return }
    Remove-Item $Destination -Force
  }
  Invoke-WebRequest -Uri $Url -OutFile $Destination
  $Actual = (Get-FileHash $Destination -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($Actual -ne $Sha256) {
    Remove-Item $Destination -Force
    throw "Downloaded file hash mismatch for $Url. Expected $Sha256, got $Actual."
  }
}

if ($env:OS -ne 'Windows_NT' -or [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64') {
  throw 'PANGEA Desktop must be assembled on Windows x64.'
}

foreach ($Command in @('git', 'node', 'npm')) {
  if (-not (Get-Command $Command -ErrorAction SilentlyContinue)) {
    throw "$Command is required to build PANGEA Desktop."
  }
}
if (-not $SkipPackage -and -not $UpdatePrivateKeyPath) {
  throw 'UpdatePrivateKeyPath is required to create a verifiable portable ZIP.'
}

if ($ResolveComponentBranches) {
  Write-Host 'Resolving configured component branches...'
  $DesktopBaseCommit = Resolve-BranchCommit 'dsh-desktop' $Components.desktopBase.repository $Components.desktopBase.branch
  & git -C $ProjectRoot merge-base --is-ancestor $DesktopBaseCommit HEAD
  if ($LASTEXITCODE -ne 0) {
    throw "PANGEA Desktop does not contain dsh-desktop $($Components.desktopBase.branch) at $DesktopBaseCommit. Sync the product branch before releasing."
  }
  $Components.desktopBase.commit = $DesktopBaseCommit
  $Components.dshPangea.commit = Resolve-BranchCommit 'dsh-pangea' $Components.dshPangea.repository $Components.dshPangea.branch
  $Components.pangeaAgent.commit = Resolve-BranchCommit 'pangea-agent' $Components.pangeaAgent.repository $Components.pangeaAgent.branch
  if ($Components.PSObject.Properties['pangeaVerify']) {
    $Components.pangeaVerify.commit = Resolve-BranchCommit 'pangea-verify' $Components.pangeaVerify.repository $Components.pangeaVerify.branch
  }
}

if ($RequireCurrentComponentHeads) {
  $HeadChecks = @(
    [ordered]@{ name = 'dsh-pangea'; value = $Components.dshPangea },
    [ordered]@{ name = 'pangea-agent'; value = $Components.pangeaAgent }
  )
  if ($Components.PSObject.Properties['pangeaVerify']) {
    $HeadChecks += [ordered]@{ name = 'pangea-verify'; value = $Components.pangeaVerify }
  }
  foreach ($Component in $HeadChecks) {
    $BranchCommit = Resolve-BranchCommit $Component.name $Component.value.repository $Component.value.branch
    if ($BranchCommit -ne $Component.value.commit) {
      throw "$($Component.name) lock is stale: $($Component.value.branch) is $BranchCommit, but pangea.components.json pins $($Component.value.commit)."
    }
  }
}

New-Item $StageRoot, $SourceRoot, $PluginRoot, $RuntimeRoot, $CacheRoot, $UpdateRoot -ItemType Directory -Force | Out-Null
$Components | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $StageRoot 'components.resolved.json') -Encoding UTF8

Write-Host 'Installing locked Desktop dependencies...'
Invoke-Checked 'npm' @('ci', '--legacy-peer-deps')
$BundledNodeExecutable = Join-Path $ProjectRoot 'node_modules\node\bin\node.exe'
$BundledNodeFile = Get-Item -LiteralPath $BundledNodeExecutable -ErrorAction SilentlyContinue
if (-not $BundledNodeFile -or $BundledNodeFile.Length -lt 1MB) {
  throw "Bundled Node.js runtime was not installed: $BundledNodeExecutable. Remove node_modules and rerun npm ci."
}

Write-Host 'Materializing locked PANGEA components...'
$DshPangea = Get-ExactSource 'dsh-pangea' $Components.dshPangea.repository $Components.dshPangea.commit $DshPangeaSource
$PangeaAgent = Get-ExactSource 'pangea-agent' $Components.pangeaAgent.repository $Components.pangeaAgent.commit $PangeaAgentSource
$PangeaVerify = $null
if ($Components.PSObject.Properties['pangeaVerify']) {
  $PangeaVerify = Get-ExactSource 'pangea-verify' $Components.pangeaVerify.repository $Components.pangeaVerify.commit $PangeaVerifySource
}
$LockedComposition = Join-Path $DshPangea 'plugins/dsh-pangea/cordis.patch.yml'
$ProductComposition = Join-Path $ProjectRoot 'packages/dsh-pangea-product/cordis.patch.yml'
Invoke-Checked 'node' @(
  (Join-Path $ProjectRoot 'scripts/verify-product-composition.mjs'),
  $LockedComposition,
  $ProductComposition
)

Reset-StageDirectory $PluginRoot
foreach ($Plugin in @('dsh-pangea', 'dsh-pangea-companion', 'dsh-pangea-asset-catalog')) {
  $Source = Join-Path $DshPangea "plugins/$Plugin"
  $Destination = Join-Path $PluginRoot $Plugin
  Copy-Item $Source $Destination -Recurse -Force
  Invoke-Checked 'node' @((Join-Path $Destination 'scripts/build-client.mjs'))
}
if ($PangeaVerify) {
  $VerifyVendor = Join-Path $PluginRoot 'dsh-pangea-companion/vendor/pangea-verify'
  New-Item $VerifyVendor -ItemType Directory -Force | Out-Null
  foreach ($VerifyDir in @('bin', 'src', 'skills', 'tools')) {
    Copy-Item (Join-Path $PangeaVerify $VerifyDir) (Join-Path $VerifyVendor $VerifyDir) -Recurse -Force
  }
  Copy-Item (Join-Path $PangeaVerify 'package.json') (Join-Path $VerifyVendor 'package.json') -Force
}

Write-Host 'Building the embedded PANGEA Python runtime...'
$PythonRoot = Join-Path $RuntimeRoot 'python'
$AgentRuntime = Join-Path $RuntimeRoot 'pangea-runtime'
Reset-StageDirectory $PythonRoot
Reset-StageDirectory $AgentRuntime

$PythonArchive = Join-Path $CacheRoot "python-$($Components.python.version)-embed-amd64.zip"
$PipWheel = Join-Path $CacheRoot "pip-$($Components.pip.version)-py3-none-any.whl"
Get-VerifiedDownload $Components.python.url $Components.python.sha256 $PythonArchive
Get-VerifiedDownload $Components.pip.url $Components.pip.sha256 $PipWheel
Expand-Archive -Path $PythonArchive -DestinationPath $PythonRoot -Force

$PathFile = Get-ChildItem $PythonRoot -Filter 'python*._pth' | Select-Object -First 1
if (-not $PathFile) { throw 'The embedded Python path configuration was not found.' }
$PathLines = Get-Content $PathFile.FullName
$PathLines = $PathLines | ForEach-Object { if ($_ -eq '#import site') { 'import site' } else { $_ } }
if ($PathLines -notcontains 'Lib\site-packages') { $PathLines += 'Lib\site-packages' }
if ($PathLines -notcontains '..\pangea-runtime\src') { $PathLines += '..\pangea-runtime\src' }
Set-Content $PathFile.FullName $PathLines -Encoding ASCII
New-Item (Join-Path $PythonRoot 'Lib/site-packages') -ItemType Directory -Force | Out-Null

foreach ($Directory in @('schemas', 'src', 'docs')) {
  Copy-Item (Join-Path $PangeaAgent $Directory) (Join-Path $AgentRuntime $Directory) -Recurse -Force
}
$OpenCodeRuntime = Join-Path $AgentRuntime '.opencode'
New-Item $OpenCodeRuntime -ItemType Directory -Force | Out-Null
Invoke-Checked 'node' @((Join-Path $ProjectRoot 'scripts/product-agent-assets.mjs'), $PangeaAgent, $AgentRuntime)
foreach ($Directory in @('agents', 'commands', 'plugins')) {
  Copy-Item (Join-Path $PangeaAgent ".opencode/$Directory") (Join-Path $OpenCodeRuntime $Directory) -Recurse -Force
}
foreach ($File in @('package.json', 'package-lock.json')) {
  Copy-Item (Join-Path $PangeaAgent ".opencode/$File") $OpenCodeRuntime -Force
}
Copy-Item (Join-Path $PangeaAgent 'pyproject.toml') $AgentRuntime -Force

$Python = Join-Path $PythonRoot 'python.exe'
$SitePackages = Join-Path $PythonRoot 'Lib/site-packages'
$PipBootstrap = "import sys; sys.path.insert(0, sys.argv.pop(1)); from pip._internal.cli.main import main; raise SystemExit(main())"
Invoke-Checked $Python @(
  '-X', 'utf8',
  '-c', $PipBootstrap, $PipWheel, 'install', '--disable-pip-version-check', '--no-compile',
  '--require-hashes', '--only-binary=:all:', '--target', $SitePackages, '-r', $Requirements
)

$SmokeData = Join-Path $StageRoot 'smoke-data'
Reset-StageDirectory $SmokeData
$PreviousPythonPath = $env:PYTHONPATH
try {
  $env:PYTHONPATH = Join-Path $AgentRuntime 'src'
  Invoke-Checked $Python @(
  '-X', 'utf8',
    '-m', 'pangea_agent.cli.main', 'system', 'capabilities', '--data-root', $SmokeData
  ) $AgentRuntime
  Invoke-Checked $Python @(
  '-X', 'utf8',
    (Join-Path $ProjectRoot 'scripts/verify-source-snapshot.py')
  ) $AgentRuntime
  Invoke-Checked $Python @(
  '-X', 'utf8',
    (Join-Path $PangeaAgent 'verification/windows_long_paths.py')
  ) $AgentRuntime
  Invoke-Checked $Python @(
  '-X', 'utf8',
    (Join-Path $ProjectRoot 'scripts/verify-module-workflow.py')
  ) $AgentRuntime
  Invoke-Checked $Python @(
  '-X', 'utf8',
    (Join-Path $ProjectRoot 'scripts/verify-analysis-scenes.py')
  ) $AgentRuntime
  Invoke-Checked $Python @(
  '-X', 'utf8',
    (Join-Path $PangeaAgent 'verification/incremental_smoke.py')
  ) $AgentRuntime
  Invoke-Checked $Python @(
  '-X', 'utf8',
    (Join-Path $PangeaAgent 'verification/observability_recovery.py')
  ) $AgentRuntime
  Invoke-Checked $Python @(
  '-X', 'utf8',
    (Join-Path $PangeaAgent 'verification/test_case_contract.py')
  ) $AgentRuntime
  Invoke-Checked $Python @(
  '-X', 'utf8',
    (Join-Path $PangeaAgent 'verification/branch_behavior_contract.py')
  ) $AgentRuntime
  Invoke-Checked $Python @(
  '-X', 'utf8',
    (Join-Path $PangeaAgent 'verification/flow_stability.py')
  ) $AgentRuntime
  Invoke-Checked $Python @(
  '-X', 'utf8',
    (Join-Path $PangeaAgent 'verification/report_delivery_smoke.py')
  ) $AgentRuntime
  Invoke-Checked $Python @(
  '-X', 'utf8',
    (Join-Path $PangeaAgent 'verification/asset_lifecycle.py')
  ) $AgentRuntime
  Invoke-Checked $Python @(
  '-X', 'utf8',
    (Join-Path $ProjectRoot 'scripts/verify-coverage-path-quality.py')
  ) $AgentRuntime
  Invoke-Checked $Python @(
  '-X', 'utf8',
    (Join-Path $ProjectRoot 'scripts/verify-input-materials.py')
  ) $AgentRuntime
} finally {
  $env:PYTHONPATH = $PreviousPythonPath
}

$DesktopCommit = (& git -C $ProjectRoot rev-parse HEAD).Trim()
$Manifest = [ordered]@{
  schema_version = 1
  built_at = (Get-Date).ToUniversalTime().ToString('o')
  product = [ordered]@{ name = 'PANGEA Desktop'; version = (Get-Content (Join-Path $ProjectRoot 'package.json') -Raw | ConvertFrom-Json).version }
  components = [ordered]@{
    desktop = [ordered]@{
      commit = $DesktopCommit
      upstream_branch = $Components.desktopBase.branch
      upstream_base = $Components.desktopBase.commit
    }
    dsh_pangea = [ordered]@{ branch = $Components.dshPangea.branch; commit = $Components.dshPangea.commit }
    pangea_agent = [ordered]@{ branch = $Components.pangeaAgent.branch; commit = $Components.pangeaAgent.commit }
    pangea_verify = if ($Components.PSObject.Properties['pangeaVerify']) { [ordered]@{ branch = $Components.pangeaVerify.branch; commit = $Components.pangeaVerify.commit } } else { $null }
    python = [ordered]@{ version = $Components.python.version; sha256 = $Components.python.sha256; requirements_sha256 = $Components.pythonRequirements.sha256 }
  }
}
$Manifest | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $StageRoot 'manifest.json') -Encoding UTF8

Reset-StageDirectory $UpdateRoot
$UpdateArguments = @(
  (Join-Path $ProjectRoot 'scripts/prepare-portable-update.mjs'),
  '--output-dir', $UpdateRoot
)
if ($UpdatePrivateKeyPath) { $UpdateArguments += @('--private-key', $UpdatePrivateKeyPath) }
Invoke-Checked 'node' $UpdateArguments
$LauncherPath = Join-Path $UpdateRoot 'pangea-launcher.exe'
& (Join-Path $ProjectRoot 'build/launcher/build.ps1') -Output $LauncherPath

if (-not $SkipTests) {
  Write-Host 'Running focused product checks...'
  Invoke-Checked 'node' @(
    (Join-Path $ProjectRoot 'scripts/verify-fault-injection-compat.mjs'),
    '--companion', (Join-Path $PluginRoot 'dsh-pangea-companion'),
    '--require-windows', '--report', (Join-Path $StageRoot 'verification/fault-injection-source.json')
  )
  foreach ($Plugin in @('dsh-pangea', 'dsh-pangea-companion', 'dsh-pangea-asset-catalog')) {
    Invoke-Checked 'npm' @('--prefix', (Join-Path $PluginRoot $Plugin), 'test')
  }
  $PreviousCompanionTestRoot = $env:PANGEA_TEST_COMPANION_ROOT
  try {
    $env:PANGEA_TEST_COMPANION_ROOT = Join-Path $PluginRoot 'dsh-pangea-companion'
    Invoke-Checked 'node' @('--test', 'test/acp-injection-delivery.test.mjs')
  } finally {
    $env:PANGEA_TEST_COMPANION_ROOT = $PreviousCompanionTestRoot
  }
  Invoke-Checked 'npm' @('run', 'typecheck')
  Invoke-Checked 'npm' @(
    'test', '--', '--run',
    'test/semantic-staging.test.ts',
    'test/product-workspace-bootstrap.test.ts',
    'test/launch-root.test.ts',
    'test/pangea-model-settings-entry.test.ts',
    'test/update-state.test.ts',
    'test/update-ui.test.ts',
    'test/finalize-windows-release.test.ts',
    'test/acp-runtime-settings.test.ts',
    'test/acp-provider-launch.test.js',
    'test/acp-diagnostics.test.js',
    'test/windows-recovery-fence.test.js',
    'test/external-agent-provider-patches.test.ts',
    'test/pangea-product.test.ts',
    'test/pangea-product-runtime.test.js',
    'test/pangea-profile.test.ts',
    'test/safe-mode.test.ts',
    'test/runtime.test.ts'
  )
}

if (-not $SkipPackage) {
  Write-Host 'Packaging the Windows portable ZIP...'
  Invoke-Checked 'npm' @('run', 'package:dir')
  $PackagedLauncher = Join-Path $ProjectRoot 'dist/win-unpacked/resources/update/pangea-launcher.exe'
  if ((Get-FileHash -LiteralPath $PackagedLauncher).Hash -ne (Get-FileHash -LiteralPath $LauncherPath).Hash) {
    throw 'The staged and packaged Windows launchers differ.'
  }
  Invoke-Checked 'powershell.exe' @(
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', (Join-Path $ProjectRoot 'scripts/verify-portable-launcher.ps1'),
    '-LauncherPath', $PackagedLauncher
  )
  # Mandatory before signing: use the exact Node and companion in the unpacked product.
  Invoke-Checked 'powershell.exe' @(
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', (Join-Path $ProjectRoot 'scripts/test-packaged-fault-injection.ps1'),
    '-PackageDirectory', (Join-Path $ProjectRoot 'dist/win-unpacked'),
    '-ReportPath', (Join-Path $StageRoot 'verification/fault-injection-packaged.json')
  )
  if (-not $SkipTests) {
    Write-Host 'Running packaged Cordis analysis launch integration...'
    $PackagedAppRoot = Join-Path $ProjectRoot 'dist\win-unpacked\resources\app'
    $PackagedNode = Join-Path $PackagedAppRoot 'node_modules\node\bin\node.exe'
    $PackagedCordisTest = Join-Path $PackagedAppRoot 'node_modules\dsh-pangea-companion\tests\cordis-launch.integration.mjs'
    if (-not (Test-Path $PackagedNode -PathType Leaf)) { throw "Packaged Node.js runtime was not found: $PackagedNode" }
    if (-not (Test-Path $PackagedCordisTest -PathType Leaf)) { throw "Packaged Cordis integration test was not found: $PackagedCordisTest" }
    $PreviousTestAppRoot = $env:PANGEA_TEST_APP_ROOT
    try {
      $env:PANGEA_TEST_APP_ROOT = $PackagedAppRoot
      Write-Host 'Verifying packaged native flow, sequence, and function diagrams...'
      Invoke-Checked $PackagedNode @(
        (Join-Path $ProjectRoot 'scripts/verify-native-diagrams.mjs'),
        (Join-Path $PackagedAppRoot 'node_modules\dsh-pangea-companion')
      )
      Invoke-Checked $PackagedNode @('--test', $PackagedCordisTest)
      Invoke-Checked 'powershell.exe' @(
        '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', (Join-Path $ProjectRoot 'scripts/test-packaged-acp-batch-launch.ps1'),
        '-AppRoot', $PackagedAppRoot
      )
    } finally {
      $env:PANGEA_TEST_APP_ROOT = $PreviousTestAppRoot
    }
  }
  $PackageVersion = (Get-Content (Join-Path $ProjectRoot 'package.json') -Raw | ConvertFrom-Json).version
  $PackageName = "pangea-desktop-$PackageVersion-windows-x64-portable.zip"
  $PackagePath = Join-Path $ProjectRoot "dist/$PackageName"
  Invoke-Checked 'node' @(
    (Join-Path $ProjectRoot 'scripts/create-signed-portable-package.mjs'),
    '--app-dir', (Join-Path $ProjectRoot 'dist/win-unpacked'),
    '--private-key', $UpdatePrivateKeyPath,
    '--channel', $PackageChannel,
    '--output', $PackagePath
  )
  if (-not (Test-Path $PackagePath -PathType Leaf)) {
    throw "Portable package was not created: $PackagePath"
  }
  $PackageHash = (Get-FileHash $PackagePath -Algorithm SHA256).Hash.ToLowerInvariant()
  Set-Content "$PackagePath.sha256" "$PackageHash  $PackageName" -Encoding ASCII
  Write-Host "Portable ZIP ready at $PackagePath"
}
