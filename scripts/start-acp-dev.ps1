[CmdletBinding(SupportsShouldProcess = $true)]
param([string]$PackageDirectory)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ([string]::IsNullOrWhiteSpace($PackageDirectory)) {
  throw 'Specify -PackageDirectory <path to the PANGEA installation>.'
}

$Directory = Get-Item -LiteralPath $PackageDirectory
if (-not $Directory.PSIsContainer -or $Directory.PSProvider.Name -ne 'FileSystem' -or
    ($Directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
  throw 'Expected a regular PANGEA installation directory.'
}

$Root = $Directory.FullName
$Desktop = Split-Path -Parent $PSScriptRoot
$Version = (Get-Content -LiteralPath (Join-Path $Desktop 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
$Lock = Get-Content -LiteralPath (Join-Path $Desktop 'rc4/components.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$State = Get-Content -LiteralPath (Join-Path $Root 'current.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$Id = if ($State.pending) { $State.pending } else { $State.active }
if ($Id -isnot [string] -or $Id -cnotmatch ('^' + [regex]::Escape($Version) + '-[a-f0-9]{12}\z')) {
  throw 'Expected an installed release matching package.json.'
}
$Payload = Join-Path $Root "versions/$Id"
$Marker = Get-Content -LiteralPath (Join-Path $Payload '.pangea-version') -Raw -Encoding UTF8
$Versions = Get-Content -LiteralPath (Join-Path $Payload 'versions.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($Marker -cne $Id -or $Lock.profile -cne 'fresh' -or $Versions.profile -cne 'installed' -or
    $Versions.version -cne $Version -or $Versions.platform -cne 'win32-x64' -or $Versions.dsh -cne $Lock.dsh) {
  throw 'Installed release does not match the version, platform or DSH lock.'
}
foreach ($Name in 'desktop','dshPangea','pangeaAgent','pangeaVerify') {
  if ($Versions.$Name -cne $Lock.$Name -or $Versions.inputSha256.$Name -cne $Lock.inputSha256.$Name) {
    throw "Component drift: $Name"
  }
}

$DshFile = Join-Path $Payload 'rc4/native/node_modules/@deepseek-ai/dsh/package.json'
$Dsh = Get-Content -LiteralPath $DshFile -Raw -Encoding UTF8 | ConvertFrom-Json
if ($Dsh.name -cne '@deepseek-ai/dsh' -or $Dsh.version -isnot [string] -or $Dsh.version -cne $Lock.dsh) {
  throw 'The packaged DSH runtime does not match the component lock.'
}

# Always launch the stable manager so a pending update is tried under the instance lock.
$Launcher = Get-Item -LiteralPath (Join-Path $Root 'PANGEA.exe')
if ($Launcher.PSIsContainer -or ($Launcher.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
  throw 'Expected a regular PANGEA.exe launcher in the installation directory.'
}
if ($PSCmdlet.ShouldProcess($Launcher.FullName, 'Start PANGEA')) {
  Start-Process -FilePath $Launcher.FullName -WorkingDirectory $Root
}
