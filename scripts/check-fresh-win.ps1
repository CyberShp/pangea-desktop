[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$PackageDirectory,
  [Parameter(Mandatory=$true)][string]$ExpectedSha256,
  [Parameter(Mandatory=$true)][string]$Receipt
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$Zip = Join-Path $PackageDirectory 'PANGEA-windows-x64-unsigned.zip'
$Hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $Zip).Hash.ToLowerInvariant()
if ($ExpectedSha256 -cnotmatch '^[a-f0-9]{64}$' -or $Hash -cne $ExpectedSha256) { throw 'Unexpected package digest.' }
$Dest = Join-Path $env:RUNNER_TEMP ('fresh-' + [guid]::NewGuid().ToString('N').Substring(0,8))
New-Item -ItemType Directory -Path $Dest | Out-Null
tar.exe -xf $Zip -C $Dest
if ($LASTEXITCODE) { throw 'Failed to extract the Windows package.' }
$Root = Join-Path $Dest 'PANGEA'
$Metadata = Get-Content -LiteralPath (Join-Path $Root 'versions.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$Lock = Get-Content -LiteralPath (Join-Path $PSScriptRoot '../rc4/components.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($Metadata.platform -cne 'win32-x64' -or $Metadata.profile -cne 'fresh' -or $Metadata.dsh -cne $Lock.dsh) { throw 'Incompatible profile.' }
foreach ($Name in 'desktop','dshPangea','pangeaAgent','pangeaVerify') {
  if ($Metadata.$Name -cne $Lock.$Name -or $Metadata.inputSha256.$Name -cne $Lock.inputSha256.$Name) { throw "Component drift: $Name" }
}
& (Join-Path $PSScriptRoot 'start-acp-dev.ps1') -PackageDirectory $Root -WhatIf
$Local = Join-Path $Dest 'local'
New-Item -ItemType Directory -Path $Local | Out-Null
$env:LOCALAPPDATA = $Local
$Process = Start-Process -FilePath (Join-Path $Root 'PANGEA.exe') -ArgumentList '--check' -Wait -PassThru
if ($Process.ExitCode -ne 0) { throw "PANGEA self-test failed: $($Process.ExitCode)" }
$Logs = @(Get-ChildItem -LiteralPath (Join-Path $Local 'PANGEA-v16') -Filter 'status-*.jsonl' -File)
if ($Logs.Count -ne 1) { throw 'No unique fresh self-test log.' }
$Node = Join-Path $Root 'rc4/node/bin/node.exe'
& $Node (Join-Path $PSScriptRoot 'check-fresh-events.mjs') $Logs[0].FullName $Receipt $Hash $Lock.dsh
if ($LASTEXITCODE -ne 0) { throw 'Windows receipt validation failed. See the event check above.' }
