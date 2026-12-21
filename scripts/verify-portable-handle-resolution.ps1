$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$Updater = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\build\apply-portable-update.ps1'))
$Tokens=$null; $Errors=$null
$Ast=[Management.Automation.Language.Parser]::ParseFile($Updater,[ref]$Tokens,[ref]$Errors)
if ($Errors.Count) { throw ($Errors | Out-String) }
foreach ($Function in $Ast.FindAll({param($Node) $Node -is [Management.Automation.Language.FunctionDefinitionAst]},$true)) { Invoke-Expression $Function.Extent.Text }
$Root = Join-Path ([IO.Path]::GetTempPath()) ('pangea-handles-' + [guid]::NewGuid())
$Installation=Join-Path $Root 'installation'
$Destination=Join-Path $Root 'renamed'
$Ready=Join-Path $Root 'holder.ready'
$LogPath=Join-Path $Root 'update.log'
$PlanPath=Join-Path $Root 'plan.json'
$script:UpdaterScriptPath=$Updater
$script:UpdateForm=$null
$script:PortableIOWorker=$true
$script:OwnedUpdateProcesses=@()
$script:ProtectedUpdateProcesses=@($PID)
$script:AutomaticUpdateCleanup=$false
$script:ConfirmationCount=0
$HolderProcess=$null
$SecondHolderProcess=$null
$UnrelatedProcess=$null
$FixtureDesktop=$null
$ManagedChild=$null
$script:ActiveProgramRoot=$Installation
$PipeHolderProcess=$null
function Confirm-UpdateHolderBatchStop {
  param([object[]]$Holders, [bool]$IncludesExplorer)
  $script:ConfirmationCount++
  throw 'Installation holder cleanup must never request confirmation.'
}

function Assert-ScalarHolderRecords {
  param([object[]]$Holders, [int[]]$ExpectedIds)
  if ($Holders.Count -ne $ExpectedIds.Count) {
    throw "Expected $($ExpectedIds.Count) scalar holder records, received $($Holders.Count). JSON arrays must be enumerated before returning from Get-UpdateLockHolders."
  }
  foreach ($Holder in $Holders) {
    if ($Holder -is [Array] -or $Holder.Id -is [Array] -or $Holder.Name -is [Array]) {
      throw 'Get-UpdateLockHolders returned a nested array instead of a single process record.'
    }
    if (($Holder.Id -isnot [int] -and $Holder.Id -isnot [long]) -or $Holder.Id -notin $ExpectedIds -or
        $Holder.Name -isnot [string] -or [string]::IsNullOrWhiteSpace($Holder.Name) -or
        $Holder.Critical -isnot [bool] -or $Holder.SameUser -isnot [bool]) {
      throw 'Holder PID, name and security flags must retain their scalar JSON types.'
    }
  }
  foreach ($ExpectedId in $ExpectedIds) {
    if (@($Holders | Where-Object { $_.Id -eq $ExpectedId }).Count -ne 1) {
      throw "Holder PID $ExpectedId was missing or duplicated."
    }
  }
}

