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
$Rows = @(Get-Content -LiteralPath $Logs[0].FullName -Encoding UTF8 | ForEach-Object { $_ | ConvertFrom-Json })
$Last = $Rows[-1]
if ($Last.stage -cne 'done' -or $Last.ok -ne $true -or $Last.windows -ne $true -or $Last.nativeHost -ne $true) { throw 'Incomplete native Windows self-test.' }
$Resumed = @($Rows | Where-Object { $_.stage -eq 'resumed' })
if ($Resumed.Count -ne 1 -or !$Resumed[0].sameRun -or !$Resumed[0].sameTask -or $Resumed[0].activeWorkers -ne 0) { throw 'Unexpected task recovery.' }
foreach ($Stage in 'locks-ok','python-ok','business-complete','business-restart') {
  if ($Rows.stage -notcontains $Stage) { throw "Missing stage: $Stage" }
}
$Views = @($Rows | Where-Object { $_.stage -eq 'rendered' })
if ($Views.Count -ne 5 -or @($Views | Where-Object { !$_.policy -or $_.securityAlerts -ne 0 -or $_.warnings -ne 0 }).Count -ne 0) { throw 'Window or CSP gate failed.' }
@{sha256=$Hash; dsh=$Lock.dsh; desktop=$env:PANGEA_DESKTOP_SHA; passed=$true; events=$Rows} |
  ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $Receipt -Encoding utf8NoBOM
