# Production supervisor/IO-worker/launch/health/rollback integration. The UI
# monitor is substituted because CI has no interactive desktop. The executable
# is a native health fixture, not Electron; signature admission has separate tests.
[CmdletBinding()]
param([int]$FileCount=0,[long]$UserBytes=0,[string]$ReportPath='.pangea-build/verification/portable-zero-copy-lifecycle.json')
$ErrorActionPreference='Stop';Set-StrictMode -Version Latest
$Source=Join-Path $PSScriptRoot '../build/apply-portable-update.ps1'
$Root=Join-Path ([IO.Path]::GetTempPath()) ('pangea-lifecycle-'+[guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($Root)|Out-Null
$Utf8=New-Object Text.UTF8Encoding($true)
$Text=[IO.File]::ReadAllText($Source);$t=$null;$e=$null
$a=[Management.Automation.Language.Parser]::ParseInput($Text,[ref]$t,[ref]$e)
$Ui=@($a.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Open-UpdateWindow'},$true))
if($e.Count -or $Ui.Count -ne 1){throw 'Cannot locate production UI boundary'}
$Replacement='function Open-UpdateWindow { $script:UpdateMonitor=[Diagnostics.Process]::GetCurrentProcess() }'
$Text=$Text.Remove($Ui[0].Extent.StartOffset,$Ui[0].Extent.EndOffset-$Ui[0].Extent.StartOffset).Insert($Ui[0].Extent.StartOffset,$Replacement)
foreach($f in $a.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst]},$true)){Invoke-Expression $f.Extent.Text}
$script:PortableIOWorker=$true;$script:UpdateForm=$null
# The runner's TEMP can contain an 8.3 alias. Compare the same canonical paths
# as the supervisor and Get-Process when checking the live application.
Initialize-PortableTransactionPaths
$Root=[PangeaTransactionPaths]::Parent($Root)
$Helper=Join-Path $Root 'updater-fixture.ps1';[IO.File]::WriteAllText($Helper,$Text,$Utf8)
$Exe=Join-Path $Root 'fixture.exe'
$FixtureSource=Join-Path $Root 'DesktopFixture.cs'
[IO.File]::WriteAllText($FixtureSource, @'
using System;
using System.IO;
using System.Diagnostics;
using System.Threading;
using System.Text.RegularExpressions;
public class DesktopFixture {
  public static int Main(string[] args) {
    string root=AppDomain.CurrentDomain.BaseDirectory;
    string text=File.ReadAllText(Path.Combine(root,"resources/pangea-manifest.json"));
    string version=Regex.Match(text,"[0-9]+\\.[0-9]+\\.[0-9]+").Value;
    DirectoryInfo folder = new DirectoryInfo(root.TrimEnd(Path.DirectorySeparatorChar));
    string install = version!="3.0.34" ? folder.Parent.Parent.FullName : folder.FullName;
    if (Array.IndexOf(args, "--fixture-cold") >= 0) {
      File.WriteAllText(Path.Combine(install, "launch-root/cold-start.tmp"), folder.FullName);
      File.Move(Path.Combine(install, "launch-root/cold-start.tmp"),Path.Combine(install, "launch-root/cold-start.txt"));
      return 0;
    }
    if(version!="3.0.34") {
      File.WriteAllText(Path.Combine(install,"launch-root/new-edit.txt"),"new version data");
      File.Copy(Path.Combine(root,"resources/pangea-runtime/.agents/pangea/dsh.md"),
                Path.Combine(install,"launch-root/.agents/pangea/dsh.md"),true);
    }
    if(text.Contains("fail_start")) {
      // Leave time for the supervisor to record the child and enter the health check.
      Thread.Sleep(1000);
      // Electron's app.quit() can exit with code 0 after a bootstrap exception.
      Console.Error.WriteLine("[desktop] candidate failed Error: fixture workspace startup failed");
      Console.Error.WriteLine("    at private-stack");
      Console.Error.Flush();
      return 0;
    }
    foreach(string arg in args) if(arg.StartsWith("--pangea-update-health=")) {
      string path=arg.Substring("--pangea-update-health=".Length);
      File.WriteAllText(path,"{\"schema_version\":1,\"pid\":"+Process.GetCurrentProcess().Id+",\"version\":\""+version+"\",\"healthy_at\":\""+DateTime.UtcNow.ToString("o")+"\"}");
    }
    Thread.Sleep(1200000);return 0;
  }
}
'@)
$Compiler=Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
& $Compiler /nologo /target:winexe "/out:$Exe" $FixtureSource
if ($LASTEXITCODE -ne 0) { throw 'Could not compile the native Desktop fixture.' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$Checks=[Collections.Generic.List[string]]::new()
$Report=@{status='running';checks=$Checks;extra_package_files=$FileCount;user_payload_bytes=$UserBytes;supervisor_ms=@{};scope='Production main supervisor with UI monitor substitution; real native fixture executable and real worker processes, health and rollback. No Electron business acceptance.'}
# This process is independent of the supervisor. Probe the same console and its
# native CWD before and after activation, including the rollback path.
function Start-IndependentTerminal([string]$Directory) {
  $Code = @'
$ErrorActionPreference = 'Stop'
# Set the native CWD once, before the initial challenge, even if the shell
# selected a different directory during its own startup.
[Environment]::CurrentDirectory = $env:PANGEA_PROBE_CWD
$base = Join-Path $env:PANGEA_PROBE_ROOT "terminal-$PID"
while (-not [IO.File]::Exists("$base.stop")) {
  if (-not [IO.File]::Exists("$base.request")) { Start-Sleep -Milliseconds 50; continue }
  $request = [IO.File]::ReadAllText("$base.request")
  [IO.File]::Delete("$base.request")
  $response = "$PID|$([Environment]::CurrentDirectory)|$request|$([IO.File]::Exists('same.txt'))"
  [IO.File]::WriteAllText("$base.tmp",$response)
  [IO.File]::Move("$base.tmp","$base.$request")
}
'@
  $Info = New-Object Diagnostics.ProcessStartInfo
  $Info.FileName = Join-Path $PSHOME 'powershell.exe'
  $Info.WorkingDirectory = $Directory
  $Info.UseShellExecute = $false
  $Info.CreateNoWindow = $true
  # Keep the probe outside the installation and independent of the host's
  # redirected console encoding. Each challenge needs a fresh response.
  $Info.EnvironmentVariables['PANGEA_PROBE_ROOT'] = $Root
  $Info.EnvironmentVariables['PANGEA_PROBE_CWD'] = $Directory
  $Info.Arguments = '-NoLogo -NoProfile -NonInteractive -EncodedCommand ' +
    [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Code))
  return [Diagnostics.Process]::Start($Info)
}
function Assert-Terminal($Terminal, [string]$Directory) {
  if ($Terminal.HasExited) { throw "External terminal $($Terminal.Id) exited." }
  $Nonce = [guid]::NewGuid().ToString('N')
  $Base = Join-Path $Root "terminal-$($Terminal.Id)"
  [IO.File]::WriteAllText("$Base.input",$Nonce)
  [IO.File]::Move("$Base.input","$Base.request")
  $Deadline = [DateTime]::UtcNow.AddSeconds(15)
  while (-not [IO.File]::Exists("$Base.$Nonce")) {
    if ($Terminal.HasExited) { throw "Terminal $($Terminal.Id) exited with $($Terminal.ExitCode) probing $Directory" }
    if ([DateTime]::UtcNow -ge $Deadline) { throw "No response from terminal $($Terminal.Id) in $Directory" }
    Start-Sleep -Milliseconds 50
  }
  $Actual = [IO.File]::ReadAllText("$Base.$Nonce")
  $Expected = "$($Terminal.Id)|$Directory|$Nonce|True"
  if ($Actual -ine $Expected) { throw "Terminal mismatch. Expected '$Expected', received '$Actual'." }
}
function Stop-IndependentTerminal($Terminal) {
  try {
    if (-not $Terminal.HasExited) {
      [IO.File]::WriteAllText((Join-Path $Root "terminal-$($Terminal.Id).stop"),'stop')
      if (-not $Terminal.WaitForExit(5000)) { $Terminal.Kill(); $null=$Terminal.WaitForExit(5000) }
    }
  } finally { $Terminal.Dispose() }
}
function Assert-ColdLaunch([string]$Install, [string]$Active) {
  $Info = New-Object Diagnostics.ProcessStartInfo
  $Info.FileName = Join-Path $Install 'PANGEA Desktop.exe'
  [IO.File]::Delete((Join-Path $Install 'launch-root/cold-start.txt'))
  $Info.Arguments = '--fixture-cold'
  $Info.WorkingDirectory = $Install
  $Info.UseShellExecute = $false
  $Child = [Diagnostics.Process]::Start($Info)
  try {
    if (-not $Child.WaitForExit(15000) -or $Child.ExitCode -ne 0) { throw 'The original entry point did not restart Desktop.' }
    $ResultFile = Join-Path $Install 'launch-root/cold-start.txt'
    $Deadline = [DateTime]::UtcNow.AddSeconds(15)
    while (-not [IO.File]::Exists($ResultFile) -and [DateTime]::UtcNow -lt $Deadline) { Start-Sleep -Milliseconds 50 }
    if ([IO.File]::ReadAllText($ResultFile).TrimEnd('\') -ine $Active.TrimEnd('\')) {
      throw 'The original entry point selected a different version on cold launch.'
    }
  } finally {
    if (-not $Child.HasExited) { $Child.Kill(); $null = $Child.WaitForExit(5000) }
    $Child.Dispose()
  }
}
function Json([string]$Path,$Value){[IO.File]::WriteAllText($Path,($Value|ConvertTo-Json -Depth 8 -Compress),(New-Object Text.UTF8Encoding($false)))}
function Entry([string]$Base,[string]$Relative){$p=Join-Path $Base $Relative;return @{path=$Relative;size=(Get-Item -LiteralPath $p).Length;sha256=(Get-FileHash -LiteralPath $p).Hash.ToLowerInvariant()}}
# Reuse the same installation and keep independent terminals alive in both
# the installation and the first version directory for a second real patch.
function Test-SecondActivation($Plan,$Pointer,$Active,$Terminal) {
  $Run2 = Join-Path $Updates 'run-second'
  $Build = Join-Path $Case 'second-package'
  foreach ($Dir in @($Run2,(Join-Path $Build 'target/resources/update'),(Join-Path $Build 'payload/resources'))) {
    [IO.Directory]::CreateDirectory($Dir) | Out-Null
  }
  $VersionFile='resources/pangea-manifest.json'
  $Manifest='resources/update/pangea-package-manifest.json'
  Json (Join-Path $Build "payload/$VersionFile") @{product=@{version='3.0.36'}}
  $Delta=Entry (Join-Path $Build 'payload') $VersionFile
  $Files=@(([IO.File]::ReadAllText((Join-Path $Active $Manifest)) | ConvertFrom-Json).files | Where-Object { $_.path -ne $VersionFile })
  Json (Join-Path $Build "target/$Manifest") @{schema_version=1;product='PANGEA Desktop';version='3.0.36';channel='stable';files=($Files+@($Delta))}
  [IO.File]::WriteAllText((Join-Path $Build "target/$Manifest.sig"),'fixture-signature')
  Json (Join-Path $Build 'pangea-patch-manifest.json') @{schema_version=1;product='PANGEA Desktop';from_version='3.0.35';to_version='3.0.36';files=@($Delta)}
  $Zip=Join-Path $Run2 'second.zip'
  [IO.Compression.ZipFile]::CreateFromDirectory($Build,$Zip)
  $Next=$Plan.Clone()
  $Next.package_path=$Zip
  $Next.expected_version='3.0.36'
  $Next.expected_base_version='3.0.35'
  $Next.expected_size=(Get-Item -LiteralPath $Zip).Length
  $Next.expected_sha256=(Get-FileHash -LiteralPath $Zip).Hash.ToLowerInvariant()
  $Next.operation='prepare'
  $Next.active_root=$Active
  $Next.expected_generation=1
  $Next.candidate_id='v123456789abc'
  $Next.handoff_required=$false
  $Next.health_marker=Join-Path $Run2 'healthy.json'
  $Next.log_path=Join-Path $Run2 'prepare.log'
  $Path=Join-Path $Run2 'update-plan.json'
  Json $Path $Next
  $PreviousTerminal=Start-IndependentTerminal $Active
  $Engine=Join-Path $PSHOME 'powershell.exe'
  try {
    Assert-Terminal $PreviousTerminal $Active
    & $Engine -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Helper -PlanPath $Path -PrepareOnly
    if ($LASTEXITCODE -ne 0) { throw ([IO.File]::ReadAllText($Next.log_path)) }
    if (([IO.File]::ReadAllText($Current)|ConvertFrom-Json).active -cne $Pointer.active) { throw 'Preparation changed current version' }
    $Next.operation='activate'
    $Next.handoff_required=$true
    $Next.log_path=Join-Path $Run2 'activate.log'
    Json $Path $Next
    [IO.File]::WriteAllText("$Path.continue",'go')
    # The stable launcher stays read-locked for the entire second switch.
    $Held=[IO.File]::Open((Join-Path $Install 'PANGEA Desktop.exe'),'Open','Read','Read')
    try {
      & $Engine -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Helper -PlanPath $Path
      if ($LASTEXITCODE -ne 0) { throw ([IO.File]::ReadAllText($Next.log_path)) }
    } finally { $Held.Dispose() }
    $Published=[IO.File]::ReadAllText($Current)|ConvertFrom-Json
    if ($Published.generation -ne 2 -or $Published.previous -cne $Pointer.active -or $Published.active -cne $Next.candidate_id) {
      throw 'Second activation selected an unexpected version.'
    }
    $NewRoot=Join-Path (Join-Path $Install 'versions') $Published.active
    $Healthy=[IO.File]::ReadAllText($Next.health_marker)|ConvertFrom-Json
    $Live=Get-Process -Id $Healthy.pid
    try {
      if ($Healthy.version -ne '3.0.36' -or $Live.Path -ine (Join-Path $NewRoot 'PANGEA Desktop.exe')) { throw 'Unexpected second health process' }
      $Live.Kill()
      if (-not $Live.WaitForExit(5000)) { throw 'Second fixture did not exit' }
    } finally { $Live.Dispose() }
    [IO.File]::WriteAllText((Join-Path $Active 'same.txt'),'changed after switch')
    if ([IO.File]::ReadAllText((Join-Path $NewRoot 'same.txt')) -cne 'same signed package bytes') { throw 'Version files are not isolated' }
    Assert-ColdLaunch $Install $NewRoot
    Assert-Terminal $PreviousTerminal $Active
    Assert-Terminal $Terminal $Install
    $Message='second patch: original shortcut, read-locked entry, preparation, independent files, both terminals responsive'
    $Checks.Add($Message)
    Write-Output "PASS: $Message"
  } finally {
    Stop-IndependentTerminal $PreviousTerminal
  }
}
try {
  $Launcher = Join-Path $Root 'pangea-launcher.exe'
  & (Join-Path $PSScriptRoot '../build/launcher/build.ps1') -Output $Launcher
  $Modes=if($FileCount -gt 0){@('healthy')}else{@('healthy','failed-start')}
  foreach($Mode in $Modes) {
    $Case=Join-Path $Root $Mode;$Install=Join-Path $Case 'installed [native]';$ArchiveRoot=Join-Path $Case 'archive'
    $Updates=Join-Path $Case 'profile/updates';$Run=Join-Path $Updates 'run-lifecycle';$PlanPath=Join-Path $Run 'update-plan.json'
    foreach($Dir in @('resources/update','launch-root/.agents/pangea','local-skills')){[IO.Directory]::CreateDirectory((Join-Path $Install $Dir))|Out-Null}
    [IO.Directory]::CreateDirectory($Run)|Out-Null
    [IO.File]::Copy($Exe,(Join-Path $Install 'PANGEA Desktop.exe'))
    [IO.File]::WriteAllText((Join-Path $Install 'same.txt'),'same signed package bytes')
    [IO.File]::WriteAllText((Join-Path $Install 'launch-root/.agents/pangea/dsh.md'),'original program content')
    [IO.File]::WriteAllText((Join-Path $Install 'launch-root/keep.txt'),'user data')
    [IO.File]::WriteAllText((Join-Path $Install 'local-skills/keep.txt'),'private skill')
    Json (Join-Path $Install 'resources/pangea-manifest.json') @{product=@{version='3.0.34'}}
    $Files=@((Entry $Install 'PANGEA Desktop.exe'),(Entry $Install 'same.txt'),(Entry $Install 'resources/pangea-manifest.json'))
    if($FileCount -gt 0) {
      $Inventory=[Collections.Generic.List[object]]::new();foreach($File in $Files){$Inventory.Add($File)}
      $Bytes=[Text.Encoding]::UTF8.GetBytes(('fixture'+('x'*505)));$Sha=[Security.Cryptography.SHA256]::Create();try{$Hash=([BitConverter]::ToString($Sha.ComputeHash($Bytes))).Replace('-','').ToLowerInvariant()}finally{$Sha.Dispose()}
      for($i=0;$i -lt $FileCount;$i++){
        $Relative=('resources/fixture/d{0:000}/f{1:000000}.js' -f [int][Math]::Floor($i/1000),$i);$Path=Join-Path $Install $Relative
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path))|Out-Null;[IO.File]::WriteAllBytes($Path,$Bytes)
        $Inventory.Add(@{path=$Relative;size=$Bytes.Length;sha256=$Hash})
      }
      $Files=$Inventory.ToArray()
    }
    if($UserBytes -gt 0) {
      $Stream=[IO.File]::Create((Join-Path $Install 'launch-root/repository.bin'))
      try{$Block=New-Object byte[] 1048576;$Block[0]=19;$Left=$UserBytes;while($Left -gt 0){$Count=[int][Math]::Min($Left,$Block.Length);$Stream.Write($Block,0,$Count);$Left-=$Count};$Stream.Flush($true)}finally{$Stream.Dispose()}
      $DataHash=(Get-FileHash -LiteralPath (Join-Path $Install 'launch-root/repository.bin')).Hash
    }
    Json (Join-Path $Install 'resources/update/pangea-package-manifest.json') @{schema_version=1;product='PANGEA Desktop';version='3.0.34';channel='stable';files=$Files}
    [IO.File]::WriteAllText((Join-Path $Install 'resources/update/pangea-package-manifest.json.sig'),'fixture-signature')
    $Payload = Join-Path $ArchiveRoot 'payload'
    [IO.Directory]::CreateDirectory((Join-Path $Payload 'resources/update')) | Out-Null
    [IO.Directory]::CreateDirectory((Join-Path $Payload 'resources/pangea-runtime/.agents/pangea')) | Out-Null
    [IO.File]::Copy($Launcher,(Join-Path $Payload 'resources/update/pangea-launcher.exe'))
    [IO.File]::Copy($Source,(Join-Path $Payload 'resources/update/apply-portable-update.ps1'))
    [IO.File]::WriteAllText((Join-Path $Payload 'resources/pangea-runtime/.agents/pangea/dsh.md'),'candidate program content')
    [IO.Directory]::CreateDirectory((Join-Path $ArchiveRoot 'target/resources/update'))|Out-Null
    $Product=@{product=@{version='3.0.35'}};if($Mode -eq 'failed-start'){$Product.fail_start=$true}
    Json (Join-Path $ArchiveRoot 'payload/resources/pangea-manifest.json') $Product
    $Changed=@(
      (Entry $Payload 'resources/pangea-manifest.json'),
      (Entry $Payload 'resources/update/pangea-launcher.exe'),
      (Entry $Payload 'resources/update/apply-portable-update.ps1'),
      (Entry $Payload 'resources/pangea-runtime/.agents/pangea/dsh.md')
    )
    Json (Join-Path $ArchiveRoot 'target/resources/update/pangea-package-manifest.json') @{schema_version=1;product='PANGEA Desktop';version='3.0.35';channel='stable';files=(@($Files|Where-Object {$_.path -ne 'resources/pangea-manifest.json'})+@($Changed))}
    [IO.File]::WriteAllText((Join-Path $ArchiveRoot 'target/resources/update/pangea-package-manifest.json.sig'),'fixture-signature')
    Json (Join-Path $ArchiveRoot 'pangea-patch-manifest.json') @{schema_version=1;product='PANGEA Desktop';from_version='3.0.34';to_version='3.0.35';files=@($Changed)}
    $Archive=Join-Path $Run 'patch.zip';[IO.Compression.ZipFile]::CreateFromDirectory($ArchiveRoot,$Archive)
    $Plan=@{schema_version=2;install_root=$Install;package_path=$Archive;executable_name='PANGEA Desktop.exe';expected_version='3.0.35';expected_base_version='3.0.34';package_type='patch';package_channel='stable';expected_size=(Get-Item $Archive).Length;expected_sha256=(Get-FileHash $Archive).Hash.ToLowerInvariant();health_marker=(Join-Path $Run 'healthy.json');result_path=(Join-Path $Updates 'last-update-result.json');log_path=(Join-Path $Run 'update.log');parent_pid=0;startup_health_timeout_seconds=30;allow_owned_process_cleanup=$false}
    # A released 3.0.34 client cannot supply a slot ID, active root or generation.
    $Plan.user_data_root = Join-Path $Case 'profile'
    Json $PlanPath $Plan
    $Info=New-Object Diagnostics.ProcessStartInfo;$Info.FileName=Join-Path $PSHOME 'powershell.exe';$Info.Arguments='-NoProfile -ExecutionPolicy Bypass -File "'+$Helper+'" -PlanPath "'+$PlanPath+'"';$Info.UseShellExecute=$false;$Info.RedirectStandardError=$true
    $Info.EnvironmentVariables['PANGEA_USER_DATA_DIR'] = $Plan.user_data_root
    $Process = $null
    $Terminal = Start-IndependentTerminal $Install
    try {
      Assert-Terminal $Terminal $Install
      $Timer=[Diagnostics.Stopwatch]::StartNew()
      $Process=[Diagnostics.Process]::Start($Info);$Errors=$Process.StandardError.ReadToEndAsync()
      if(-not $Process.WaitForExit(900000)){throw 'Lifecycle supervisor timed out'}
      $Timer.Stop();$Report.supervisor_ms[$Mode]=$Timer.ElapsedMilliseconds;Write-Output ('SUPERVISOR '+$Mode+'='+$Timer.ElapsedMilliseconds+'ms')
      if(-not [IO.File]::Exists($Plan.result_path)){throw ('No supervisor result: '+$Errors.Result)}
      $Result=[IO.File]::ReadAllText($Plan.result_path)|ConvertFrom-Json
      $ExpectedStatus=if($Mode -eq 'healthy'){'success'}else{'failed'};$ExpectedVersion=if($Mode -eq 'healthy'){'3.0.35'}else{'3.0.34'}
      if($Result.status -ne $ExpectedStatus -or ($Mode -eq 'failed-start' -and $Result.rollback -ne 'restored')){throw ($Result|ConvertTo-Json -Compress)}
      if ($Mode -eq 'failed-start') {
        $Progress = [IO.File]::ReadAllText("$PlanPath.progress.json") | ConvertFrom-Json
        if ($Result.message -notmatch 'fixture workspace startup failed' -or $Result.message -notmatch '退出码 0' -or
            $Result.message -match 'private-stack|已有实例' -or $Progress.message -cne $Result.message) {
          throw "Candidate diagnostic did not survive rollback: $($Result.message)"
        }
      }
      Assert-Terminal $Terminal $Install
      $Current = Join-Path $Install '.pangea-switch/current.json'
      $Asset = Join-Path $Install 'launch-root/.agents/pangea/dsh.md'
      if ($Mode -eq 'healthy') {
        $Pointer=[IO.File]::ReadAllText($Current)|ConvertFrom-Json
        if ($Pointer.active -cnotmatch '^v[0-9a-f]{12}$' -or $Pointer.previous -ne 'legacy' -or $Pointer.generation -ne 1) {
          throw 'The first committed pointer does not describe a migrated installation.'
        }
        $Active = Join-Path (Join-Path $Install 'versions') $Pointer.active
        $ExpectedExe = $Launcher
        $ExpectedAsset = 'candidate program content'
      } else {
        if ([IO.File]::Exists($Current)) { throw 'A failed first update published a pointer.' }
        $Active = $Install
        $ExpectedExe = $Exe
        $ExpectedAsset = 'original program content'
      }
      if ((Get-FileHash -LiteralPath (Join-Path $Install 'PANGEA Desktop.exe')).Hash -ne (Get-FileHash -LiteralPath $ExpectedExe).Hash) {
        throw 'Wrong executable at the stable Desktop entry point.'
      }
      if ([IO.File]::ReadAllText($Asset) -cne $ExpectedAsset) { throw 'Workspace program content did not follow the selected version.' }
      if((Get-PortableRootIdentity $Active).version -ne $ExpectedVersion){throw 'Supervisor selected wrong version'}
      foreach($Pair in @(@('launch-root/keep.txt','user data'),@('local-skills/keep.txt','private skill'),@('launch-root/new-edit.txt','new version data'))){if([IO.File]::ReadAllText((Join-Path $Install $Pair[0])) -ne $Pair[1]){throw 'Supervisor lost user bytes'}}
      $Health=if($Mode -eq 'healthy'){$Plan.health_marker}else{"$PlanPath.rollback-healthy.json"}
      if(-not [IO.File]::Exists($Health)){throw 'Expected healthy native process was not observed'}
      if($UserBytes -gt 0){Initialize-PortableFileIO;[PangeaPortableFileIO]::Verify((Join-Path $Install 'launch-root/repository.bin'),$UserBytes,$DataHash.ToLowerInvariant(),'repository.bin')}
      $Context=Get-PortableTransactionContext $Install;$Receipt=Read-PortableDataReceipt $Context
      if ($Receipt -or ((Get-Item -LiteralPath (Join-Path $Install 'launch-root')).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'An in-place workspace was unnecessarily migrated.'
      }
      $Started = [IO.File]::ReadAllText($Health) | ConvertFrom-Json
      $Live = Get-Process -Id $Started.pid -ErrorAction Stop
      try {
        if ($Live.Path -ine (Join-Path $Active 'PANGEA Desktop.exe') -or $Started.version -ne $ExpectedVersion) {
          throw 'Desktop acknowledged health from the wrong version.'
        }
        $Live.Kill()
        if (-not $Live.WaitForExit(5000)) { throw 'Native health fixture did not exit.' }
      } finally { $Live.Dispose() }
      Assert-ColdLaunch $Install $Active
      Assert-Terminal $Terminal $Install
      $Message="main supervisor $($Mode): isolated patch, stable entry, retained external terminal PID $($Terminal.Id), native health, cold launch, workspace and user edits verified"
      $Checks.Add($Message);Write-Output "PASS: $Message"
      if ($Mode -eq 'healthy' -and $FileCount -eq 0) {
        Test-SecondActivation $Plan $Pointer $Active $Terminal
      }
    } finally {
      if ($Terminal) { Stop-IndependentTerminal $Terminal }
      if ($Process) {
        if (-not $Process.HasExited) { $Process.Kill(); $null=$Process.WaitForExit(5000) }
        $Process.Dispose()
      }
      foreach($Child in @(Get-Process -Name 'PANGEA Desktop' -ErrorAction SilentlyContinue | Where-Object {
        try { $_.Path.StartsWith($Install+'\',[StringComparison]::OrdinalIgnoreCase) } catch { $false }
      })){
        try {
          if (-not $Child.WaitForExit(1000)) {
            $Child.Kill()
            if (-not $Child.WaitForExit(5000)) { throw 'Native fixture did not exit' }
          }
        } finally { $Child.Dispose() }
      }
      if([IO.File]::Exists($Plan.log_path)){Get-Content -LiteralPath $Plan.log_path|Write-Output}
    }
  }
  $Report.status='passed'
} catch {$Report.status='failed';$Report.error=$_.Exception.Message;throw}
finally {
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($ReportPath)))|Out-Null
  [IO.File]::WriteAllText([IO.Path]::GetFullPath($ReportPath),($Report|ConvertTo-Json -Depth 8),(New-Object Text.UTF8Encoding($false)))
  Remove-PortableDirectory $Root
}
$global:LASTEXITCODE=0