New-Item -ItemType Directory -Path $Installation -Force | Out-Null
try {
  Initialize-HandleInspector
  $ControlDirectory=Join-Path $Root 'disposable-control'
  [IO.Directory]::CreateDirectory($ControlDirectory) | Out-Null
  $PlanPath=Join-Path $ControlDirectory 'plan.json'
  $Holders=@(Get-UpdateLockHolders $Installation)
  Assert-ScalarHolderRecords $Holders @()
  [IO.Directory]::Delete($ControlDirectory)
  $PlanPath=Join-Path $Root 'plan.json'
  Write-Output 'PASS: resident helper does not retain a CWD handle on the control directory'
  Write-Output 'PASS: zero holders return an empty pipeline, not a nested empty JSON array'
  $InspectorPid=$script:HandleServerState.Process.Id
  # Start an unrelated process blocked inside a synchronous NamedPipe ReadByte()
  # call to prove per-handle timeout/cancellation prevents deadlocking Scan().
  $PipeName='pangea-sync-pipe-' + [guid]::NewGuid().ToString('N')
  $PipeReady=Join-Path $Root 'pipe.ready'
  $PipeCode=@"
Add-Type -AssemblyName System.Core
`$server = New-Object System.IO.Pipes.NamedPipeServerStream('$PipeName', [System.IO.Pipes.PipeDirection]::InOut, 1, [System.IO.Pipes.PipeTransmissionMode]::Byte, [System.IO.Pipes.PipeOptions]::Asynchronous)
`$client = New-Object System.IO.Pipes.NamedPipeClientStream('.', '$PipeName', [System.IO.Pipes.PipeDirection]::InOut, [System.IO.Pipes.PipeOptions]::None)
`$wait = `$server.BeginWaitForConnection(`$null, `$null)
`$client.Connect(5000)
`$server.EndWaitForConnection(`$wait)
[IO.File]::WriteAllText('$($PipeReady.Replace("'","''"))','ready')
`$null = `$client.ReadByte()
"@
  $PipeEncoded=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($PipeCode))
  $PipeHolderProcess=Start-Process "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -ArgumentList @('-NoProfile','-EncodedCommand',$PipeEncoded) -WorkingDirectory $env:SystemRoot -WindowStyle Hidden -PassThru
  $PipeDeadline=(Get-Date).AddSeconds(10)
  while (-not (Test-Path -LiteralPath $PipeReady)) {
    if ((Get-Date) -ge $PipeDeadline) { throw 'Synchronous pipe fixture did not start.' }
    Start-Sleep -Milliseconds 50
  }
  Start-Sleep -Milliseconds 150
  # This PowerShell executable is outside the installation, but its native CWD
  # holds the installation directory open, reproducing a terminal lock.
  $Signal=Join-Path $Root 'probe.request'
  $Response=Join-Path $Root 'probe.response'
  $Code=@"
[IO.File]::WriteAllText('$($Ready.Replace("'","''"))','ready')
while (-not [IO.File]::Exists('$($Signal.Replace("'","''"))')) { Start-Sleep -Milliseconds 50 }
[IO.File]::WriteAllText('$($Response.Replace("'","''"))', [Environment]::CurrentDirectory)
Start-Sleep -Seconds 120
"@
  $Encoded=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Code))
  $HolderProcess=Start-Process "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -ArgumentList @('-NoProfile','-EncodedCommand',$Encoded) -WorkingDirectory $Installation -WindowStyle Hidden -PassThru
  $Deadline=(Get-Date).AddSeconds(10)
  while (-not (Test-Path -LiteralPath $Ready)) {
    if ((Get-Date) -ge $Deadline) { throw 'Holder did not start.' }
    Start-Sleep -Milliseconds 50
  }
  $Holders=@(Get-UpdateLockHolders $Installation)
  Assert-ScalarHolderRecords $Holders @($HolderProcess.Id)
  Write-Output 'PASS: one holder returns one scalar process record even with a blocked synchronous named pipe'
  if ($script:HandleServerState.Process.Id -ne $InspectorPid -or $script:HandleServerState.Sequence -lt 2) { throw 'Native handle inspector was not reused' }
  $LogContent=Get-Content -LiteralPath $LogPath -Raw -Encoding UTF8
  if ($LogContent -notmatch 'resident handle inspector ready: pid=\d+; startup_ms=\d+') { throw 'Handle inspector startup warmup log is missing.' }
  if ($LogContent -notmatch 'resident handle scan: sequence=\d+; elapsed_ms=\d+; total=\d+; files=\d+; pids=\d+; opened=\d+; skipped_hung=\d+; abandoned=\d+') { throw 'Handle scan stats log is missing.' }
  Write-Output 'PASS: handle inspector logs startup warmup and scan statistics separately'

  # A single JSON result cannot catch PowerShell 5.1 treating a JSON array as
  # one pipeline item. Two real CWD holders must be returned and classified
  # individually; an aggregated Critical bool[] is truthy even when all false.
  $SecondReady=Join-Path $Root 'second-holder.ready'
  $Code="[IO.File]::WriteAllText('$($SecondReady.Replace("'","''"))','ready'); Start-Sleep -Seconds 120"
  $Encoded=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Code))
  $SecondHolderProcess=Start-Process "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -ArgumentList @('-NoProfile','-EncodedCommand',$Encoded) -WorkingDirectory $Installation -WindowStyle Hidden -PassThru
  $Deadline=(Get-Date).AddSeconds(10)
  while (-not (Test-Path -LiteralPath $SecondReady)) {
    if ((Get-Date) -ge $Deadline) { throw 'Second holder did not start.' }
    Start-Sleep -Milliseconds 50
  }
  $Holders=@(Get-UpdateLockHolders $Installation)
  Assert-ScalarHolderRecords $Holders @($HolderProcess.Id, $SecondHolderProcess.Id)
  foreach ($Record in $Holders) {
    if ((Get-UpdateHolderPolicy $Record @() @() @($PID)) -ne 'protected') {
      throw "External CWD holder $($Record.Id) must be protected."
    }
  }
  Write-Output 'PASS: multiple actual CWD holders retain scalar PID, name and security flags'
  $Holder=$Holders | Where-Object { $_.Id -eq $HolderProcess.Id } | Select-Object -First 1
  if (-not $Holder) { throw 'Directory holder outside installation was not detected.' }
  Write-Output 'PASS: actual directory handle finds external terminal by CWD'
  if ([PangeaUpdateHandles]::Stop($Holder.Id, ([long]$Holder.Created + 1))) { throw 'Stale creation time allowed termination.' }
  $HolderProcess.Refresh()
  if ($HolderProcess.HasExited) { throw 'PID reuse guard killed the process.' }
  Write-Output 'PASS: mismatched process creation time cannot terminate a PID'
  $Services=@(Get-CimInstance Win32_Service -Filter "State='Running'" | ForEach-Object { [int]$_.ProcessId })
  if ((Get-UpdateHolderPolicy $Holder @() $Services @($PID)) -ne 'protected') { throw 'External terminal must be preserved.' }
  if ((Get-UpdateHolderPolicy $Holder @() @($Holder.Id) @($PID)) -ne 'protected') { throw 'Service process not protected.' }
  if ((Get-UpdateHolderPolicy $Holder @() @() @($Holder.Id)) -ne 'protected') { throw 'Updater ancestor not protected.' }
  $Fake=$Holder | Select-Object *; $Fake.Name='unknown-security-service'
  if ((Get-UpdateHolderPolicy $Fake @() @() @()) -ne 'protected') { throw 'Unknown process not protected.' }
  # Two real external CWD holders must survive legacy recovery. Verify that
  # the original process still handles a request with the original CWD.
  $Failure=''
  try { Move-UpdateDirectory $Installation $Destination -TimeoutSeconds 1 -ResolveLocks -MaxCleanupPasses 1 }
  catch { $Failure=$_.Exception.Message }
  if (-not $Failure.Contains("PID $($HolderProcess.Id)") -or (Test-Path -LiteralPath $Destination)) {
    throw "Legacy recovery did not retain the locked directory and identify its holder: $Failure"
  }
  [IO.File]::WriteAllText($Signal,'ping')
  $Deadline=(Get-Date).AddSeconds(10)
  while (-not [IO.File]::Exists($Response) -or [IO.File]::ReadAllText($Response) -ine $Installation) {
    if ((Get-Date) -ge $Deadline) { throw 'External terminal stopped responding or lost its original working directory.' }
    Start-Sleep -Milliseconds 100
  }
  foreach ($External in @($HolderProcess, $SecondHolderProcess)) {
    $External.Refresh()
    if ($External.HasExited) { throw 'Legacy recovery ended an external shell.' }
  }
  Write-Output 'PASS: real CWD holders stay alive and the original shell still answers from the same working directory'

  # Two copies of the same bundled Node executable. Only the child born
  # beneath this exact Desktop fixture is eligible for writer shutdown.
  $NodePath=(Get-Command node.exe).Source
  $DesktopPath=Join-Path $Installation 'PANGEA Desktop.exe'
  $BundledNode=Join-Path $Installation 'resources\app\node_modules\node\bin\node.exe'
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($BundledNode)) | Out-Null
  [IO.File]::Copy($NodePath,$DesktopPath)
  [IO.File]::Copy($NodePath,$BundledNode)
  $PidFile=Join-Path $Installation 'managed.pid'
  $NodeFixture=@'
const { spawn } = require('node:child_process')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
const child = spawn(join(__dirname, 'resources/app/node_modules/node/bin/node.exe'),
  ['-e','setTimeout(()=>{},120000)'], { windowsHide:true, stdio:'ignore' })
child.once('spawn', () => writeFileSync(join(__dirname,'managed.pid'),String(child.pid)))
process.on('exit', () => child.kill())
setTimeout(() => process.exit(0), 120000)
'@
  [IO.File]::WriteAllText((Join-Path $Installation 'fixture.cjs'),$NodeFixture)
  $UnrelatedProcess=Start-Process $BundledNode -ArgumentList @('-e','"setTimeout(()=>{},120000)"') -WorkingDirectory $Installation -WindowStyle Hidden -PassThru
  $FixtureDesktop=Start-Process $DesktopPath -ArgumentList 'fixture.cjs' -WorkingDirectory $Installation -WindowStyle Hidden -PassThru
  $Deadline=(Get-Date).AddSeconds(15)
  while (-not [IO.File]::Exists($PidFile) -or -not [IO.File]::ReadAllText($PidFile)) {
    if ((Get-Date) -ge $Deadline -or $FixtureDesktop.HasExited) { throw 'Desktop fixture did not spawn the bundled Node child.' }
    Start-Sleep -Milliseconds 100
  }
  $ManagedChild=Get-Process -Id ([int][IO.File]::ReadAllText($PidFile))
  $null=$ManagedChild.Handle
  if ($ManagedChild.Path -ine $BundledNode) { $ManagedChild.Dispose(); $ManagedChild=$null; throw 'Unexpected managed child path.' }
  $script:OwnedUpdateProcesses=@(Get-OwnedUpdateProcesses $FixtureDesktop.Id $DesktopPath)
  if ($script:OwnedUpdateProcesses.Count -ne 1 -or $script:OwnedUpdateProcesses[0].Id -ne $ManagedChild.Id) {
    throw 'Ownership snapshot did not isolate the actual bundled Node descendant.'
  }
  $script:AutomaticUpdateCleanup=$true
  Stop-PortableOwnedWriters -InstallRoot $Installation
  if (-not $ManagedChild.WaitForExit(5000)) { throw 'Managed runtime still running after writer cleanup.' }
  foreach ($External in @($UnrelatedProcess,$HolderProcess,$SecondHolderProcess)) {
    $External.Refresh()
    if ($External.HasExited) { throw 'Writer cleanup affected an external process.' }
  }
  if ($script:ConfirmationCount) { throw 'Unexpected external process prompt.' }
  Write-Output 'PASS: verified child exits while external shells and another instance of the very same Node remain alive'
  $Identity=[pscustomobject]@{Id=$FixtureDesktop.Id; Created=$FixtureDesktop.StartTime.ToUniversalTime().ToFileTimeUtc()}
  $Stale=[pscustomobject]@{Id=$Identity.Id; Created=([long]$Identity.Created + 1)}
  $Rejected=$false
  try { Wait-UpdateDesktopExit $FixtureDesktop.Id $Stale -TimeoutSeconds 1 } catch { $Rejected=$true }
  $FixtureDesktop.Refresh()
  if (-not $Rejected -or $FixtureDesktop.HasExited) { throw 'Desktop timeout bypassed original identity validation.' }
  Wait-UpdateDesktopExit $FixtureDesktop.Id $Identity -TimeoutSeconds 1
  $FixtureDesktop.Refresh()
  if (-not $FixtureDesktop.HasExited) { throw 'Desktop timeout did not force the exact process to exit.' }
  Write-Output 'PASS: Desktop exit timeout terminates only the original process identity'
} finally {
  Stop-UpdateHandleServer
  foreach ($Proc in @($FixtureDesktop,$ManagedChild)) {
    if ($Proc) { $Proc.Refresh(); if (-not $Proc.HasExited) { $Proc.Kill(); $Proc.WaitForExit() }; $Proc.Dispose() }
  }
  if ($PipeHolderProcess) { $PipeHolderProcess.Refresh(); if (-not $PipeHolderProcess.HasExited) { $PipeHolderProcess.Kill(); $PipeHolderProcess.WaitForExit() }; $PipeHolderProcess.Dispose() }
  if ($HolderProcess) { $HolderProcess.Refresh(); if (-not $HolderProcess.HasExited) { $HolderProcess.Kill(); $HolderProcess.WaitForExit() }; $HolderProcess.Dispose() }
  if ($SecondHolderProcess) { $SecondHolderProcess.Refresh(); if (-not $SecondHolderProcess.HasExited) { $SecondHolderProcess.Kill(); $SecondHolderProcess.WaitForExit() }; $SecondHolderProcess.Dispose() }
  if ($UnrelatedProcess) { $UnrelatedProcess.Refresh(); if (-not $UnrelatedProcess.HasExited) { $UnrelatedProcess.Kill(); $UnrelatedProcess.WaitForExit() }; $UnrelatedProcess.Dispose() }
  if (Test-Path -LiteralPath $LogPath) { Get-Content -LiteralPath $LogPath | Write-Output }
  Remove-PortableDirectory $Root
}
$global:LASTEXITCODE=0
