[CmdletBinding()]
param([Parameter(Mandatory = $true)][string]$Output)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$Compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$Icon = Join-Path (Split-Path -Parent $PSScriptRoot) 'icon.ico'
$Source = Join-Path $PSScriptRoot 'PortableLauncher.cs'
if (-not (Test-Path -LiteralPath $Compiler -PathType Leaf)) {
  throw "The Windows .NET Framework compiler is required to build the portable launcher: $Compiler"
}
& $Compiler /nologo /target:winexe /optimize+ /platform:x64 /codepage:65001 /reference:System.Runtime.Serialization.dll "/win32icon:$Icon" "/out:$Output" $Source
if ($LASTEXITCODE -ne 0 -or -not [IO.File]::Exists($Output)) {
  throw "Failed to build the portable launcher: $Output"
}
