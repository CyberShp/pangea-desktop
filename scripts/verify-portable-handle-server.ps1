$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$Tokens=$null; $Errors=$null
$Updater=Join-Path $PSScriptRoot '../build/apply-portable-update.ps1'
$Ast=[Management.Automation.Language.Parser]::ParseFile($Updater,[ref]$Tokens,[ref]$Errors)
if ($Errors.Count) { throw ($Errors | Out-String) }
foreach ($Function in $Ast.FindAll({param($Node) $Node -is [Management.Automation.Language.FunctionDefinitionAst]},$true)) { Invoke-Expression $Function.Extent.Text }
# Real persistent child/pipe protocol; only native scan and Windows Job are
# substituted. Native Windows coverage remains in handle-resolution.ps1.
$ServerBody=(Get-Command Invoke-UpdateHandleServer).Definition
$script:Starts=0
$script:StartDelayMs=0
function Write-UpdateLog { param($Message) }
function Start-UpdateHandleServer {
  $script:Starts++
  if ($script:StartDelayMs -gt 0) { Start-Sleep -Milliseconds $script:StartDelayMs }
  $Stub=@'
function Initialize-HandleInspector {
  if ('PangeaUpdateHandles' -as [type]) { return }
  Add-Type @"
using System;
using System.Threading;
public static class PangeaUpdateHandles {
  public static string LastScanStats = "total=10; files=2; pids=1; opened=1; skipped_hung=0; abandoned=0";
  public static object[] Scan(string root) {
    if(root == "timeout") Thread.Sleep(10000);
    if(root == "error") throw new Exception("fixture scan failure");
    return new object[] { new {Id=42, Created=123L, Path=root, Name="fixture", Critical=false, SameUser=true} };
  }
}
"@
}
'@
  $Code="[Console]::InputEncoding=[Text.Encoding]::ASCII`n" + $Stub + "`nfunction Invoke-UpdateHandleServer {`n"+$ServerBody+"`n}`nInvoke-UpdateHandleServer"
  $Info=New-Object Diagnostics.ProcessStartInfo
  $Info.FileName=[Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
  $Info.Arguments='-NoProfile -NonInteractive -EncodedCommand '+[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Code))
  $Info.UseShellExecute=$false; $Info.CreateNoWindow=$true
  $Info.RedirectStandardInput=$true; $Info.RedirectStandardOutput=$true; $Info.RedirectStandardError=$true
  $Worker=New-Object Diagnostics.Process; $Worker.StartInfo=$Info
  if (-not $Worker.Start()) { throw 'fixture start failed' }
  # Framework Process.Start already flushes its encoding preamble. Core's
  # default writer has none; inject one there to exercise the same boundary.
  $NativePreamble=$Worker.StandardInput.Encoding.GetPreamble()
  if ($NativePreamble.Length -eq 0) {
    $Preamble=[byte[]]@(239,187,191)
    $Worker.StandardInput.BaseStream.Write($Preamble,0,$Preamble.Length)
    $Worker.StandardInput.BaseStream.Flush()
  }
  Write-Host "INFO: stdin encoding=$($Worker.StandardInput.Encoding.WebName); native preamble bytes=$($NativePreamble.Length)"
  $Job=[pscustomobject]@{Worker=$Worker}
  $Job | Add-Member -MemberType ScriptMethod -Name Dispose -Value { if (-not $this.Worker.HasExited) { $this.Worker.Kill(); $null=$this.Worker.WaitForExit(5000) } }
  $script:HandleServerState=[pscustomobject]@{Process=$Worker; Job=$Job; Errors=$Worker.StandardError.ReadToEndAsync(); Sequence=0}
}
try {
  $First=@(Get-UpdateLockHolders 'C:\测试 [1]\source')
  $WorkerId=$script:HandleServerState.Process.Id
  $Second=@(Get-UpdateLockHolders 'D:\other')
  if ($First.Count -ne 1 -or $First[0].Path -cne 'C:\测试 [1]\source' -or $Second[0].Path -cne 'D:\other') { throw 'Protocol corrupted path or returned stale result' }
  if ($script:Starts -ne 1 -or $script:HandleServerState.Process.Id -ne $WorkerId -or $script:HandleServerState.Sequence -ne 2) { throw 'Worker was not reused' }
  Write-Output 'PASS: real pipe requests reuse one compiled worker and preserve Unicode literal paths'
  $WarmupJson=ConvertTo-Json -InputObject @{sequence=0; action='warmup'} -Compress
  $WarmupBytes=[Text.Encoding]::ASCII.GetBytes([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($WarmupJson))+"`n")
  $script:HandleServerState.Process.StandardInput.BaseStream.Write($WarmupBytes,0,$WarmupBytes.Length)
  $script:HandleServerState.Process.StandardInput.BaseStream.Flush()
  $WarmupRead=$script:HandleServerState.Process.StandardOutput.ReadLineAsync()
  if (-not $WarmupRead.Wait(5000) -or $null -eq $WarmupRead.Result) { throw 'Warmup request did not reply' }
  $WarmupReply=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($WarmupRead.Result)) | ConvertFrom-Json
  if ($WarmupReply.error -or [long]$WarmupReply.sequence -ne 0 -or @($WarmupReply.holders).Count -ne 0 -or $WarmupReply.stats -ne 'warmup') { throw 'Warmup reply contract mismatch' }
  Write-Output 'PASS: warmup action compiles inspector without running a scan'
  $Failed=$false
  try { $null=Get-UpdateLockHolders 'timeout' -TimeoutMilliseconds 100 } catch { $Failed=$true }
  if (-not $Failed -or $script:HandleServerState) { throw 'Timeout must discard worker and pending response' }
  if (Get-Process -Id $WorkerId -ErrorAction SilentlyContinue) { throw 'Timed out worker remained alive' }
  Write-Output 'PASS: timeout terminates owned worker and invalidates pending response'
  $script:StartDelayMs=250
  try {
    $ColdStart=@(Get-UpdateLockHolders 'C:\cold-start' -TimeoutMilliseconds 150)
    if ($ColdStart.Count -ne 1 -or $ColdStart[0].Path -cne 'C:\cold-start') { throw 'Cold start delay stole the scan timeout budget' }
    Write-Output 'PASS: worker startup delay does not consume the per-scan timeout budget'
  } finally { $script:StartDelayMs=0 }
  Stop-UpdateHandleServer
  $Recovered=@(Get-UpdateLockHolders 'C:\recovered')
  if ($script:Starts -ne 3 -or $Recovered[0].Path -cne 'C:\recovered') { throw 'Fresh worker did not recover after timeout' }
  $Failed=$false
  try { $null=Get-UpdateLockHolders 'error' } catch { $Failed=$_.Exception.Message -like '*fixture scan failure*' }
  if (-not $Failed -or $script:HandleServerState) { throw 'Scan failure must fail closed and discard worker' }
  Write-Output 'PASS: scan errors fail closed; next request uses a new worker'
} finally { Stop-UpdateHandleServer }
