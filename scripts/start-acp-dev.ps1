[CmdletBinding(SupportsShouldProcess = $true)]
param([string]$PackageDirectory)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ([string]::IsNullOrWhiteSpace($PackageDirectory)) {
  throw 'Specify -PackageDirectory <path to win-unpacked> for a fresh PANGEA Windows package.'
}

$Directory = Get-Item -LiteralPath $PackageDirectory
if (-not $Directory.PSIsContainer -or $Directory.PSProvider.Name -ne 'FileSystem') {
  throw 'PackageDirectory must be an unpacked Windows package directory.'
}

$Root = $Directory.FullName
$LockFile = Join-Path (Split-Path -Parent $PSScriptRoot) 'rc4/components.json'
$Lock = Get-Content -LiteralPath $LockFile -Raw -Encoding UTF8 | ConvertFrom-Json
$Versions = Get-Content -LiteralPath (Join-Path $Root 'versions.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($Lock.profile -cne 'fresh' -or $Versions.profile -isnot [string] -or $Versions.profile -cne 'fresh' -or
    $Versions.platform -isnot [string] -or $Versions.platform -cne 'win32-x64' -or
    $Versions.dsh -isnot [string] -or $Versions.dsh -cne $Lock.dsh) {
  throw 'Expected a fresh win32-x64 package matching the DSH version in rc4/components.json.'
}

$DshFile = Join-Path $Root 'rc4/native/node_modules/@deepseek-ai/dsh/package.json'
$Dsh = Get-Content -LiteralPath $DshFile -Raw -Encoding UTF8 | ConvertFrom-Json
if ($Dsh.name -cne '@deepseek-ai/dsh' -or $Dsh.version -isnot [string] -or $Dsh.version -cne $Lock.dsh) {
  throw 'The packaged DSH runtime does not match the component lock.'
}

$Launcher = Get-Item -LiteralPath (Join-Path $Root 'PANGEA.exe')
if ($Launcher.PSIsContainer -or ($Launcher.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
  throw 'Expected a regular PANGEA.exe launcher in the specified package directory.'
}
if ($PSCmdlet.ShouldProcess($Launcher.FullName, 'Start PANGEA')) {
  Start-Process -FilePath $Launcher.FullName -WorkingDirectory $Root
}
