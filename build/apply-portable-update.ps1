# PANGEA_UPDATE_MONITOR_PROTOCOL=1
# PANGEA_SIDE_BY_SIDE=1
[CmdletBinding()]
param([string]$PlanPath, [switch]$ScanLocks, [switch]$HandleServer, [string]$ScanRoot, [string]$ScanOutput, [switch]$PrepareOnly, [switch]$ResumeSwitch, [switch]$WatchUpdate, [switch]$RecoverOnly, [string]$IOWorker)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$UpdateForm = $null
$UpdateLabel = $null
$UpdateProgress = $null

function Initialize-PortableWorkerJob {
  if ('PangeaPortableWorkerJob' -as [type]) { return }
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
public sealed class PangeaPortableWorkerJob : IDisposable {
  [StructLayout(LayoutKind.Sequential)] struct Limits {
    public long ProcessTime, JobTime; public uint Flags;
    public UIntPtr MinWorkingSet, MaxWorkingSet; public uint ActiveLimit;
    public UIntPtr Affinity; public uint Priority, Scheduling;
  }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong A,B,C,D,E,F; }
  [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits {
    public Limits Basic; public Io Counters; public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
  }
  [StructLayout(LayoutKind.Sequential)] struct Accounting {
    public long User, Kernel, PeriodUser, PeriodKernel; public uint Faults, Total, Active, Terminated;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int type, ref ExtendedLimits data, uint length);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int type, out Accounting data, uint length, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int type, IntPtr data, uint length, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint id);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  IntPtr handle;
  bool stopAttempted, stopConfirmed;
  public PangeaPortableWorkerJob() {
    handle=CreateJobObject(IntPtr.Zero,null);
    if(handle==IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    var limits=new ExtendedLimits(); limits.Basic.Flags=0x2000; // KILL_ON_JOB_CLOSE, no breakaway
    if(!SetInformationJobObject(handle,9,ref limits,(uint)Marshal.SizeOf(typeof(ExtendedLimits)))) {
      int error=Marshal.GetLastWin32Error(); Dispose(); throw new Win32Exception(error);
    }
  }
  public void Attach(Process process) {
    if(!AssignProcessToJobObject(handle,process.Handle)) throw new Win32Exception(Marshal.GetLastWin32Error());
  }
  bool CaptureProcesses(List<IntPtr> processes, Stopwatch timer, int milliseconds) {
    int capacity=16;
    while(timer.ElapsedMilliseconds<milliseconds) {
      int length=checked(8+capacity*IntPtr.Size);
      IntPtr buffer=Marshal.AllocHGlobal(length);
      try {
        if(!QueryInformationJobObject(handle,3,buffer,(uint)length,IntPtr.Zero)) {
          if(Marshal.GetLastWin32Error()!=234) return false; // ERROR_MORE_DATA
          capacity=checked(capacity*2);
          continue;
        }
        uint assigned=(uint)Marshal.ReadInt32(buffer,0);
        uint listed=(uint)Marshal.ReadInt32(buffer,4);
        if(assigned>listed) { capacity=checked(capacity*2); continue; }
        if(listed>(uint)capacity) return false;
        for(int index=0;index<(int)listed;index++) {
          if(timer.ElapsedMilliseconds>=milliseconds) return false;
          long id=Marshal.ReadIntPtr(buffer,8+index*IntPtr.Size).ToInt64();
          if(id<=0 || id>UInt32.MaxValue) return false;
          // A retained handle binds the wait to this process, even after its
          // PID disappears. Query rights verify it belongs to our exact job.
          IntPtr process=OpenProcess(0x00101000,false,(uint)id); // SYNCHRONIZE | QUERY_LIMITED_INFORMATION
          if(process==IntPtr.Zero) return false;
          processes.Add(process);
          bool member;
          if(!IsProcessInJob(process,handle,out member) || !member) return false;
        }
        return true;
      } finally { Marshal.FreeHGlobal(buffer); }
    }
    return false;
  }
  public bool StopAndWait(int milliseconds) {
    // The caller retries from finally. An uncertain first snapshot must not
    // become a successful empty snapshot after the missing process vanishes.
    if(stopAttempted) return stopConfirmed;
    stopAttempted=true;
    var timer=Stopwatch.StartNew();
    var processes=new List<IntPtr>();
    bool terminationAttempted=false;
    try {
      Accounting before;
      bool captured=QueryInformationJobObject(handle,1,out before,(uint)Marshal.SizeOf(typeof(Accounting)),IntPtr.Zero)
        && CaptureProcesses(processes,timer,milliseconds)
        && before.Active<=(uint)processes.Count;
      terminationAttempted=true;
      bool terminated=TerminateJobObject(handle,1);
      if(!captured || !terminated) return false;
      foreach(IntPtr process in processes) {
        uint remaining=(uint)Math.Max(0,(long)milliseconds-timer.ElapsedMilliseconds);
        if(WaitForSingleObject(process,remaining)!=0) return false;
      }
      do {
        Accounting state;
        if(!QueryInformationJobObject(handle,1,out state,(uint)Marshal.SizeOf(typeof(Accounting)),IntPtr.Zero)) return false;
        // A descendant created during capture/termination might have escaped
        // the handle snapshot. Do not certify it using an empty job counter.
        if(state.Total!=before.Total) return false;
        if(state.Active==0) { stopConfirmed=true; return true; }
        int remaining=(int)Math.Max(0,(long)milliseconds-timer.ElapsedMilliseconds);
        if(remaining==0) break;
        Thread.Sleep(Math.Min(50,remaining));
      } while(timer.ElapsedMilliseconds<milliseconds);
      return false;
    } catch { return false; }
    finally {
      // Even an incomplete snapshot must stop the owned tree. Failure to
      // confirm it remains fail-closed and blocks directory changes/rollback.
      if(!terminationAttempted) TerminateJobObject(handle,1);
      foreach(IntPtr process in processes) CloseHandle(process);
    }
  }
  public void Dispose() { if(handle!=IntPtr.Zero) { CloseHandle(handle); handle=IntPtr.Zero; } }
}
'@
}

function Invoke-PortableIOWorker {
  param([string]$Operation, [hashtable]$Arguments, [int]$TimeoutSeconds = 1800)
  # Workers cannot touch application files before the parent attaches their
  # entire process tree to a kill-on-close job. Parent death also ends robocopy.
  Initialize-PortableWorkerJob
  $Control = New-UpdateControlFile 'io'
  $Context = @{}
  foreach ($Name in @('PlanPath','Plan','LogPath','ExpectedVersion','ExpectedBaseVersion')) {
    $Variable = Get-Variable -Name $Name -ErrorAction SilentlyContinue
    if ($Variable) { $Context[$Name]=$Variable.Value }
  }
  $Config = @{ operation=$Operation; arguments=$Arguments; context=$Context }
  [IO.File]::WriteAllText($Control, ($Config | ConvertTo-Json -Depth 20), (New-Object Text.UTF8Encoding($false)))
  $Quote = { param($Value) "'" + $Value.Replace("'", "''") + "'" }
  $Command = '& ' + (& $Quote $script:UpdaterScriptPath) + ' -IOWorker ' + (& $Quote $Control)
  $Encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Command))
  $Job = New-Object PangeaPortableWorkerJob
  $Worker = $null; $Attached=$false; $Stopped=$false; [long]$ProgressSequence=0
  try {
    $Worker = Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',$Encoded) -WorkingDirectory ([IO.Path]::GetDirectoryName($Control)) -WindowStyle Hidden -RedirectStandardOutput "$Control.stdout" -RedirectStandardError "$Control.stderr" -PassThru
    $null=$Worker.Handle
    $Job.Attach($Worker); $Attached=$true
    Write-UpdateLog "IO worker started: operation=$Operation; pid=$($Worker.Id); limit=${TimeoutSeconds}s; control=$Control"
    [IO.File]::WriteAllText("$Control.go", 'attached')
    $Deadline=[DateTime]::UtcNow.AddSeconds([Math]::Max(1,$TimeoutSeconds))
    $LastReport=[DateTime]::UtcNow
    while (-not $Worker.WaitForExit(250)) {
      $ProgressSequence=Publish-PortableIOProgress -Control $Control -LastSequence $ProgressSequence
      if ([DateTime]::UtcNow -ge $Deadline) { throw "File operation timed out: $Operation (${TimeoutSeconds}s). Details: $Control.stderr" }
      if (([DateTime]::UtcNow-$LastReport).TotalSeconds -ge 15) {
        Write-UpdateLog "IO worker still running: operation=$Operation; pid=$($Worker.Id); remaining=$([int]($Deadline-[DateTime]::UtcNow).TotalSeconds)s"
        $LastReport=[DateTime]::UtcNow
      }
    }
    $ProgressSequence=Publish-PortableIOProgress -Control $Control -LastSequence $ProgressSequence
    # Even on success, confirm no helper descendant is left writing a path.
    $Stopped=$Job.StopAndWait(5000)
    if (-not $Stopped) { throw "IO worker descendants did not exit: $Operation" }
    if (-not [IO.File]::Exists("$Control.result")) { throw "IO worker failed: $Operation (exit $($Worker.ExitCode)). Details: $Control.stderr" }
    $Result=[IO.File]::ReadAllText("$Control.result",[Text.Encoding]::UTF8) | ConvertFrom-Json
    if (-not $Result.ok) { throw [string]$Result.error }
    if ($Worker.ExitCode -ne 0) { throw "IO worker failed: $Operation (exit $($Worker.ExitCode)). Details: $Control.stderr" }
    return $Result.value
  } finally {
    if ($Worker -and -not $Stopped) {
      if ($Attached) { $Stopped=$Job.StopAndWait(5000) } else {
        # The gate was never opened: this unassigned child cannot write files.
        try { if (-not $Worker.HasExited) { $Worker.Kill() }; $Stopped=$Worker.WaitForExit(5000) } catch { $Stopped=$false }
      }
      if (-not $Stopped) {
        $script:UnsafeIOWorker=$true
        Write-UpdateLog "UNSAFE IO worker exit unconfirmed: operation=$Operation; pid=$($Worker.Id). Directory changes and rollback must stop."
      }
    }
    if ($Worker) { $Worker.Dispose() }
    $Job.Dispose()
  }
}

function Publish-PortableIOProgress {
  param([string]$Control, [long]$LastSequence=0)
  # Only the supervising updater owns the monitor's progress identity. A short
  # lived IO worker reports stages through a separate private mailbox.
  try {
    if (-not [IO.File]::Exists("$Control.progress")) { return $LastSequence }
    $Progress=[IO.File]::ReadAllText("$Control.progress",[Text.Encoding]::UTF8) | ConvertFrom-Json
    if ($Progress.schema_version -ne 1 -or [long]$Progress.sequence -le $LastSequence) { return $LastSequence }
    $Parameters=@{State='running';Stage=[string]$Progress.stage;Message=[string]$Progress.message;Percent=[int]$Progress.percent}
    if ($Progress.PSObject.Properties['files_completed']) { $Parameters.FilesCompleted=[int]$Progress.files_completed }
    if ($Progress.PSObject.Properties['files_total']) { $Parameters.FilesTotal=[int]$Progress.files_total }
    Write-UpdateProgress @Parameters
    return [long]$Progress.sequence
  } catch { return $LastSequence }
}

function Invoke-PortableIOWorkerEntry {
  param([string]$Control)
  $Config=[IO.File]::ReadAllText($Control,[Text.Encoding]::UTF8) | ConvertFrom-Json
  $Deadline=[DateTime]::UtcNow.AddSeconds(30)
  while (-not [IO.File]::Exists("$Control.go")) {
    if ([DateTime]::UtcNow -ge $Deadline) { throw 'IO worker was not attached to its supervisor; refusing file operations.' }
    Start-Sleep -Milliseconds 50
  }
  foreach ($Property in $Config.context.PSObject.Properties) { Set-Variable -Name $Property.Name -Value $Property.Value -Scope Script }
  $script:PortableIOWorker=$true
  $script:PortableIOControl=$Control
  $script:PortableIOProgressSequence=0
  $Arguments=@{}
  foreach ($Property in $Config.arguments.PSObject.Properties) { $Arguments[$Property.Name]=$Property.Value }
  try {
    $Value = switch ([string]$Config.operation) {
      'ValidatePackage' {
        if ([long]$Arguments.Size -le 0 -or (Get-Item -LiteralPath $Arguments.Path).Length -ne [long]$Arguments.Size) { throw 'The downloaded update package size no longer matches the signed release.' }
        if ([string]$Arguments.Sha256 -notmatch '^[0-9a-f]{64}$' -or (Get-FileHash -LiteralPath $Arguments.Path -Algorithm SHA256).Hash.ToLowerInvariant() -ne [string]$Arguments.Sha256) { throw 'The downloaded update package no longer matches the signed release.' }
      }
      'Preflight' { Assert-PortableUpdatePreflight @Arguments }
      'Patch' { Apply-VerifiedPatch @Arguments }
      'Extract' { Expand-VerifiedArchive @Arguments }
      'CopyUserData' { Copy-PortableUserData @Arguments }
      'VerifyUserData' { Assert-PortableUserDataUnchanged @Arguments }
      'RemoveDirectory' { Remove-PortableDirectory @Arguments }
      'SnapshotWorkspace' { New-PortableWorkspaceSnapshot @Arguments }
      'RestoreWorkspace' { Restore-PortableWorkspaceSnapshot @Arguments }
      'VerifySlot' { Assert-SwitchFiles @Arguments }
      'SnapshotProfile' { New-UpdateProfileSnapshot @Arguments }
      'RestoreProfile' { Restore-UpdateProfileSnapshot @Arguments }
      default { throw "Unsupported IO worker operation: $($Config.operation)" }
    }
    $Result=@{ok=$true;value=$Value}
  } catch { $Result=@{ok=$false;error=$_.Exception.Message}; Write-UpdateLog "IO worker failed: $($Config.operation): $($_.Exception.Message)" }
  [IO.File]::WriteAllText("$Control.result",($Result | ConvertTo-Json -Depth 20),(New-Object Text.UTF8Encoding($false)))
}

function Test-PortableIOWorker {
  return (Get-Variable -Name PortableIOWorker -Scope Script -ErrorAction SilentlyContinue) -and $script:PortableIOWorker
}

function Get-PortableSpaceRequirement {
  param([long]$CandidateBytes, [long]$UserBytes, [long]$EntryCount, [long]$AllocationUnit = 65536)
  if ($CandidateBytes -lt 0 -or $UserBytes -lt 0 -or $EntryCount -lt 0 -or $AllocationUnit -le 0) { throw 'Invalid update space estimate.' }
  # Free space already excludes the installed version and imported archive.
  # Include the full candidate, storage overhead, snapshots and a reserve.
  # Only the legacy migration path budgets a copy of user data.
  $Peak=[decimal]$CandidateBytes+[decimal]$UserBytes+([decimal]$EntryCount*$AllocationUnit)
  $Reserve=[Math]::Max([decimal](256MB),[Math]::Ceiling($Peak/[decimal]10))
  if ($Peak+$Reserve -gt [long]::MaxValue) { throw 'Update space estimate exceeds supported size.' }
  return [long]($Peak+$Reserve)
}

function Get-PortableProtectedInventory {
  param([string]$InstallRoot,[switch]$MoveUserData)
  Initialize-PortableFileIO
  $ManifestPath=Join-Path $InstallRoot 'resources\update\pangea-package-manifest.json'
  if (-not [PangeaPortableFileIO]::IsFile($ManifestPath)) { throw 'Cannot protect custom installation files: installed package manifest is missing. Keep the original directory and restore its package manifest before retrying.' }
  $Manifest=[IO.File]::ReadAllText($ManifestPath,[Text.Encoding]::UTF8) | ConvertFrom-Json
  if (-not $Manifest.PSObject.Properties['files'] -or -not @($Manifest.files).Count) { throw 'Installed package manifest has no file inventory; custom files cannot be safely classified.' }
  $KnownFiles=@{}; $KnownDirectories=@{}
  $Paths=@($Manifest.files | ForEach-Object { [string]$_.path }) + @('resources/update/pangea-package-manifest.json','resources/update/pangea-package-manifest.json.sig')
  foreach ($Path in $Paths) {
    $Normalized=$Path.Replace('\','/').ToLowerInvariant()
    $null=[PangeaPortableFileIO]::Child($InstallRoot,$Normalized)
    $KnownFiles[$Normalized]=$true
    while ($Normalized.Contains('/')) { $Normalized=$Normalized.Substring(0,$Normalized.LastIndexOf('/')); $KnownDirectories[$Normalized]=$true }
  }
  $Entries=@([PangeaPortableTree]::Inventory($InstallRoot,$false,[bool]$MoveUserData))
  $Unknown=[Collections.Generic.List[string]]::new(); [long]$UnknownCount=0; [long]$UserBytes=0; [long]$UserCount=0
  foreach ($Entry in $Entries) {
    $Relative=$Entry.Path.Replace('\','/').ToLowerInvariant()
    $Top=$Relative.Split('/')[0]
    if ($Top -in @('local-skills','launch-root')) {
      if ($Relative -eq $Top -and $Entry.Kind -ne 'directory') {
        if (-not $MoveUserData -or $Entry.Kind -ne 'link-directory') { throw "User-data root must be a real directory, not a file or link: $($Entry.Path). Original data is retained." }
        $DataContext=Get-PortableTransactionContext $InstallRoot
        $Receipt=Read-PortableDataReceipt $DataContext
        if (-not $Receipt) { throw 'Unowned user-data junction; refusing upgrade.' }
        $Identity=@($Receipt.entries | Where-Object { $_.name -eq $Top })[0].identity
        $Data=Get-PortableDataContext $DataContext
        Assert-PortableDataLink (Join-Path $InstallRoot $Top) (Join-Path $Data.Root $Top) $Identity
      }
      $UserBytes += [long]$Entry.Length; $UserCount++; continue
    }
    if ($Entry.Kind -eq 'file' -and $KnownFiles.ContainsKey($Relative)) { continue }
    if ($Entry.Kind -eq 'directory' -and $KnownDirectories.ContainsKey($Relative)) { continue }
    # These are the only generated program files excluded by the package
    # builder. Keep this cache exemption; never migrate old program files.
    if (($Entry.Kind -eq 'directory' -and $Relative -match '(^|/)__pycache__$') -or
        ($Entry.Kind -eq 'file' -and $Relative -match '(^|/)__pycache__/[^/]+\.pyc$')) { continue }
    $UnknownCount++
    if ($Unknown.Count -lt 20) { $Unknown.Add([string]$Entry.Path) }
  }
  if ($UnknownCount) {
    # Rebuild only the target package and copy the two protected user roots.
    # Extras stay in the rollback tree until health succeeds, then are deleted
    # with that tree. Never delete from the live installation during preflight.
    Write-UpdateLog ('安装目录清单外条目不迁入新版，将在新版健康检查通过后随旧版本备份删除；数量：' + $UnknownCount + '；示例（最多20项）：' + ($Unknown -join '；'))
  }
  if ($MoveUserData) {
    $DataContext = Get-PortableTransactionContext $InstallRoot
    $ExistingReceipt = Read-PortableDataReceipt $DataContext
    if ($ExistingReceipt) {
      $Data = Get-PortableDataContext $DataContext
      foreach ($ReceiptEntry in $ExistingReceipt.entries) {
        $SourcePath = Join-Path $InstallRoot $ReceiptEntry.name
        $TargetPath = Join-Path $Data.Root $ReceiptEntry.name
        $SourceAttrs = [PangeaPortableFileIO]::Attributes($SourcePath)
        $TargetAttrs = [PangeaPortableFileIO]::Attributes($TargetPath)
        $SourceExists = $SourceAttrs -ne [uint32]::MaxValue
        $TargetExists = $TargetAttrs -ne [uint32]::MaxValue
        if ((-not $SourceExists) -and (-not $TargetExists)) {
          throw "检测到残留的用户数据迁移回执，但原数据目录与外部数据目录均不存在：$($ReceiptEntry.name)（回执：$($Data.Receipt)；外部目录：$TargetPath；安装内目录：$SourcePath）。升级在创建新事务前已中止，请先确认用户数据位置或清理残留的隐藏事务文件后再试。"
        }
        if ($TargetExists -and ([PangeaPortableFileIO]::DirectoryIdentity($TargetPath, $false) -ne $ReceiptEntry.identity)) {
          throw "外部持久用户数据目录身份与回执不匹配：$TargetPath（回执：$($Data.Receipt)）。升级在创建新事务前已中止，所有数据均已保留。"
        }
        if ((-not $TargetExists) -and $SourceExists) {
          if (($SourceAttrs -band 0x400) -eq 0 -and ([PangeaPortableFileIO]::DirectoryIdentity($SourcePath, $false) -ne $ReceiptEntry.identity)) {
            throw "安装目录内的 $($ReceiptEntry.name) 与已有迁移回执身份不匹配（回执：$($Data.Receipt)）。若您曾重装程序目录，请先备份数据并移除旧隐藏回执文件后再升级。"
          }
        }
        if ($TargetExists -and $SourceExists -and (($SourceAttrs -band 0x400) -eq 0)) {
          throw "检测到安装目录内存在真实目录 $SourcePath，同时外部持久数据目录 $TargetPath 也已存在（回执：$($Data.Receipt)）。为防止覆盖任一侧数据，升级在创建新事务前已中止，请先合并或备份其中一侧数据后再试。"
        }
      }
    }
  }
  return [pscustomobject]@{UserBytes=$UserBytes;UserCount=$UserCount}
}

function Assert-PortableUpdatePreflight {
  param([string]$InstallRoot, [string]$PackagePath, [string]$PackageType, [switch]$MoveUserData, [switch]$SideBySide)
  if (-not (Test-PortableIOWorker)) {
    return Invoke-PortableIOWorker -Operation Preflight -Arguments @{InstallRoot=$InstallRoot;PackagePath=$PackagePath;PackageType=$PackageType;MoveUserData=[bool]$MoveUserData;SideBySide=[bool]$SideBySide} -TimeoutSeconds 600
  }
  Initialize-PortableFileIO
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [long]$UserBytes=0; [long]$UserCount=2
  if (-not $SideBySide) {
    $Inventory=Get-PortableProtectedInventory $InstallRoot -MoveUserData:$MoveUserData
    if (-not $MoveUserData) { $UserBytes=$Inventory.UserBytes; $UserCount=$Inventory.UserCount }
  }
  [long]$CandidateBytes=0; [long]$CandidateCount=0
  $Zip=[IO.Compression.ZipFile]::OpenRead($PackagePath)
  try {
    if ($PackageType -eq 'patch') {
      $Target=Read-ZipEntryText $Zip 'target/resources/update/pangea-package-manifest.json' | ConvertFrom-Json
      foreach ($File in $Target.files) {
        if ([long]$File.size -lt 0) { throw 'Invalid target file size.' }
        $CandidateBytes += [long]$File.size; $CandidateCount++
      }
      foreach ($Name in @('target/resources/update/pangea-package-manifest.json','target/resources/update/pangea-package-manifest.json.sig')) {
        $Entry=Get-ZipEntry $Zip $Name
        if (-not $Entry) { throw "Package metadata is missing: $Name" }
        $CandidateBytes += [long]$Entry.Length; $CandidateCount++
      }
    } elseif ($PackageType -eq 'full') {
      foreach ($Entry in $Zip.Entries) { $CandidateBytes += [long]$Entry.Length; $CandidateCount++ }
    } else { throw "Unsupported package type: $PackageType" }
  } finally { $Zip.Dispose() }
  $Parent=[IO.Path]::GetDirectoryName($InstallRoot)
  $Unit=[PangeaPortableTree]::AllocationUnit($Parent)
  # Count another allocation unit for possible parent directories per file.
  # Profile rollback retains both the original settings snapshot and the
  # attempted-version settings, each bounded to 256 MiB by its own helper.
  $SnapshotBudget=if ($SideBySide) { 768MB } else { 512MB }
  $Required=Get-PortableSpaceRequirement ($CandidateBytes+$SnapshotBudget) $UserBytes (($CandidateCount*2)+$UserCount) $Unit
  $Available=[PangeaPortableTree]::AvailableBytes($Parent)
  Write-UpdateLog "disk preflight: install=$InstallRoot; available=$Available; required=$Required; candidate=$CandidateBytes; user-data=$UserBytes; snapshot-budget=$SnapshotBudget; allocation=$Unit"
  if ($Available -lt $Required) {
    throw ("安装盘空间不足：需要额外 {0:N2} GiB（新版本、数据保留操作及余量），可用 {1:N2} GiB。原版本未替换。" -f ($Required/1GB),($Available/1GB))
  }
  return [pscustomobject]@{required_bytes=$Required;available_bytes=$Available;candidate_bytes=$CandidateBytes;user_bytes=$UserBytes}
}

function Stop-PortableOwnedWriters {
  param([string]$InstallRoot, [int]$TimeoutSeconds=60)
  if (-not $script:AutomaticUpdateCleanup -or -not @($script:OwnedUpdateProcesses).Count) { return }
  Initialize-HandleInspector
  $Deadline=[DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
  # A descendant cannot pass ownership through an external application.
  # Follow only the captured, still-live chain of bundled runtime processes.
  $Rows=@(Get-CimInstance Win32_Process -OperationTimeoutSec (Get-UpdateServiceBudget $Deadline) -ErrorAction Stop)
  $Known=@{}
  foreach ($Owned in $script:OwnedUpdateProcesses) {
    if (-not (Test-PortableRuntimeExecutable $Owned.Executable)) { continue }
    $Fresh=[PangeaUpdateHandles]::Inspect([int]$Owned.Id)
    if ($Fresh -and $Fresh.Created -eq $Owned.Created -and $Fresh.Executable -ieq $Owned.Executable) { $Known[[int]$Fresh.Id]=$Fresh }
  }
  do {
    $Added=$false
    foreach ($Row in $Rows) {
      $ChildId=[int]$Row.ProcessId; $OwnerId=[int]$Row.ParentProcessId
      if ($Known.ContainsKey($ChildId) -or -not $Known.ContainsKey($OwnerId)) { continue }
      $Child=[PangeaUpdateHandles]::Inspect($ChildId)
      if (-not $Child -or $Child.Created -lt $Known[$OwnerId].Created -or -not (Test-PortableProcessRow $Row $Child.Created) -or
          -not (Test-PortableRuntimeExecutable $Child.Executable)) { continue }
      $Known[$ChildId]=$Child; $Added=$true
      $script:OwnedUpdateProcesses += [pscustomobject]@{Id=$Child.Id;Created=$Child.Created;Executable=$Child.Executable}
    }
  } while ($Added)
  $Stopped=@{}
  foreach ($Owned in $script:OwnedUpdateProcesses) {
    if ($Stopped.ContainsKey([int]$Owned.Id)) { continue }
    if (-not (Test-PortableRuntimeExecutable $Owned.Executable)) { continue }
    $Fresh=[PangeaUpdateHandles]::Inspect([int]$Owned.Id)
    if (-not $Fresh) {
      if (Get-Process -Id ([int]$Owned.Id) -ErrorAction SilentlyContinue) { throw "Cannot verify whether Desktop descendant PID $($Owned.Id) is still writing data; original data is retained." }
      continue
    }
    if ($Fresh.Created -ne $Owned.Created -or $Fresh.Executable -ine $Owned.Executable) { continue }
    $Services=@(Get-CimInstance Win32_Service -Filter "State='Running'" -OperationTimeoutSec (Get-UpdateServiceBudget $Deadline) -ErrorAction Stop | ForEach-Object { [int]$_.ProcessId })
    $Policy=Get-UpdateHolderPolicy $Fresh $script:OwnedUpdateProcesses $Services $script:ProtectedUpdateProcesses
    if ($Policy -ne 'owned') {
      Write-UpdateLog "preserved non-runtime Desktop descendant: $($Fresh.Name); pid=$($Fresh.Id); policy=$Policy"
      continue
    }
    if (($Deadline-[DateTime]::UtcNow).TotalSeconds -lt 5 -or -not (Stop-UpdateHolder $Fresh)) { throw "Could not stop verified Desktop writer before switching versions: $($Fresh.Name) (PID $($Fresh.Id)). Original data is retained." }
    $Stopped[[int]$Fresh.Id]=$true
    Write-UpdateLog "stopped verified Desktop descendant before switching versions: $($Fresh.Name); pid=$($Fresh.Id); executable=$($Fresh.Executable)"
  }
}

function Assert-PortableUserDataQuiescent {
  param([string]$PreviousRoot, [int]$TimeoutSeconds=60, [switch]$InspectOnly)
  $Deadline=[DateTime]::UtcNow.AddSeconds([Math]::Max(1,$TimeoutSeconds))
  foreach ($Name in @('local-skills','launch-root')) {
    $Root=Join-Path $PreviousRoot $Name
    if (-not (Test-Path -LiteralPath $Root -PathType Container)) { continue }
    # A FILE_SHARE_DELETE writer can survive a directory rename. Hash equality
    # alone is not sufficient: inspect user-data handles before copying and
    # again on both sides of the old-directory rename. Diagnose without
    # touching the holder, then require a fresh, empty inspection.
    $Holders=@(Get-UpdateLockHolders -Root $Root -TimeoutMilliseconds (Get-UpdateScanBudget $Deadline))
    if (-not $Holders.Count) { continue }
    if ($InspectOnly) {
      $Resolution=[pscustomobject]@{Detail='数据验证期间出现了新的占用，请关闭写入程序后重试。'}
      $Remaining=$Holders
    } else {
      Write-UpdateLog "user-data quiescence: $Name has $($Holders.Count) holders; resolving before copy/version switch"
      $Resolution=Resolve-UpdateDirectoryLocks -Root $Root -Deadline $Deadline
      $Remaining=@(Get-UpdateLockHolders -Root $Root -TimeoutMilliseconds (Get-UpdateScanBudget $Deadline))
    }
    if ($Remaining.Count) {
      $Names=@($Remaining | ForEach-Object { "$($_.Name) (PID $($_.Id))" }) -join '、'
      throw "用户数据目录仍被进程占用，复制或切换已停止：$Name；$Names。原数据及备份已保留。$($Resolution.Detail)"
    }
    Write-UpdateLog "user-data quiescence confirmed after inspection: $Name"
  }
}

function Assert-PortableUserDataUnchanged {
  param([string]$PreviousRoot, [string]$CandidateRoot, $Snapshots=$null)
  if (-not (Test-PortableIOWorker)) {
    if (-not (Get-Variable -Name PortableUserDataSnapshot -Scope Script -ErrorAction SilentlyContinue)) { throw 'User-data verification snapshot is missing; refusing version switch.' }
    Assert-PortableUserDataQuiescent -PreviousRoot $PreviousRoot
    Invoke-PortableIOWorker -Operation VerifyUserData -Arguments @{PreviousRoot=$PreviousRoot;CandidateRoot=$CandidateRoot;Snapshots=$script:PortableUserDataSnapshot} | Out-Null
    Assert-PortableUserDataQuiescent -PreviousRoot $PreviousRoot -InspectOnly
    return
  }
  Initialize-PortableFileIO
  # Repeat inventory validation after copying and after the old-root rename.
  # Only the two protected roots are migrated; other extras retire with backup.
  if ([PangeaPortableFileIO]::IsFile((Join-Path $PreviousRoot 'resources\update\pangea-package-manifest.json'))) {
    Get-PortableProtectedInventory $PreviousRoot | Out-Null
  }
  foreach ($Name in @('local-skills','launch-root')) {
    $Source=Join-Path $PreviousRoot $Name
    $Target=Join-Path $CandidateRoot $Name
    $Expected=[string]$Snapshots.$Name
    $Actual=if (Test-Path -LiteralPath $Source -PathType Container) { [PangeaPortableTree]::Fingerprint($Source) } else { 'missing' }
    if ($Actual -ne $Expected) { throw "User directory changed after copy: $Name. Version switch stopped; original data is retained." }
    if ($Expected -ne 'missing' -and [PangeaPortableTree]::Fingerprint($Target) -ne $Expected) { throw "Candidate user directory changed after verification: $Name. Original data is retained." }
  }
}

function Get-PortableDataContext {
  param($Context)
  $Key=[IO.Path]::GetFileNameWithoutExtension($Context.Journal).Substring('.pangea-update-'.Length)
  return [pscustomobject]@{Root=(Join-Path $Context.Parent ("pangea-data-"+$Key)); Receipt=($Context.Journal+'.data.json')}
}

function Read-PortableDataReceipt {
  param($Context)
  $Data=Get-PortableDataContext $Context
  Assert-PortableTransactionPath $Data.Receipt
  Assert-PortableTransactionPath $Data.Root
  if (-not [IO.File]::Exists($Data.Receipt)) { return $null }
  $Receipt=[IO.File]::ReadAllText($Data.Receipt) | ConvertFrom-Json
  if ($Receipt.schema_version -ne 1 -or $Receipt.install_root -ine $Context.InstallRoot -or
      $Receipt.owner -ne (Get-PortableTransactionOwner) -or @($Receipt.entries).Count -ne 2) { throw 'Invalid persistent user-data receipt; all directories retained.' }
  $Names=@{}
  foreach ($Entry in $Receipt.entries) {
    if ($Entry.name -notin @('launch-root','local-skills') -or $Names.ContainsKey([string]$Entry.name) -or
        [string]$Entry.identity -notmatch '^[0-9a-f]{8}-[0-9a-f]{16}$') { throw 'Invalid persistent user-data entry; all directories retained.' }
    $Names[[string]$Entry.name]=$true
  }
  return $Receipt
}

function Assert-PortableDataLink {
  param([string]$Link,[string]$Target,[string]$Identity)
  $Attributes=[PangeaPortableFileIO]::Attributes($Link)
  if ($Attributes -eq [uint32]::MaxValue -or ($Attributes -band 0x410) -ne 0x410) { throw "Expected a managed user-data junction: $Link" }
  Initialize-PortableTransactionPaths
  if ([PangeaTransactionPaths]::Parent($Link).TrimEnd('\') -ine [IO.Path]::GetFullPath($Target).TrimEnd('\') -or
      [PangeaPortableFileIO]::DirectoryIdentity($Link,$true) -ne $Identity) { throw "User-data junction target or identity changed: $Link. All data retained." }
}

function Connect-PortableDataRoot {
  param([string]$ApplicationRoot,[string]$Target,$Entry)
  Assert-PortableTransactionPath $ApplicationRoot
  Assert-PortableTransactionPath $Target
  if ([PangeaPortableFileIO]::DirectoryIdentity($Target,$false) -ne $Entry.identity) { throw "Persistent user-data identity changed: $Target" }
  $Link=Join-Path $ApplicationRoot $Entry.name
  if ([PangeaPortableFileIO]::Attributes($Link) -ne [uint32]::MaxValue) {
    Assert-PortableDataLink $Link $Target $Entry.identity
    return
  }
  # Build a junction under an unguessable temporary name, then rename atomically.
  # A crash cannot leave an empty real directory at the user's original path.
  $Temporary=Join-Path $ApplicationRoot ('.pangea-link-'+[guid]::NewGuid().ToString('N'))
  [PangeaPortableFileIO]::NewJunction($Temporary,$Target)
  Assert-PortableDataLink $Temporary $Target $Entry.identity
  [PangeaPortableFileIO]::MoveDirectory($Temporary,$Link)
  Assert-PortableDataLink $Link $Target $Entry.identity
}

function Initialize-PortableDataMigration {
  param($Context)
  Initialize-PortableFileIO
  $Data=Get-PortableDataContext $Context
  $Receipt=Read-PortableDataReceipt $Context
  if ($Receipt) { return $Receipt }
  if ([PangeaPortableFileIO]::Attributes($Data.Root) -ne [uint32]::MaxValue) { throw 'Unowned persistent data directory already exists; refusing adoption or overwrite.' }
  $Entries=@()
  foreach ($Name in @('launch-root','local-skills')) {
    $Source=Join-Path $Context.InstallRoot $Name
    Assert-PortableTransactionPath $Source
    [PangeaPortableFileIO]::EnsureDirectory($Source)
    $Entries += [pscustomobject]@{name=$Name;identity=[PangeaPortableFileIO]::DirectoryIdentity($Source,$false)}
  }
  $Receipt=[pscustomobject]@{schema_version=1;install_root=$Context.InstallRoot;owner=(Get-PortableTransactionOwner);entries=$Entries}
  # Durable identity and intent precede every directory move. No user bytes are copied.
  Write-PortableTransactionJson $Data.Receipt $Receipt
  return $Receipt
}

function Resume-PortableDataMigration {
  param($Context,[string]$OriginalRoot)
  $Receipt=Read-PortableDataReceipt $Context
  if (-not $Receipt) { return }
  Initialize-PortableFileIO
  $Data=Get-PortableDataContext $Context
  foreach ($Entry in $Receipt.entries) {
    $Source=Join-Path $OriginalRoot $Entry.name
    $Target=Join-Path $Data.Root $Entry.name
    Assert-PortableTransactionPath $Target
    if ([PangeaPortableFileIO]::Attributes($Target) -eq [uint32]::MaxValue) {
      $SourceAttrs=[PangeaPortableFileIO]::Attributes($Source)
      if ($SourceAttrs -eq [uint32]::MaxValue) {
        throw "无法恢复用户数据目录 $($Entry.name)：安装目录（$Source）与外部数据目录（$Target）均不存在，但迁移回执仍存在（$($Data.Receipt)）。所有现有目录与事务已保留。"
      }
      Assert-PortableTransactionPath $Source
      if ([PangeaPortableFileIO]::DirectoryIdentity($Source,$false) -ne $Entry.identity) { throw "Migration source identity changed: $Source. All data retained." }
      [PangeaPortableFileIO]::EnsureDirectory($Data.Root)
      # Same-volume MoveFile has no copy fallback. A directory held without
      # FILE_SHARE_DELETE fails without modifying either copy or killing writers.
      [PangeaPortableFileIO]::MoveDirectory($Source,$Target)
    }
    Connect-PortableDataRoot $OriginalRoot $Target $Entry
  }
}

function Mount-PortableData {
  param($Context,[string]$ApplicationRoot)
  Initialize-PortableFileIO
  $Receipt=Read-PortableDataReceipt $Context
  if (-not $Receipt) { throw 'Persistent user-data receipt missing.' }
  $Data=Get-PortableDataContext $Context
  foreach ($Entry in $Receipt.entries) { Connect-PortableDataRoot $ApplicationRoot (Join-Path $Data.Root $Entry.name) $Entry }
}

function Copy-PortableUserData([string]$PreviousRoot, [string]$CandidateRoot) {
  if (-not (Test-PortableIOWorker)) {
    Assert-PortableUserDataQuiescent -PreviousRoot $PreviousRoot
    $script:PortableUserDataSnapshot = Invoke-PortableIOWorker -Operation CopyUserData -Arguments @{PreviousRoot=$PreviousRoot;CandidateRoot=$CandidateRoot}
    Assert-PortableUserDataQuiescent -PreviousRoot $PreviousRoot -InspectOnly
    return
  }
  Initialize-PortableFileIO
  if ([PangeaPortableFileIO]::IsFile((Join-Path $PreviousRoot 'resources\update\pangea-package-manifest.json'))) {
    Get-PortableProtectedInventory $PreviousRoot | Out-Null
  }
  $Snapshots=@{}
  # Keep the original intact until the new application reports healthy.
  foreach ($Name in @('local-skills', 'launch-root')) {
    $Source = Join-Path $PreviousRoot $Name
    if (Test-Path -LiteralPath $Source -PathType Container) {
      $Target = Join-Path $CandidateRoot $Name
      if (Test-Path -LiteralPath $Target) { Remove-PortableDirectory $Target }
      $CopyLog = "$LogPath.copy-$Name.log"
      Set-UpdateStage "正在保留用户数据：$Name（含工作区、任务和本地技能）…" 70 'user-data'
      Write-UpdateLog "copying user directory: $Name; details: $CopyLog"
      # PowerShell 5.1 Copy-Item can fail when the longer candidate path exceeds
      # MAX_PATH. Robocopy supports long paths and preserves links without
      # recursively expanding their targets (including repository link cycles).
      & "$env:SystemRoot\System32\robocopy.exe" $Source $Target /E /COPY:DAT /DCOPY:DAT /SL /SJ /R:1 /W:1 /NP /NFL /NDL "/UNILOG:$CopyLog" | Out-Null
      $CopyExit = $LASTEXITCODE
      if ($CopyExit -lt 0 -or $CopyExit -ge 8) {
        throw "User directory copy failed: $Name (robocopy exit $CopyExit). Original data is unchanged. Details: $CopyLog"
      }
      $Before=[PangeaPortableTree]::Fingerprint($Source)
      $Copied=[PangeaPortableTree]::Fingerprint($Target)
      $After=[PangeaPortableTree]::Fingerprint($Source)
      if ($Before -ne $After -or $After -ne $Copied) { throw "User directory changed during copy or verification failed: $Name. Stop applications writing this data and retry; original data is retained." }
      $Snapshots[$Name]=$After
      Write-UpdateLog "preserved user directory: $Name"
    } else { $Snapshots[$Name]='missing' }
  }
  return $Snapshots
}

function Remove-PortableDirectory {
  param([string]$Directory)
  if (-not (Test-PortableIOWorker)) { Invoke-PortableIOWorker -Operation RemoveDirectory -Arguments @{Directory=$Directory} -TimeoutSeconds 300 | Out-Null; return }
  # Windows rd supports extended paths and unlinks junctions instead of walking
  # their targets. Pass the path through the environment, not cmd interpolation.
  $FullPath = [IO.Path]::GetFullPath($Directory).TrimEnd('\')
  if ($FullPath -eq [IO.Path]::GetPathRoot($FullPath).TrimEnd('\')) { throw 'Refusing to remove a volume root.' }
  $ExtendedPath = if ($FullPath.StartsWith('\\')) { '\\?\UNC\' + $FullPath.Substring(2) } else { '\\?\' + $FullPath }
  $StartInfo = New-Object System.Diagnostics.ProcessStartInfo
  $StartInfo.FileName = "$env:SystemRoot\System32\cmd.exe"
  $StartInfo.Arguments = '/d /v:off /c rd /s /q "%PANGEA_UPDATE_CLEANUP_PATH%"'
  $StartInfo.EnvironmentVariables['PANGEA_UPDATE_CLEANUP_PATH'] = $ExtendedPath
  $StartInfo.UseShellExecute = $false
  $StartInfo.CreateNoWindow = $true
  $Cleanup = [Diagnostics.Process]::Start($StartInfo)
  try {
    $Cleanup.WaitForExit()
    if ($Cleanup.ExitCode -ne 0) { throw "Could not remove temporary update directory: $Directory" }
  } finally { $Cleanup.Dispose() }
}

function Get-UpdateProfileFiles {
  # Only configuration touched by Desktop/Harness startup belongs to this
  # transaction. Sessions, credentials, reports, plugins and repositories do not.
  return @('package.json', 'cordis.patch.yml', 'cordis.yml', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', '.npmrc', '.install-complete') | ForEach-Object { 'harness/profiles/web/' + $_ }
}

function Assert-UpdateProfilePath {
  param([string]$Path)
  $Full = [IO.Path]::GetFullPath($Path)
  $Cursor = $Full
  while ($Cursor) {
    $Attributes = $null
    try { $Attributes = [IO.File]::GetAttributes($Cursor) }
    catch [IO.FileNotFoundException] { }
    catch [IO.DirectoryNotFoundException] { }
    if ($null -ne $Attributes) {
      if (($Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Profile transaction refuses a linked path: $Cursor"
      }
    }
    $Next = [IO.Path]::GetDirectoryName($Cursor)
    if ($Next -eq $Cursor) { break }
    $Cursor = $Next
  }
  return $Full
}

function Test-UpdateProfileFile {
  param([string]$Path)
  # File.Exists hides access errors by returning false. A denied original must
  # never be recorded as absent and deleted by a later rollback.
  $Full = Assert-UpdateProfilePath $Path
  try { $Attributes = [IO.File]::GetAttributes($Full) }
  catch [IO.FileNotFoundException] { return $false }
  catch [IO.DirectoryNotFoundException] { return $false }
  if (($Attributes -band [IO.FileAttributes]::Directory) -ne 0) { throw "Expected a profile file, found a directory: $Full" }
  return $true
}

function Get-UpdateProfileHash {
  param([byte[]]$Bytes)
  $Hash = [Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($Hash.ComputeHash($Bytes))).Replace('-', '').ToLowerInvariant() }
  finally { $Hash.Dispose() }
}

function Read-UpdateProfileBytes {
  param([string]$Path)
  $Full = Assert-UpdateProfilePath $Path
  if ([IO.Directory]::Exists($Full)) { throw "Expected a profile file, found a directory: $Full" }
  $Stream = [IO.File]::Open($Full, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
  try {
    if ($Stream.Length -gt 64MB) { throw "Profile configuration exceeds the 64 MiB snapshot limit: $Full" }
    $Memory = New-Object IO.MemoryStream
    try {
      $Stream.CopyTo($Memory)
      if ($Memory.Length -gt 64MB) { throw "Profile configuration grew beyond its snapshot limit: $Full" }
      return ,$Memory.ToArray()
    } finally { $Memory.Dispose() }
  } finally { $Stream.Dispose() }
}

function Write-UpdateProfileBytes {
  param([string]$Path, [byte[]]$Bytes, [switch]$CreateOnly)
  $Full = Assert-UpdateProfilePath $Path
  if ([IO.Directory]::Exists($Full)) { throw "Expected a profile file, found a directory: $Full" }
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Full)) | Out-Null
  $Temporary = Join-Path ([IO.Path]::GetDirectoryName($Full)) ('.profile-' + [guid]::NewGuid().ToString('N') + '.tmp')
  try {
    $Stream = [IO.File]::Open($Temporary, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $Stream.Write($Bytes, 0, $Bytes.Length); $Stream.Flush($true) } finally { $Stream.Dispose() }
    Assert-UpdateProfilePath $Full | Out-Null
    if ((Test-UpdateProfileFile $Full) -and -not $CreateOnly) { [IO.File]::Replace($Temporary, $Full, [NullString]::Value) }
    else { [IO.File]::Move($Temporary, $Full) }
  } finally {
    if ([IO.File]::Exists($Temporary)) { [IO.File]::Delete($Temporary) }
  }
}

function Assert-UpdateProfileQuiescent {
  param([string]$UserDataRoot)
  $ProfileRoot = Assert-UpdateProfilePath (Join-Path $UserDataRoot 'harness/profiles/web')
  # External Node/Python executables can keep writing this profile without
  # holding the application directory. Only captured and freshly verified
  # Desktop descendants may be stopped; all other holders block restoration.
  Stop-PortableOwnedWriters -InstallRoot $UserDataRoot -TimeoutSeconds 30
  if (-not [IO.Directory]::Exists($ProfileRoot)) { return }
  $Holders = @(Get-UpdateLockHolders -Root $ProfileRoot -TimeoutMilliseconds 15000)
  if ($Holders.Count) {
    $Details = @($Holders | ForEach-Object { "$($_.Name) (PID $($_.Id))" }) -join '、'
    throw "外部用户配置仍被进程占用，配置快照或恢复已停止，原文件已保留：$Details。请关闭这些进程后重试恢复。"
  }
}

function New-UpdateProfileSnapshot {
  param([string]$UserDataRoot, [string]$SnapshotRoot)
  if (-not (Test-PortableIOWorker)) {
    Assert-UpdateProfileQuiescent -UserDataRoot $UserDataRoot
    Invoke-PortableIOWorker -Operation SnapshotProfile -Arguments @{UserDataRoot=$UserDataRoot; SnapshotRoot=$SnapshotRoot} -TimeoutSeconds 180 | Out-Null
    return
  }
  $UserRoot = (Assert-UpdateProfilePath $UserDataRoot).TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)
  $Snapshot = Assert-UpdateProfilePath $SnapshotRoot
  if ([IO.Directory]::Exists($Snapshot) -or [IO.File]::Exists($Snapshot)) { throw "Profile snapshot already exists: $Snapshot" }
  [IO.Directory]::CreateDirectory($Snapshot) | Out-Null
  # .npmrc and user patch layers can contain private connection settings. Do
  # not inherit a broadly readable install-drive ACL for their backup copies.
  if ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT) {
    $Acl = Get-Acl -LiteralPath $Snapshot
    $Acl.SetAccessRuleProtection($true, $false)
    $Inheritance = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
    $CurrentUser = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $SystemUser = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
    foreach ($Identity in @($CurrentUser, $SystemUser)) {
      $Rule = New-Object Security.AccessControl.FileSystemAccessRule($Identity, [Security.AccessControl.FileSystemRights]::FullControl, $Inheritance, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
      $Acl.AddAccessRule($Rule)
    }
    Set-Acl -LiteralPath $Snapshot -AclObject $Acl
  }
  $Entries = @(); $TotalBytes = [long]0
  foreach ($Relative in @(Get-UpdateProfileFiles)) {
    $Source = Assert-UpdateProfilePath (Join-Path $UserRoot $Relative)
    if ([IO.Directory]::Exists($Source)) { throw "Expected a profile file, found a directory: $Source" }
    $Exists = Test-UpdateProfileFile $Source
    $Size = [long]0; $Sha256 = $null
    if ($Exists) {
      $Bytes = Read-UpdateProfileBytes $Source
      $Size = $Bytes.LongLength; $TotalBytes += $Size
      if ($TotalBytes -gt 256MB) { throw 'Profile configuration exceeds the 256 MiB total snapshot limit.' }
      $Sha256 = Get-UpdateProfileHash $Bytes
      Write-UpdateProfileBytes (Join-Path (Join-Path $Snapshot 'original') $Relative) $Bytes -CreateOnly
    }
    $Entries += @{ path=$Relative; existed=$Exists; size=$Size; sha256=$Sha256 }
  }
  $Manifest = @{ schema_version=1; user_data_root=$UserRoot; files=$Entries; created_at=[DateTime]::UtcNow.ToString('o') }
  $Json = ConvertTo-Json -InputObject $Manifest -Depth 5
  Write-UpdateProfileBytes (Join-Path $Snapshot 'profile.json') ([Text.Encoding]::UTF8.GetBytes($Json)) -CreateOnly
  Write-UpdateLog "External profile configuration snapshot saved: $Snapshot"
}

function Restore-UpdateProfileSnapshot {
  param([string]$UserDataRoot, [string]$SnapshotRoot)
  if (-not (Test-PortableIOWorker)) {
    Assert-UpdateProfileQuiescent -UserDataRoot $UserDataRoot
    Invoke-PortableIOWorker -Operation RestoreProfile -Arguments @{UserDataRoot=$UserDataRoot; SnapshotRoot=$SnapshotRoot} -TimeoutSeconds 180 | Out-Null
    return
  }
  $UserRoot = (Assert-UpdateProfilePath $UserDataRoot).TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)
  $Snapshot = Assert-UpdateProfilePath $SnapshotRoot
  $ManifestPath = Join-Path $Snapshot 'profile.json'
  $Manifest = [Text.Encoding]::UTF8.GetString((Read-UpdateProfileBytes $ManifestPath)) | ConvertFrom-Json
  if ($Manifest.schema_version -ne 1 -or [string]$Manifest.user_data_root -ine $UserRoot) { throw 'Profile snapshot identity does not match this user data directory.' }
  $Allowed = @(Get-UpdateProfileFiles)
  if (@($Manifest.files).Count -ne $Allowed.Count) { throw 'Profile snapshot has an incomplete file list.' }
  $Validated = @(); $Seen = @{}; $TotalBytes = [long]0
  # Validate every saved file before changing any live configuration.
  foreach ($Entry in @($Manifest.files)) {
    $Relative = [string]$Entry.path
    if ($Relative -cnotin $Allowed -or $Seen.ContainsKey($Relative)) { throw 'Profile snapshot contains an unexpected or duplicate path.' }
    if ($Entry.existed -isnot [bool]) { throw 'Profile snapshot has an invalid presence record.' }
    $Seen[$Relative] = $true
    $Target = Assert-UpdateProfilePath (Join-Path $UserRoot $Relative)
    if ([IO.Directory]::Exists($Target)) { throw "Expected a profile file, found a directory: $Target" }
    $Bytes = $null
    if ($Entry.existed) {
      if ([long]$Entry.size -lt 0 -or [long]$Entry.size -gt 64MB -or [string]$Entry.sha256 -notmatch '^[0-9a-f]{64}$') { throw 'Profile snapshot has invalid file metadata.' }
      $Bytes = Read-UpdateProfileBytes (Join-Path (Join-Path $Snapshot 'original') $Relative)
      $TotalBytes += $Bytes.LongLength
      if ($TotalBytes -gt 256MB -or $Bytes.LongLength -ne [long]$Entry.size -or (Get-UpdateProfileHash $Bytes) -cne [string]$Entry.sha256) { throw "Profile snapshot integrity check failed: $Relative" }
    } elseif ([long]$Entry.size -ne 0 -or $null -ne $Entry.sha256) { throw 'Profile snapshot has invalid absent-file metadata.' }
    $Validated += [pscustomobject]@{ Relative=$Relative; Target=$Target; Existed=[bool]$Entry.existed; Bytes=$Bytes }
  }
  foreach ($File in $Validated) {
    Assert-UpdateProfilePath $File.Target | Out-Null
    # Preserve the failed version's first observed configuration before any
    # replacement/deletion. A repeated interrupted rollback keeps this copy.
    if (Test-UpdateProfileFile $File.Target) {
      $Attempted = Join-Path (Join-Path $Snapshot 'attempted') $File.Relative
      Assert-UpdateProfilePath $Attempted | Out-Null
      if (-not (Test-UpdateProfileFile $Attempted)) {
        Write-UpdateProfileBytes $Attempted (Read-UpdateProfileBytes $File.Target) -CreateOnly
      }
    }
    if ($File.Existed) { Write-UpdateProfileBytes $File.Target $File.Bytes }
    elseif (Test-UpdateProfileFile $File.Target) { [IO.File]::Delete($File.Target) }
  }
  # The new version may have altered node_modules. Restoring an old success
  # fingerprint must not claim that those packages still match the old graph.
  $InstallMarker = Assert-UpdateProfilePath (Join-Path $UserRoot 'harness/profiles/web/.install-complete')
  if (Test-UpdateProfileFile $InstallMarker) { [IO.File]::Delete($InstallMarker) }
  Write-UpdateLog "External profile configuration restored; failed-version configuration retained at $(Join-Path $Snapshot 'attempted')"
}

function Write-UpdateLog {
  param([string]$Message)
  try {
    $Directory = [System.IO.Path]::GetDirectoryName($LogPath)
    New-Item $Directory -ItemType Directory -Force | Out-Null
    $Line = "$(Get-Date -Format o) $Message"
    Add-Content -LiteralPath $LogPath -Value $Line -Encoding UTF8
  } catch {
    # Logging must never prevent the application from being restored.
  }
}

function Initialize-HandleInspector {
  if ('PangeaUpdateHandles' -as [type]) { return }
  Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Text;
using System.Diagnostics;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
public class PangeaHolder {
  public int Id; public long Created; public string Name; public string Executable;
  public string Path; public bool Critical; public bool SameUser; public int Session;
}
public static class PangeaUpdateHandles {
  public static string LastScanStats = "";
  [StructLayout(LayoutKind.Sequential)] struct Entry {
    public IntPtr Object; public UIntPtr ProcessId; public UIntPtr Handle;
    public uint Access; public ushort Trace; public ushort Type; public uint Attributes; public uint Reserved;
  }
  [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int cls, IntPtr data, int size, out int required);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int id);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentThread();
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CancelSynchronousIo(IntPtr thread);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateFile(string path, uint access, uint share, IntPtr security, uint mode, uint flags, IntPtr template);
  [DllImport("kernel32.dll")] static extern bool DuplicateHandle(IntPtr process, IntPtr source, IntPtr targetProcess, out IntPtr target, uint access, bool inherit, uint options);
  [DllImport("kernel32.dll")] static extern uint GetFileType(IntPtr handle);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern uint GetFinalPathNameByHandle(IntPtr handle, StringBuilder path, uint size, uint flags);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr handle, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll")] static extern bool IsProcessCritical(IntPtr handle, out bool critical);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr handle, uint code);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  static bool SameUser(IntPtr process) {
    IntPtr token;
    if (!OpenProcessToken(process, 8, out token)) return false;
    try { using (var identity = new WindowsIdentity(token)) return identity.User == WindowsIdentity.GetCurrent().User; }
    finally { CloseHandle(token); }
  }
  static string Normalize(string path) {
    if (path.StartsWith(@"\\?\UNC\")) return @"\\" + path.Substring(8);
    return path.StartsWith(@"\\?\") ? path.Substring(4) : path;
  }
  sealed class HandlePathProbe : IDisposable {
    public const int PerHandleTimeoutMs = 200;
    public const int CancelGraceMs = 50;
    public const int MaxAbandonedThreads = 32;
    sealed class Slot {
      public readonly object Gate = new object();
      public readonly AutoResetEvent Work = new AutoResetEvent(false);
      public readonly AutoResetEvent Done = new AutoResetEvent(false);
      public readonly ManualResetEvent Ready = new ManualResetEvent(false);
      public readonly StringBuilder Buffer = new StringBuilder(32768);
      public IntPtr ThreadHandle = IntPtr.Zero;
      public IntPtr Handle = IntPtr.Zero;
      public uint Flags = 0;
      public bool Busy = false;
      public bool Stop = false;
      public bool Abandoned = false;
      public string ResultPath = null;
      public Thread Worker = null;
    }
    Slot current;
    int abandonedCount;
    public int AbandonedCount { get { return abandonedCount; } }
    static void WorkerLoop(object state) {
      Slot slot = (Slot)state;
      IntPtr realThread;
      if (DuplicateHandle(GetCurrentProcess(), GetCurrentThread(), GetCurrentProcess(), out realThread, 0, false, 2)) {
        slot.ThreadHandle = realThread;
      }
      slot.Ready.Set();
      try {
        while (slot.Work.WaitOne()) {
          IntPtr h; uint flags; bool stop;
          lock (slot.Gate) {
            stop = slot.Stop;
            h = slot.Handle;
            flags = slot.Flags;
          }
          if (stop) break;
          string resolved = null;
          try {
            if (GetFileType(h) == 1) {
              slot.Buffer.Length = 0;
              uint len = GetFinalPathNameByHandle(h, slot.Buffer, (uint)slot.Buffer.Capacity, flags);
              if (len > 0 && len < slot.Buffer.Capacity) resolved = slot.Buffer.ToString();
            }
          } catch { resolved = null; }
          bool wasAbandoned;
          lock (slot.Gate) {
            slot.ResultPath = resolved;
            slot.Busy = false;
            wasAbandoned = slot.Abandoned;
          }
          if (wasAbandoned) {
            if (h != IntPtr.Zero) CloseHandle(h);
            break;
          }
          slot.Done.Set();
        }
      } finally {
        if (slot.ThreadHandle != IntPtr.Zero) { CloseHandle(slot.ThreadHandle); slot.ThreadHandle = IntPtr.Zero; }
      }
    }
    Slot EnsureSlot() {
      if (current != null) return current;
      Slot slot = new Slot();
      Thread t = new Thread(WorkerLoop, 131072);
      t.IsBackground = true;
      slot.Worker = t;
      t.Start(slot);
      if (!slot.Ready.WaitOne(2000)) throw new IOException("Handle probe worker did not initialize.");
      current = slot;
      return current;
    }
    public string QueryPath(IntPtr dupHandle, uint flags, out bool timedOut) {
      timedOut = false;
      Slot slot;
      try { slot = EnsureSlot(); }
      catch { CloseHandle(dupHandle); throw; }
      lock (slot.Gate) {
        slot.Handle = dupHandle;
        slot.Flags = flags;
        slot.ResultPath = null;
        slot.Busy = true;
      }
      slot.Work.Set();
      if (slot.Done.WaitOne(PerHandleTimeoutMs)) {
        CloseHandle(dupHandle);
        return slot.ResultPath;
      }
      IntPtr th = slot.ThreadHandle;
      if (th != IntPtr.Zero) CancelSynchronousIo(th);
      if (slot.Done.WaitOne(CancelGraceMs)) {
        CloseHandle(dupHandle);
        if (slot.ResultPath != null) return slot.ResultPath;
        timedOut = true;
        return null;
      }
      bool finishedInRace = false;
      lock (slot.Gate) {
        if (!slot.Busy) finishedInRace = true;
        else slot.Abandoned = true;
      }
      if (finishedInRace) {
        slot.Done.WaitOne(0);
        CloseHandle(dupHandle);
        if (slot.ResultPath != null) return slot.ResultPath;
        timedOut = true;
        return null;
      }
      abandonedCount++;
      current = null;
      timedOut = true;
      return null;
    }
    public void Dispose() {
      if (current == null) return;
      Slot slot = current;
      current = null;
      lock (slot.Gate) { slot.Stop = true; }
      slot.Work.Set();
      if (slot.Worker != null && slot.Worker.Join(200)) {
        slot.Work.Dispose();
        slot.Done.Dispose();
        slot.Ready.Dispose();
      }
    }
  }
  public static PangeaHolder[] Scan(string root) {
    root = Path.GetFullPath(root).TrimEnd('\\');
    var found = new Dictionary<int,PangeaHolder>();
    IntPtr reference = CreateFile(root, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
    if (reference == new IntPtr(-1)) throw new IOException("Cannot inspect directory handles: " + Marshal.GetLastWin32Error());
    IntPtr data = IntPtr.Zero;
    try {
      var rootBuf = new StringBuilder(32768);
      uint rootNtLen = GetFinalPathNameByHandle(reference, rootBuf, (uint)rootBuf.Capacity, 2);
      string rootNt = (rootNtLen > 0 && rootNtLen < rootBuf.Capacity) ? rootBuf.ToString().TrimEnd('\\') : null;
      uint queryFlags = (rootNt != null) ? 2u : 0u;
      string matchPrefix = (rootNt != null) ? rootNt : root;
      string matchPrefixSlash = matchPrefix + "\\";
      int size = 1048576, required, status;
      do {
        if (data != IntPtr.Zero) Marshal.FreeHGlobal(data);
        data = Marshal.AllocHGlobal(size);
        status = NtQuerySystemInformation(64, data, size, out required);
        if (status == unchecked((int)0xC0000004)) size = Math.Max(size * 2, required + 65536);
        if (size > 268435456) throw new IOException("Handle table exceeds inspection limit.");
      } while (status == unchecked((int)0xC0000004));
      if (status != 0) throw new IOException("Handle inspection unavailable: " + status);
      long count = Marshal.ReadIntPtr(data).ToInt64();
      int width = Marshal.SizeOf(typeof(Entry)), self = Process.GetCurrentProcess().Id;
      if (count < 0 || count > (size - IntPtr.Size * 2) / width) throw new IOException("Unsupported handle table layout.");
      int offObject = Marshal.OffsetOf(typeof(Entry), "Object").ToInt32();
      int offPid = Marshal.OffsetOf(typeof(Entry), "ProcessId").ToInt32();
      int offHandle = Marshal.OffsetOf(typeof(Entry), "Handle").ToInt32();
      int offType = Marshal.OffsetOf(typeof(Entry), "Type").ToInt32();
      IntPtr tableStart = IntPtr.Add(data, IntPtr.Size * 2);
      bool is64 = (IntPtr.Size == 8);
      ushort fileType = 0;
      for (long i=0; i<count; i++) {
        IntPtr entryPtr = IntPtr.Add(tableStart, checked((int)i * width));
        ulong pidVal = is64 ? unchecked((ulong)Marshal.ReadInt64(entryPtr, offPid)) : (ulong)unchecked((uint)Marshal.ReadInt32(entryPtr, offPid));
        if (pidVal == (ulong)self && Marshal.ReadIntPtr(entryPtr, offHandle) == reference) {
          fileType = unchecked((ushort)Marshal.ReadInt16(entryPtr, offType));
          break;
        }
      }
      if (fileType == 0) throw new IOException("File handle type unavailable.");
      var byPid = new Dictionary<int, List<KeyValuePair<IntPtr, long>>>();
      long fileHandleCount = 0;
      for (long i=0; i<count; i++) {
        IntPtr entryPtr = IntPtr.Add(tableStart, checked((int)i * width));
        if (unchecked((ushort)Marshal.ReadInt16(entryPtr, offType)) != fileType) continue;
        ulong pidVal = is64 ? unchecked((ulong)Marshal.ReadInt64(entryPtr, offPid)) : (ulong)unchecked((uint)Marshal.ReadInt32(entryPtr, offPid));
        if (pidVal <= 4 || pidVal > int.MaxValue) continue;
        int id = (int)pidVal;
        if (id == self) continue;
        fileHandleCount++;
        List<KeyValuePair<IntPtr, long>> list;
        if (!byPid.TryGetValue(id, out list)) {
          list = new List<KeyValuePair<IntPtr, long>>();
          byPid[id] = list;
        }
        long objKey = is64 ? Marshal.ReadInt64(entryPtr, offObject) : (long)unchecked((uint)Marshal.ReadInt32(entryPtr, offObject));
        list.Add(new KeyValuePair<IntPtr, long>(Marshal.ReadIntPtr(entryPtr, offHandle), objKey));
      }
      IntPtr currentProcess = GetCurrentProcess();
      var hungObjects = new HashSet<long>();
      int skippedHung = 0, openedPids = 0;
      using (var probe = new HandlePathProbe()) {
        foreach (var kv in byPid) {
          int id = kv.Key;
          IntPtr process = OpenProcess(0x1040, false, id);
          if (process == IntPtr.Zero) continue;
          openedPids++;
          try {
            var handles = kv.Value;
            for (int j=0; j<handles.Count; j++) {
              long objKey = handles[j].Value;
              if (objKey != 0 && hungObjects.Contains(objKey)) { skippedHung++; continue; }
              IntPtr handle;
              if (!DuplicateHandle(process, handles[j].Key, currentProcess, out handle, 0, false, 2)) continue;
              bool timedOut;
              string name = probe.QueryPath(handle, queryFlags, out timedOut);
              if (timedOut) {
                skippedHung++;
                if (objKey != 0) hungObjects.Add(objKey);
                if (probe.AbandonedCount >= HandlePathProbe.MaxAbandonedThreads) {
                  throw new IOException("Handle inspection aborted after " + probe.AbandonedCount + " un-cancellable hung handles.");
                }
                continue;
              }
              if (name == null) continue;
              string trimmed = name.TrimEnd('\\');
              if (!trimmed.Equals(matchPrefix, StringComparison.OrdinalIgnoreCase) &&
                  !trimmed.StartsWith(matchPrefixSlash, StringComparison.OrdinalIgnoreCase)) continue;
              string displayPath = (rootNt != null)
                ? ((trimmed.Length == rootNt.Length) ? root : (root + trimmed.Substring(rootNt.Length)))
                : Normalize(trimmed);
              long created, exited, kernel, user;
              if (!GetProcessTimes(process, out created, out exited, out kernel, out user)) break;
              bool critical;
              if (!IsProcessCritical(process, out critical)) critical = true;
              try {
                using (var p = Process.GetProcessById(id)) {
                  if (p.StartTime.ToUniversalTime().ToFileTimeUtc() != created) break;
                  found[id] = new PangeaHolder {Id=id, Created=created, Name=p.ProcessName,
                    Executable=p.MainModule.FileName, Path=displayPath, Critical=critical,
                    SameUser=SameUser(process), Session=p.SessionId};
                }
              } catch { }
              break;
            }
          } finally { CloseHandle(process); }
        }
        LastScanStats = "total=" + count + "; files=" + fileHandleCount + "; pids=" + byPid.Count + "; opened=" + openedPids + "; skipped_hung=" + skippedHung + "; abandoned=" + probe.AbandonedCount;
      }
      return new List<PangeaHolder>(found.Values).ToArray();
    } finally { if (data != IntPtr.Zero) Marshal.FreeHGlobal(data); CloseHandle(reference); }
  }
  // Hold a process handle throughout: a recycled PID must never target a new process.
  public static PangeaHolder Inspect(int id) {
    IntPtr handle=OpenProcess(0x1000,false,id);
    if(handle==IntPtr.Zero) return null;
    try {
      long created,exited,kernel,user; bool critical;
      if(!GetProcessTimes(handle,out created,out exited,out kernel,out user)) return null;
      if(!IsProcessCritical(handle,out critical)) critical=true;
      using(var process=Process.GetProcessById(id)) {
        if(process.StartTime.ToUniversalTime().ToFileTimeUtc()!=created) return null;
        return new PangeaHolder {Id=id,Created=created,Name=process.ProcessName,Executable=process.MainModule.FileName,
          Path="",Critical=critical,SameUser=SameUser(handle),Session=process.SessionId};
      }
    } catch { return null; } finally {CloseHandle(handle);}
  }
  public static bool Stop(int id, long expectedCreated) {
    IntPtr handle = OpenProcess(0x101001, false, id);
    if (handle == IntPtr.Zero) return false;
    try {
      long created, exited, kernel, user; bool critical;
      if (!GetProcessTimes(handle,out created,out exited,out kernel,out user) || created != expectedCreated ||
          !SameUser(handle) || !IsProcessCritical(handle,out critical) || critical) return false;
      using (var p = Process.GetProcessById(id)) {
        if (p.SessionId != Process.GetCurrentProcess().SessionId) return false;
        // Console runtimes have no main window. Do not spend two seconds on
        // every headless holder waiting for a close request that was not sent.
        if (p.CloseMainWindow() && WaitForSingleObject(handle,2000) == 0) return true;
      }
      if (WaitForSingleObject(handle,0) == 0) return true;
      if (!TerminateProcess(handle,1)) return false;
      return WaitForSingleObject(handle,3000) == 0;
    } finally { CloseHandle(handle); }
  }
}
'@
}

function Wait-UpdateDesktopExit {
  param([int]$DesktopPid, $Identity, [int]$TimeoutSeconds = 15)
  if ($DesktopPid -le 0) { return }
  try { Wait-Process -Id $DesktopPid -Timeout $TimeoutSeconds -ErrorAction Stop } catch {
    if (-not (Get-Process -Id $DesktopPid -ErrorAction SilentlyContinue)) { return }
    if (-not $Identity -or $Identity.Id -ne $DesktopPid) { throw 'Desktop did not exit and its original process identity could not be verified.' }
    Initialize-HandleInspector
    $Stopped = [PangeaUpdateHandles]::Stop($Identity.Id, $Identity.Created)
    Write-UpdateLog "Desktop exit timeout: pid=$DesktopPid; stopped=$Stopped"
    if (-not $Stopped) { throw 'The verified Desktop process could not be stopped; installation is unchanged.' }
  }
}

function Test-PortableProcessRow {
  param($Row, [long]$Created)
  # The parent PID belongs to a CIM snapshot. Do not apply that ancestry to
  # a later process whose PID has been recycled since the snapshot.
  if (-not ($Row.PSObject.Properties['CreationDate']) -or $Row.CreationDate -isnot [DateTime]) { return $false }
  # CIM conversions may lose sub-millisecond ticks. The final stop uses the
  # exact process creation time obtained from the OS, never the CIM value.
  return [Math]::Abs($Row.CreationDate.ToUniversalTime().ToFileTimeUtc() - $Created) -lt [TimeSpan]::TicksPerMillisecond
}

function Get-OwnedUpdateProcesses {
  param([int]$DesktopPid, [string]$DesktopExecutable, [object[]]$ProcessRows = $null)
  if ($DesktopPid -le 0) { return @() }
  $Parent = Get-Process -Id $DesktopPid -ErrorAction Stop
  if ($Parent.Path -ine $DesktopExecutable -or [IO.Path]::GetFileName($DesktopExecutable) -ine 'PANGEA Desktop.exe' -or
      -not (Test-PortableRuntimeExecutable $DesktopExecutable)) { return @() }
  $Rows = if ($null -ne $ProcessRows) { @($ProcessRows) } else { @(Get-CimInstance Win32_Process -ErrorAction Stop) }
  $Known = @{}; $Known[$DesktopPid] = $Parent.StartTime.ToUniversalTime().ToFileTimeUtc()
  $Owned = @()
  do {
    $Added = $false
    foreach ($Row in $Rows) {
      $ChildId = [int]$Row.ProcessId; $ParentId = [int]$Row.ParentProcessId
      if ($Known.ContainsKey($ChildId) -or -not $Known.ContainsKey($ParentId)) { continue }
      try {
        $Child = Get-Process -Id $ChildId -ErrorAction Stop
        $Created = $Child.StartTime.ToUniversalTime().ToFileTimeUtc()
        if ($Created -lt $Known[$ParentId] -or -not (Test-PortableProcessRow $Row $Created) -or
            -not (Test-PortableRuntimeExecutable $Child.Path)) { continue }
        $Known[$ChildId] = $Created; $Added = $true
        $Owned += [pscustomobject]@{ Id=$ChildId; Created=$Created; Executable=$Child.Path }
      } catch { }
    }
  } while ($Added)
  return $Owned
}

function New-UpdateControlFile {
  param([string]$Prefix)
  $Directory = [IO.Path]::GetDirectoryName($PlanPath)
  for ($Number = 1; $Number -le 9999; $Number++) {
    $Path = Join-Path $Directory "$Prefix-$Number.json"
    try {
      $Stream = [IO.File]::Open($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
      $Stream.Dispose()
      return $Path
    } catch [IO.IOException] {
      if (-not [IO.File]::Exists($Path) -and -not [IO.Directory]::Exists($Path)) { throw }
    }
  }
  throw "No unused update control file is available: $Prefix"
}

function Stop-UpdateHandleServer {
  if (-not (Get-Variable -Name HandleServerState -Scope Script -ErrorAction SilentlyContinue)) { return }
  $State=$script:HandleServerState
  $script:HandleServerState=$null
  if (-not $State) { return }
  # Only our diagnostic process tree is owned by this job. Closing the job also
  # ends a scan blocked in a native filesystem call, including on parent death.
  try {
    $State.Job.Dispose()
    if (-not $State.Process.WaitForExit(5000)) { throw 'Local handle inspector did not exit after its job closed.' }
  } finally { $State.Process.Dispose() }
}

function Start-UpdateHandleServer {
  param([int]$StartupTimeoutMilliseconds = 30000)
  Initialize-PortableWorkerJob
  $StartTimer=[Diagnostics.Stopwatch]::StartNew()
  $Quote = { param($Value) "'" + $Value.Replace("'", "''") + "'" }
  $Command = '& ' + (& $Quote $script:UpdaterScriptPath) + ' -HandleServer'
  $Encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Command))
  $Info=New-Object Diagnostics.ProcessStartInfo
  $Info.FileName="$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
  $Info.Arguments="-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand $Encoded"
  # A resident scanner must not keep a CWD handle on the update workspace.
  $Info.WorkingDirectory=$env:SystemRoot
  $Info.UseShellExecute=$false; $Info.CreateNoWindow=$true
  $Info.RedirectStandardInput=$true; $Info.RedirectStandardOutput=$true; $Info.RedirectStandardError=$true
  $Worker=New-Object Diagnostics.Process
  $Worker.StartInfo=$Info
  $Job=New-Object PangeaPortableWorkerJob
  $Registered=$false
  try {
    if (-not $Worker.Start()) { throw 'Cannot start local handle inspector.' }
    $null=$Worker.Handle
    # The child waits on stdin before compiling or inspecting anything.
    $Job.Attach($Worker)
    $Errors=$Worker.StandardError.ReadToEndAsync()
    $script:HandleServerState=[pscustomobject]@{Process=$Worker; Job=$Job; Errors=$Errors; Sequence=0}
    $Registered=$true
    Write-UpdateLog "resident handle inspector started: pid=$($Worker.Id)"
    # Pre-compile the C# inspector inside the attached job under a dedicated
    # startup budget so cold PowerShell/csc startup does not steal scan time.
    $Warmup=ConvertTo-Json -InputObject @{sequence=0; action='warmup'} -Compress
    $WarmupBytes=[Text.Encoding]::ASCII.GetBytes([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Warmup))+"`n")
    $Worker.StandardInput.BaseStream.Write($WarmupBytes,0,$WarmupBytes.Length)
    $Worker.StandardInput.BaseStream.Flush()
    $Read=$Worker.StandardOutput.ReadLineAsync()
    $Remaining=[Math]::Max(1,$StartupTimeoutMilliseconds-$StartTimer.ElapsedMilliseconds)
    if (-not $Read.Wait([int]$Remaining)) { throw 'Local handle inspector startup timed out; no occupying processes were stopped.' }
    if ($null -eq $Read.Result) { throw 'Local handle inspector closed its response pipe during startup.' }
    $Reply=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Read.Result)) | ConvertFrom-Json
    if ($Reply.error) { throw "Local handle inspector startup failed; no occupying processes were stopped. $($Reply.error)" }
    if ([long]$Reply.sequence -ne 0) { throw "Local handle inspector returned an unexpected warmup sequence: $($Reply.sequence)" }
    Write-UpdateLog "resident handle inspector ready: pid=$($Worker.Id); startup_ms=$($StartTimer.ElapsedMilliseconds)"
  } catch {
    if ($Registered) {
      Stop-UpdateHandleServer
    } else {
      $Job.Dispose()
      try { if (-not $Worker.HasExited) { $Worker.Kill(); $null=$Worker.WaitForExit(5000) } } catch { }
      $Worker.Dispose()
    }
    throw
  }
}

function Invoke-UpdateHandleServer {
  # Base64 UTF-8 JSON lines over inherited pipes (independent of console code page): no shared mutable command file,
  # no executable input, and EOF ends the worker when the parent exits normally.
  # .NET Framework redirected stdin may start with an encoding preamble.
  # Console.ReadLine uses the console code page and can expose that BOM as
  # non-base64 characters. Decode the pipe itself and detect its preamble.
  $InputReader=New-Object IO.StreamReader([Console]::OpenStandardInput(), [Text.Encoding]::UTF8, $true)
  while ($null -ne ($Line=$InputReader.ReadLine())) {
    try {
      $Request=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Line)) | ConvertFrom-Json
      Initialize-HandleInspector
      $Action = if ($Request.PSObject.Properties['action'] -and $Request.action) { [string]$Request.action } else { 'scan' }
      if ($Action -eq 'warmup') {
        $Reply=@{sequence=[long]$Request.sequence; holders=@(); stats='warmup'; error=$null}
      } else {
        $Holders=@([PangeaUpdateHandles]::Scan([string]$Request.root))
        $Stats = if (([PangeaUpdateHandles]).GetField('LastScanStats')) { [string][PangeaUpdateHandles]::LastScanStats } else { '' }
        $Reply=@{sequence=[long]$Request.sequence; holders=$Holders; stats=$Stats; error=$null}
      }
    } catch {
      $Reply=@{sequence=0; holders=@(); stats=''; error=$_.Exception.Message}
    }
    [Console]::WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $Reply -Depth 5 -Compress))))
    [Console]::Out.Flush()
  }
}

function Get-UpdateLockHolders {
  param([string]$Root, [int]$TimeoutMilliseconds = 15000)
  try {
    if (-not (Get-Variable -Name HandleServerState -Scope Script -ErrorAction SilentlyContinue) -or -not $script:HandleServerState) {
      Start-UpdateHandleServer
    }
    $Timer=[Diagnostics.Stopwatch]::StartNew()
    $State=$script:HandleServerState
    if ($State.Process.HasExited) { throw 'Local handle inspector exited; no occupying processes were stopped.' }
    $State.Sequence++
    $Request=ConvertTo-Json -InputObject @{sequence=$State.Sequence; root=$Root} -Compress
    # Write ASCII protocol bytes directly, without a StreamWriter preamble.
    $Bytes=[Text.Encoding]::ASCII.GetBytes([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Request))+"`n")
    $State.Process.StandardInput.BaseStream.Write($Bytes,0,$Bytes.Length)
    $State.Process.StandardInput.BaseStream.Flush()
    $Read=$State.Process.StandardOutput.ReadLineAsync()
    $Remaining=[Math]::Max(0,$TimeoutMilliseconds-$Timer.ElapsedMilliseconds)
    if (-not $Read.Wait([int]$Remaining)) { throw 'Local handle inspection timed out; no occupying processes were stopped.' }
    if ($null -eq $Read.Result) { throw 'Local handle inspector closed its response pipe.' }
    $Reply=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Read.Result)) | ConvertFrom-Json
    if ($Reply.error) { throw "Local handle inspection failed; no occupying processes were stopped. $($Reply.error)" }
    if ([long]$Reply.sequence -ne $State.Sequence) { throw "Local handle inspection returned a stale response: expected=$($State.Sequence); actual=$($Reply.sequence); no occupying processes were stopped." }
    # Enumerate explicitly for Windows PowerShell 5.1 JSON array semantics.
    foreach ($Holder in $Reply.holders) { $Holder }
    $StatsSuffix = if ($Reply.PSObject.Properties['stats'] -and $Reply.stats) { "; $($Reply.stats)" } else { '' }
    Write-UpdateLog "resident handle scan: sequence=$($State.Sequence); elapsed_ms=$($Timer.ElapsedMilliseconds)$StatsSuffix"
  } catch {
    Stop-UpdateHandleServer
    throw
  }
}

function Test-PortableRuntimeExecutable {
  param([string]$Executable)
  # The active program may be a version directory. Never authorize a different
  # installation, a user binary under launch-root, or a terminal by its name.
  $Root = Get-Variable -Name ActiveProgramRoot -Scope Script -ValueOnly -ErrorAction SilentlyContinue
  if ([string]::IsNullOrWhiteSpace($Root) -or [string]::IsNullOrWhiteSpace($Executable)) { return $false }
  return $Executable -in @(
    (Join-Path $Root 'PANGEA Desktop.exe'),
    (Join-Path $Root 'resources\app\node_modules\node\bin\node.exe'),
    (Join-Path $Root 'resources\pangea-python\python.exe'),
    (Join-Path $Root 'resources\pangea-python\pythonw.exe')
  )
}

function Get-UpdateHolderPolicy {
  param($Holder, $Owned, [int[]]$ServiceIds, [int[]]$ProtectedIds)
  if ($Holder.Critical -or -not $Holder.SameUser -or $Holder.Session -ne [Diagnostics.Process]::GetCurrentProcess().SessionId -or
      $Holder.Id -in $ServiceIds -or $Holder.Id -in $ProtectedIds -or
      -not (Test-PortableRuntimeExecutable $Holder.Executable) -or
      $Holder.Name -ine [IO.Path]::GetFileNameWithoutExtension($Holder.Executable)) { return 'protected' }
  # A second DSH may be using the very same Node binary. Only a descendant
  # recorded for this Desktop process may be stopped, even after PID reuse.
  foreach ($Known in $Owned) {
    if ($Known.Id -eq $Holder.Id -and $Known.Created -eq $Holder.Created -and
        $Known.Executable -ieq $Holder.Executable) { return 'owned' }
  }
  return 'protected'
}

function Stop-UpdateHolder {
  param($Holder)
  return [PangeaUpdateHandles]::Stop([int]$Holder.Id, [long]$Holder.Created)
}

function Get-UpdateScanBudget {
  param([DateTime]$Deadline)
  $Remaining = [Math]::Floor(($Deadline - [DateTime]::UtcNow).TotalMilliseconds)
  if ($Remaining -le 0) { throw 'Directory lock inspection time limit reached.' }
  return [int][Math]::Min([double]15000, $Remaining)
}

function Get-UpdateServiceBudget {
  param([DateTime]$Deadline)
  $Milliseconds = Get-UpdateScanBudget $Deadline
  # CIM uses whole seconds; do not start a query with less than one second left.
  if ($Milliseconds -lt 1000) { throw 'Directory lock inspection time limit reached.' }
  return [int][Math]::Min(5, [Math]::Floor($Milliseconds / 1000))
}

function Resolve-UpdateDirectoryLocks {
  param([string]$Root, [DateTime]$Deadline = [DateTime]::MaxValue)
  # Legacy rename recovery only. Directory ownership is never process
  # ownership. Report handles for diagnosis and let holders release them.
  Set-UpdateStage '正在检查旧版恢复目录占用…' 76 'directory-locks'
  $Details = [Collections.Generic.List[string]]::new()
  try {
    $Holders = @(Get-UpdateLockHolders $Root -TimeoutMilliseconds (Get-UpdateScanBudget $Deadline))
    foreach ($Holder in $Holders) {
      Write-UpdateLog "directory handle: $($Holder.Name) pid=$($Holder.Id); policy=preserved; executable=$($Holder.Executable)"
      $Details.Add("$($Holder.Name) (PID $($Holder.Id))")
    }
    if (-not $Holders.Count) { $Details.Add('未识别到占用进程，请检查目录权限') }
  } catch {
    Write-UpdateLog "directory handle scan failed: $($_.Exception.Message)"
    $Details.Add("目录占用检查失败：$($_.Exception.Message)")
  }
  return [pscustomobject]@{ Detail = ($Details -join '；') }
}

function Write-InstallationProcesses {
  param([string]$Root)
  # These are possible holders, not proof of a file lock. Never kill them.
  $Prefix = $Root.TrimEnd('\') + '\'
  Get-Process | ForEach-Object {
    try {
      if ($_.Path -and $_.Path.StartsWith($Prefix, [StringComparison]::OrdinalIgnoreCase)) {
        Write-UpdateLog "running installation process: $($_.ProcessName) pid=$($_.Id)"
      }
    } catch { }
  }
}

function Move-UpdateDirectory {
  param([string]$Source, [string]$Destination, [int]$TimeoutSeconds = 30, [switch]$ResolveLocks,
    [int]$MaxCleanupPasses = 3, [int]$CleanupTimeoutSeconds = 60)
  Write-UpdateLog "renaming directory: $Source -> $Destination"
  $Started = [DateTime]::UtcNow
  $Deadline = $Started.AddSeconds([Math]::Max(0, $TimeoutSeconds))
  $OverallDeadline = $Deadline
  if ($ResolveLocks) { $OverallDeadline = $Deadline.AddSeconds([Math]::Max(0, $CleanupTimeoutSeconds)) }
  $Attempt = 0
  $CleanupPasses = 0
  $NextCleanup = $Started
  $LockDetail = ''
  while ($true) {
    # Directory.Move is a rename, never Move-Item's move-inside-existing-directory.
    if (Test-Path -LiteralPath $Destination) { throw "Rename destination already exists: $Destination" }
    try {
      [System.IO.Directory]::Move($Source, $Destination)
      return
    } catch {
      $Reason = $_.Exception.GetBaseException().Message
      if (-not (Test-Path -LiteralPath $Source -PathType Container)) { throw }
      if ($Attempt % 10 -eq 0) {
        Set-UpdateStage '正在等待安装目录占用释放，请查看日志中的占用进程信息…' 76 'directory-locks'
        Write-UpdateLog "directory rename blocked; waiting for handles to close: $Reason"
        Write-InstallationProcesses $Source
      }
      if ($ResolveLocks -and $CleanupPasses -lt $MaxCleanupPasses -and
          [DateTime]::UtcNow -ge $NextCleanup -and [DateTime]::UtcNow -lt $OverallDeadline) {
        $CleanupPasses++
        Write-UpdateLog "directory lock inspection pass $CleanupPasses / $MaxCleanupPasses"
        $Resolution = Resolve-UpdateDirectoryLocks $Source -Deadline $OverallDeadline
        $LockDetail = $Resolution.Detail
        # Refresh diagnostics when a holder exits or is replaced during recovery.
        $NextCleanup = [DateTime]::UtcNow.AddMilliseconds(500)
        $Deadline = [DateTime]::UtcNow.AddSeconds([Math]::Max(0, $TimeoutSeconds))
        if ($Deadline -gt $OverallDeadline) { $Deadline = $OverallDeadline }
        continue
      }
      if ([DateTime]::UtcNow -ge $Deadline) {
        $Diagnostic = if ($LockDetail) { " 最近检查：$LockDetail。" } else { '' }
        throw "Cannot rename installation directory '$Source' to '$Destination'.$Diagnostic 已执行 $CleanupPasses 次目录占用检查。请查看本机升级日志中的进程和权限检查结果。Details: $Reason"
      }
      $Attempt++
      Start-Sleep -Milliseconds 500
    }
  }
}

function Write-AtomicUpdateJson {
  param([string]$Path, $Value)
  $Directory = [IO.Path]::GetDirectoryName($Path)
  New-Item $Directory -ItemType Directory -Force | Out-Null
  # Writes are synchronous within each process; PID separates worker/monitor.
  $Temporary = "$Path.$PID.tmp"
  try {
    [IO.File]::WriteAllText($Temporary, ($Value | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding($false)))
    if ([IO.File]::Exists($Path)) { [IO.File]::Replace($Temporary, $Path, [NullString]::Value) }
    else { [IO.File]::Move($Temporary, $Path) }
  } finally { if (Test-Path -LiteralPath $Temporary) { Remove-Item -LiteralPath $Temporary -Force -ErrorAction SilentlyContinue } }
}

function Write-UpdateResult {
  param([ValidateSet('success', 'failed')][string]$Status, [string]$Message, [string]$Rollback = '')
  if (Test-PortableIOWorker) { return }
  try {
    $Result = @{ schema_version=1; status=$Status; version=$ExpectedVersion; message=$Message; log_path=$LogPath }
    if ($Rollback) { $Result.rollback=$Rollback }
    if ((Get-Variable -Name PlanPath -ErrorAction SilentlyContinue) -and $PlanPath) { $Result.plan_path=$PlanPath }
    if ((Get-Variable -Name UpdateProgressData -Scope Script -ErrorAction SilentlyContinue) -and $script:UpdateProgressData) {
      $Result.worker_pid=$script:UpdateProgressData.worker_pid
      $Result.worker_started_at=$script:UpdateProgressData.worker_started_at
    }
    Write-AtomicUpdateJson $ResultPath $Result
  } catch { Write-UpdateLog "could not persist update result: $($_.Exception.Message)" }
}

function Read-UpdateProgress {
  param([string]$Path)
  try {
    $Value = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8) | ConvertFrom-Json
    if ($Value.schema_version -ne 1 -or $Value.state -notin @('running','success','failed')) { return $null }
    return $Value
  } catch { return $null }
}

function Write-UpdateProgress {
  param([ValidateSet('running','success','failed')][string]$State = 'running', [string]$Stage = 'prepare',
    [string]$Message, [int]$Percent = 0, [string]$Rollback = '', [int]$FilesCompleted = -1, [int]$FilesTotal = -1)
  if (Test-PortableIOWorker) {
    if (Get-Variable -Name PortableIOControl -Scope Script -ErrorAction SilentlyContinue) {
      try {
        $script:PortableIOProgressSequence++
        $Progress=@{schema_version=1;sequence=$script:PortableIOProgressSequence;stage=$Stage;message=$Message;percent=$Percent}
        if ($FilesCompleted -ge 0) { $Progress.files_completed=$FilesCompleted }
        if ($FilesTotal -ge 0) { $Progress.files_total=$FilesTotal }
        Write-AtomicUpdateJson "$script:PortableIOControl.progress" $Progress
      } catch { Write-UpdateLog "could not persist IO progress: $($_.Exception.Message)" }
    }
    return
  }
  # Also used by AST-based component tests that do not execute script globals.
  if (-not (Get-Variable -Name PlanPath -ErrorAction SilentlyContinue) -or -not $PlanPath) { return }
  try {
    $Now = [DateTime]::UtcNow.ToString('o')
    if (-not (Get-Variable -Name UpdateProgressData -Scope Script -ErrorAction SilentlyContinue) -or -not $script:UpdateProgressData) {
      $Self = Get-Process -Id $PID -ErrorAction Stop
      $script:UpdateProgressData = @{ schema_version=1; state='running'; stage=''; message=''; percent=0;
        started_at=$Now; stage_started_at=$Now; updated_at=$Now; worker_pid=$PID;
        worker_started_at=$Self.StartTime.ToUniversalTime().ToString('o'); log_path=$LogPath; version=$ExpectedVersion }
    }
    $Data = $script:UpdateProgressData
    if ($Data.stage -ne $Stage) {
      $Data.stage_started_at=$Now
      $Data.Remove('files_completed'); $Data.Remove('files_total')
    }
    $Data.state=$State; $Data.stage=$Stage; $Data.message=$Message
    $Data.percent=[Math]::Max(0,[Math]::Min(100,$Percent)); $Data.updated_at=$Now
    if ($Rollback) { $Data.rollback=$Rollback }
    if ($FilesCompleted -ge 0) { $Data.files_completed=$FilesCompleted }
    if ($FilesTotal -ge 0) { $Data.files_total=$FilesTotal }
    Write-AtomicUpdateJson "$PlanPath.progress.json" $Data
  } catch { Write-UpdateLog "could not persist update progress: $($_.Exception.Message)" }
}

function Set-UpdateStage {
  param([string]$Message, [int]$Percent, [string]$Stage = 'prepare', [int]$FilesCompleted = -1, [int]$FilesTotal = -1)
  Write-UpdateLog "$Percent% $Message"
  Write-UpdateProgress -State running -Stage $Stage -Message $Message -Percent $Percent -FilesCompleted $FilesCompleted -FilesTotal $FilesTotal
}

function Test-UpdateWorkerIdentity {
  param($Progress)
  $Worker = $null
  try {
    $Worker = Get-Process -Id ([int]$Progress.worker_pid) -ErrorAction Stop
    return -not $Worker.HasExited -and $Worker.StartTime.ToUniversalTime().Ticks -eq ([DateTime]$Progress.worker_started_at).ToUniversalTime().Ticks
  } catch { return $false }
  finally { if ($Worker) { $Worker.Dispose() } }
}

function Set-InterruptedUpdateFailure {
  param($Progress)
  # The monitor only writes after the original process identity has gone.
  if ($Progress.state -ne 'running' -or (Test-UpdateWorkerIdentity $Progress)) { return $Progress }
  # The last timer read can predate the worker's terminal write. Once the
  # worker has exited, read again before declaring interruption.
  $Latest=Read-UpdateProgress "$PlanPath.progress.json"
  if ($Latest) {
    if ($Latest.state -ne 'running') { return $Latest }
    if ($Latest.worker_pid -ne $Progress.worker_pid -or $Latest.worker_started_at -ne $Progress.worker_started_at) { return $Latest }
    $Progress=$Latest
  }
  $Data=@{}; foreach ($Property in $Progress.PSObject.Properties) { $Data[$Property.Name]=$Property.Value }
  # If only the final progress write failed, preserve a matching persisted
  # result. A previous attempt's result must never be mistaken for this one.
  try {
    $Result=[IO.File]::ReadAllText($ResultPath,[Text.Encoding]::UTF8) | ConvertFrom-Json
    if ($Result.schema_version -eq 1 -and $Result.status -in @('success','failed') -and
        $Result.plan_path -eq $PlanPath -and $Result.worker_pid -eq $Progress.worker_pid -and
        $Result.worker_started_at -eq $Progress.worker_started_at) {
      $Data.state=$Result.status; $Data.message=$Result.message; $Data.stage='complete'
      $Data.updated_at=[DateTime]::UtcNow.ToString('o'); $Data.stage_started_at=$Data.updated_at
      if ($Result.status -eq 'success') { $Data.percent=100 }
      if ($Result.PSObject.Properties['rollback']) { $Data.rollback=$Result.rollback }
      try { Write-AtomicUpdateJson "$PlanPath.progress.json" $Data } catch { Write-UpdateLog $_.Exception.Message }
      return [pscustomobject]$Data
    }
  } catch { }
  $Data.state='failed'; $Data.stage='interrupted'; $Data.updated_at=[DateTime]::UtcNow.ToString('o')
  $Data.stage_started_at=$Data.updated_at; $Data.rollback='unknown'
  $Data.message='升级进程异常退出，无法确认版本切换或回滚是否完成。请打开升级日志核实；不要删除原版本备份目录。'
  Write-UpdateLog $Data.message
  Write-UpdateResult 'failed' $Data.message 'unknown'
  try { Write-AtomicUpdateJson "$PlanPath.progress.json" $Data } catch { Write-UpdateLog "could not persist interrupted progress: $($_.Exception.Message)" }
  return [pscustomobject]$Data
}

function Get-UpdateLogTail {
  param([string]$Path, [int]$MaximumBytes = 16384)
  $Stream=$null
  try {
    $Stream=New-Object IO.FileStream($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
    $Count=[int][Math]::Min($MaximumBytes,$Stream.Length)
    $null=$Stream.Seek(-$Count,[IO.SeekOrigin]::End)
    $Bytes=New-Object byte[] $Count
    $Read=$Stream.Read($Bytes,0,$Count)
    return [Text.Encoding]::UTF8.GetString($Bytes,0,$Read)
  } catch { return '暂无日志，等待升级进程写入…' }
  finally { if ($Stream) { $Stream.Dispose() } }
}

function Initialize-UpdateWindowApi {
  if ('PangeaUpdateWindow' -as [type]) { return }
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PangeaUpdateWindow {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
}
'@
}

function Watch-UpdateWindow {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    Initialize-UpdateWindowApi
    [Windows.Forms.Application]::EnableVisualStyles()
    $script:MonitorTerminal=$false
    $script:MonitorProgress=Read-UpdateProgress "$PlanPath.progress.json"
    if (-not $script:MonitorProgress) { throw '升级状态文件无法读取，未启动升级。' }
    $script:MonitorLastLogRead=[DateTime]::MinValue
    $script:UpdateForm=New-Object Windows.Forms.Form
    $script:UpdateForm.Text='PANGEA Desktop · 升级进度'
    $script:UpdateForm.ClientSize=New-Object Drawing.Size(760,570)
    $script:UpdateForm.StartPosition='CenterScreen'
    $script:UpdateForm.FormBorderStyle='FixedDialog'
    $script:UpdateForm.MaximizeBox=$false; $script:UpdateForm.MinimizeBox=$true
    $script:UpdateForm.Font=New-Object Drawing.Font('Microsoft YaHei UI',9)
    $script:UpdateForm.BackColor=[Drawing.Color]::White
    try { if (Test-Path -LiteralPath $InstalledExecutable -PathType Leaf) { $script:UpdateForm.Icon=[Drawing.Icon]::ExtractAssociatedIcon($InstalledExecutable) } } catch { }
    $script:UpdateTitle=New-Object Windows.Forms.Label
    $script:UpdateTitle.Text="正在升级至 $ExpectedVersion"
    $script:UpdateTitle.Font=New-Object Drawing.Font('Microsoft YaHei UI',14,[Drawing.FontStyle]::Bold)
    $script:UpdateTitle.SetBounds(24,20,712,34)
    $script:UpdateLabel=New-Object Windows.Forms.Label
    $script:UpdateLabel.Name='UpdateMessage'; $script:UpdateLabel.SetBounds(24,64,712,74)
    $script:UpdateProgress=New-Object Windows.Forms.ProgressBar
    $script:UpdateProgress.SetBounds(24,144,712,16)
    $script:UpdateProgress.Style='Continuous'
    $Hint=New-Object Windows.Forms.Label
    $Hint.Text='阶段进度用于说明当前步骤，不代表剩余时间。'; $Hint.SetBounds(24,167,712,23)
    $script:UpdateElapsed=New-Object Windows.Forms.Label
    $script:UpdateElapsed.Name='UpdateElapsed'; $script:UpdateElapsed.SetBounds(24,198,712,24)
    $script:UpdateRecent=New-Object Windows.Forms.Label
    $script:UpdateRecent.Name='UpdateRecent'; $script:UpdateRecent.SetBounds(24,228,712,45)
    $script:UpdateRecovery=New-Object Windows.Forms.Label
    $script:UpdateRecovery.Name='UpdateRecovery'; $script:UpdateRecovery.SetBounds(24,278,712,37)
    $script:UpdateLogBox=New-Object Windows.Forms.TextBox
    $script:UpdateLogBox.Name='UpdateLog'; $script:UpdateLogBox.SetBounds(24,322,712,168)
    $script:UpdateLogBox.Multiline=$true; $script:UpdateLogBox.ReadOnly=$true
    $script:UpdateLogBox.ScrollBars='Both'; $script:UpdateLogBox.WordWrap=$false
    $script:UpdateLogBox.Font=New-Object Drawing.Font('Consolas',9)
    $OpenLog=New-Object Windows.Forms.Button
    $OpenLog.Text='打开日志'; $OpenLog.SetBounds(24,510,106,32)
    $OpenLog.Add_Click({ try { if (Test-Path -LiteralPath $LogPath) { Start-Process -FilePath 'notepad.exe' -ArgumentList ('"'+$LogPath+'"') | Out-Null } } catch { $script:UpdateRecovery.Text=$_.Exception.Message } })
    $OpenFolder=New-Object Windows.Forms.Button
    $OpenFolder.Text='打开日志目录'; $OpenFolder.SetBounds(140,510,126,32)
    $OpenFolder.Add_Click({ try { Start-Process -FilePath 'explorer.exe' -ArgumentList ('"'+[IO.Path]::GetDirectoryName($LogPath)+'"') | Out-Null } catch { $script:UpdateRecovery.Text=$_.Exception.Message } })
    $CopyError=New-Object Windows.Forms.Button
    $CopyError.Text='复制诊断信息'; $CopyError.SetBounds(276,510,126,32)
    $CopyError.Add_Click({ try { [Windows.Forms.Clipboard]::SetText(($script:MonitorProgress | ConvertTo-Json -Depth 8)+"`r`n"+$script:UpdateLogBox.Text) } catch { $script:UpdateRecovery.Text=$_.Exception.Message } })
    $script:UpdateCloseButton=New-Object Windows.Forms.Button
    $script:UpdateCloseButton.Text='升级中，可最小化'; $script:UpdateCloseButton.Enabled=$false
    $script:UpdateCloseButton.SetBounds(566,510,170,32)
    $script:UpdateCloseButton.Add_Click({ $script:UpdateForm.Close() })
    foreach ($Control in @($script:UpdateTitle,$script:UpdateLabel,$script:UpdateProgress,$Hint,$script:UpdateElapsed,$script:UpdateRecent,$script:UpdateRecovery,$script:UpdateLogBox,$OpenLog,$OpenFolder,$CopyError,$script:UpdateCloseButton)) { $script:UpdateForm.Controls.Add($Control) }
    $script:UpdateForm.Add_FormClosing({ param($Sender,$EventArgs) if (-not $script:MonitorTerminal) { $EventArgs.Cancel=$true; $script:UpdateRecovery.Text='升级仍在进行，可最小化窗口；结束后可以关闭。' } })
    $script:UpdateTimer=New-Object Windows.Forms.Timer
    $script:UpdateTimer.Interval=1000
    $script:UpdateTimer.Add_Tick({ Update-MonitorWindow })
    $script:UpdateForm.Add_Shown({
      try {
        if (-not $script:UpdateForm.Visible -or -not $script:UpdateForm.IsHandleCreated) { throw '升级窗口未显示。' }
        # The hidden console's STARTUPINFO can hide the first native ShowWindow
        # even when WinForms reports Visible=true. Explicitly show the HWND and
        # verify the operating system state before acknowledging the handoff.
        $WindowHandle=$script:UpdateForm.Handle
        [PangeaUpdateWindow]::ShowWindow($WindowHandle,5) | Out-Null
        if (-not [PangeaUpdateWindow]::IsWindowVisible($WindowHandle)) {
          [PangeaUpdateWindow]::ShowWindow($WindowHandle,5) | Out-Null
        }
        if (-not [PangeaUpdateWindow]::IsWindowVisible($WindowHandle)) { throw 'Windows 未能显示升级窗口，已取消交接。' }
        Update-MonitorWindow
        Write-AtomicUpdateJson "$PlanPath.ui-ready" @{ schema_version=1; monitor_pid=$PID; visible=$true; window_handle=$WindowHandle.ToInt64() }
        $script:UpdateTimer.Start()
      } catch {
        [IO.File]::WriteAllText("$PlanPath.ui-error",$_.Exception.Message,(New-Object Text.UTF8Encoding($false)))
        $script:MonitorTerminal=$true; $script:UpdateForm.Close()
      }
    })
    # A dedicated STA process owns the real message loop, independent of file IO.
    [Windows.Forms.Application]::Run($script:UpdateForm)
  } catch {
    $Reason=$_.Exception.Message
    try { [IO.File]::WriteAllText("$PlanPath.ui-error",$Reason,(New-Object Text.UTF8Encoding($false))) } catch { }
    throw
  } finally {
    if (Get-Variable -Name UpdateTimer -Scope Script -ErrorAction SilentlyContinue) { $script:UpdateTimer.Stop(); $script:UpdateTimer.Dispose() }
    if ($script:UpdateForm) { $script:UpdateForm.Dispose() }
  }
}

function Update-MonitorWindow {
  try {
    $Latest=Read-UpdateProgress "$PlanPath.progress.json"
    if ($Latest) { $script:MonitorProgress=$Latest }
    $Progress=$script:MonitorProgress
    if ($Progress.state -eq 'running' -and -not (Test-UpdateWorkerIdentity $Progress)) {
      $Progress=Set-InterruptedUpdateFailure $Progress; $script:MonitorProgress=$Progress
    }
    $script:MonitorTerminal=$Progress.state -in @('success','failed')
    $script:UpdateLabel.Text=$Progress.message
    $script:UpdateProgress.Value=[Math]::Max(0,[Math]::Min(100,[int]$Progress.percent))
    $Now=[DateTime]::UtcNow
    $End=if ($script:MonitorTerminal) { ([DateTime]$Progress.updated_at).ToUniversalTime() } else { $Now }
    $Elapsed=$End-([DateTime]$Progress.started_at).ToUniversalTime()
    $StageElapsed=$End-([DateTime]$Progress.stage_started_at).ToUniversalTime()
    $script:UpdateElapsed.Text=('阶段进度 {0}%　总已用 {1:00}:{2:00}:{3:00}　本阶段 {4:00}:{5:00}:{6:00}' -f $Progress.percent,[Math]::Floor($Elapsed.TotalHours),$Elapsed.Minutes,$Elapsed.Seconds,[Math]::Floor($StageElapsed.TotalHours),$StageElapsed.Minutes,$StageElapsed.Seconds)
    $Ago=[Math]::Max(0,[int]($Now-([DateTime]$Progress.updated_at).ToUniversalTime()).TotalSeconds)
    $script:UpdateRecent.Text=if ($script:MonitorTerminal) { '升级流程已结束，此窗口将保留，便于查看结果和日志。' } elseif ($Ago -ge 30) { "最近进展：${Ago} 秒前。大文件校验、复制或目录占用处理可能耗时较长，暂无新进展不代表程序卡死。" } else { "最近进展：${Ago} 秒前。窗口可最小化，升级将继续进行。" }
    if ($script:MonitorTerminal) {
      $script:UpdateCloseButton.Enabled=$true; $script:UpdateCloseButton.Text='关闭'
      $script:UpdateForm.Text=if ($Progress.state -eq 'success') { 'PANGEA Desktop · 升级完成' } else { 'PANGEA Desktop · 升级失败' }
      $script:UpdateTitle.Text=if ($Progress.state -eq 'success') { "升级完成 · $ExpectedVersion" } else { "升级失败 · $ExpectedVersion" }
      $Rollback=if ($Progress.PSObject.Properties['rollback']) { [string]$Progress.rollback } else { '' }
      $script:UpdateRecovery.Text=switch ($Rollback) {
        'restored' { '已恢复原版本文件；旧版启动结果请查看上方信息与日志。' }
        'not_needed' { '安装目录尚未切换，原版本文件保持完整。' }
        'failed' { '自动回滚未完成，请保留备份目录并查看日志中的恢复位置。' }
        'unknown' { '升级进程意外结束，回滚状态未知，请查看日志。' }
        default { '新版已通过启动健康检查。' }
      }
    }
    if (($Now-$script:MonitorLastLogRead).TotalSeconds -ge 2) {
      $Tail=Get-UpdateLogTail $LogPath
      if ($script:UpdateLogBox.Text -ne $Tail) { $script:UpdateLogBox.Text=$Tail; $script:UpdateLogBox.SelectionStart=$script:UpdateLogBox.Text.Length; $script:UpdateLogBox.ScrollToCaret() }
      $script:MonitorLastLogRead=$Now
    }
  } catch { $script:UpdateRecovery.Text="状态刷新遇到问题，将继续重试：$($_.Exception.Message)" }
}

function Open-UpdateWindow {
  Set-UpdateStage '正在启动独立升级窗口…' 2 'prepare'
  $Quote={ param($Value) "'"+$Value.Replace("'","''")+"'" }
  $Command='& '+(& $Quote $script:UpdaterScriptPath)+' -WatchUpdate -PlanPath '+(& $Quote $PlanPath)
  $Encoded=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Command))
  $script:UpdateMonitor=Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -ArgumentList @('-NoProfile','-NonInteractive','-STA','-ExecutionPolicy','Bypass','-EncodedCommand',$Encoded) -WorkingDirectory ([IO.Path]::GetDirectoryName($PlanPath)) -WindowStyle Hidden -PassThru
  $Deadline=(Get-Date).AddSeconds(20)
  while ($true) {
    if (Test-Path -LiteralPath "$PlanPath.ui-error") { throw ('升级窗口启动失败：'+[IO.File]::ReadAllText("$PlanPath.ui-error")) }
    if ($script:UpdateMonitor.HasExited) { throw '升级窗口进程已退出，当前版本将保持运行。' }
    if (Test-Path -LiteralPath "$PlanPath.ui-ready") {
      $Ready=[IO.File]::ReadAllText("$PlanPath.ui-ready") | ConvertFrom-Json
      if ($Ready.visible -eq $true -and [int]$Ready.monitor_pid -eq $script:UpdateMonitor.Id) { return }
      throw '升级窗口就绪状态无效，当前版本将保持运行。'
    }
    if ((Get-Date) -ge $Deadline) { throw '升级窗口在 20 秒内未能显示，已取消升级。' }
    Start-Sleep -Milliseconds 100; $script:UpdateMonitor.Refresh()
  }
}

function Wait-UpdateHandoff {
  if (-not $Plan.PSObject.Properties['handoff_required'] -or $Plan.handoff_required -ne $true) { return }
  $Deadline=(Get-Date).AddSeconds(20)
  while ($true) {
    if (Test-Path -LiteralPath "$PlanPath.cancel") { throw '升级交接已取消，当前版本保持运行。' }
    if (Test-Path -LiteralPath "$PlanPath.continue") { return }
    if ((Get-Date) -ge $Deadline) { throw '未收到主窗口的升级交接确认，已取消升级，当前版本保持运行。' }
    Start-Sleep -Milliseconds 100
  }
}

function Initialize-PortableDesktopLauncher {
  if ('PangeaPortableDesktopNative' -as [type]) { return }
  # PS 5.1 Start-Process expands wildcard characters in WorkingDirectory and
  # resolves redirect paths more than once, so escaping [] is not sufficient.
  # Emit Win32 bindings directly in memory instead of Add-Type/csc.exe so no
  # temporary %TEMP%\*.dll or CREATE_SUSPENDED pattern can be quarantined by AV.
  $AssemblyName = New-Object Reflection.AssemblyName('PangeaPortableDesktopNativeAssembly')
  $DefineMethod = [Reflection.Emit.AssemblyBuilder].GetMethod(
    'DefineDynamicAssembly',
    [Type[]]@([Reflection.AssemblyName], [Reflection.Emit.AssemblyBuilderAccess])
  )
  $AssemblyBuilder = if ($DefineMethod) {
    [Reflection.Emit.AssemblyBuilder]::DefineDynamicAssembly($AssemblyName, [Reflection.Emit.AssemblyBuilderAccess]::Run)
  } else {
    [AppDomain]::CurrentDomain.DefineDynamicAssembly($AssemblyName, [Reflection.Emit.AssemblyBuilderAccess]::Run)
  }
  $ModuleBuilder = $AssemblyBuilder.DefineDynamicModule('PangeaPortableDesktopNativeModule')
  $TypeBuilder = $ModuleBuilder.DefineType(
    'PangeaPortableDesktopNative',
    [Reflection.TypeAttributes]'Public,Abstract,Sealed'
  )
  $CreateFileMethod = $TypeBuilder.DefinePInvokeMethod(
    'CreateFileW',
    'kernel32.dll',
    [Reflection.MethodAttributes]'Public,Static,PinvokeImpl',
    [Reflection.CallingConventions]::Standard,
    [IntPtr],
    [Type[]]@([string], [uint32], [uint32], [IntPtr], [uint32], [uint32], [IntPtr]),
    [Runtime.InteropServices.CallingConvention]::Winapi,
    [Runtime.InteropServices.CharSet]::Unicode
  )
  $CreateFileMethod.SetImplementationFlags($CreateFileMethod.GetMethodImplementationFlags() -bor [Reflection.MethodImplAttributes]::PreserveSig)

  $CreateProcessMethod = $TypeBuilder.DefinePInvokeMethod(
    'CreateProcessW',
    'kernel32.dll',
    [Reflection.MethodAttributes]'Public,Static,PinvokeImpl',
    [Reflection.CallingConventions]::Standard,
    [int],
    [Type[]]@([string], [IntPtr], [IntPtr], [IntPtr], [int], [uint32], [IntPtr], [string], [IntPtr], [IntPtr]),
    [Runtime.InteropServices.CallingConvention]::Winapi,
    [Runtime.InteropServices.CharSet]::Unicode
  )
  $CreateProcessMethod.SetImplementationFlags($CreateProcessMethod.GetMethodImplementationFlags() -bor [Reflection.MethodImplAttributes]::PreserveSig)

  $CloseHandleMethod = $TypeBuilder.DefinePInvokeMethod(
    'CloseHandle',
    'kernel32.dll',
    [Reflection.MethodAttributes]'Public,Static,PinvokeImpl',
    [Reflection.CallingConventions]::Standard,
    [int],
    [Type[]]@([IntPtr]),
    [Runtime.InteropServices.CallingConvention]::Winapi,
    [Runtime.InteropServices.CharSet]::Auto
  )
  $CloseHandleMethod.SetImplementationFlags($CloseHandleMethod.GetMethodImplementationFlags() -bor [Reflection.MethodImplAttributes]::PreserveSig)

  [void]$TypeBuilder.CreateTypeInfo()
}

function Open-PortableDesktopStream {
  param([string]$Path, [bool]$InputStream)
  $PtrSize = [IntPtr]::Size
  $SecuritySize = 3 * $PtrSize
  $Security = [Runtime.InteropServices.Marshal]::AllocHGlobal($SecuritySize)
  try {
    for ($Offset = 0; $Offset -lt $SecuritySize; $Offset++) {
      [Runtime.InteropServices.Marshal]::WriteByte($Security, $Offset, 0)
    }
    [Runtime.InteropServices.Marshal]::WriteInt32($Security, 0, $SecuritySize)
    [Runtime.InteropServices.Marshal]::WriteInt32($Security, 2 * $PtrSize, 1)
    $Access = if ($InputStream) { [uint32]0x80000000L } else { [uint32]0x40000000L }
    $Mode = if ($InputStream) { [uint32]3 } else { [uint32]2 }
    $Handle = [PangeaPortableDesktopNative]::CreateFileW($Path, $Access, [uint32]3, $Security, $Mode, [uint32]0x80, [IntPtr]::Zero)
    if ($Handle -eq [IntPtr]::Zero -or $Handle -eq (New-Object IntPtr(-1))) {
      throw "Cannot open Desktop startup stream: $Path"
    }
    return $Handle
  } finally {
    [Runtime.InteropServices.Marshal]::FreeHGlobal($Security)
  }
}

function Start-PortableDesktop {
  param([string]$Executable, [string]$Marker, [string]$LaunchLog)
  Initialize-PortableDesktopLauncher
  Remove-Item -LiteralPath $Marker -Force -ErrorAction SilentlyContinue
  $Arguments = "--pangea-update-health=`"$Marker`" --enable-logging=file --log-file=`"$LaunchLog`""
  $SavedEnvironment = @{}
  $InvalidHandle = New-Object IntPtr(-1)
  $InputHandle = [IntPtr]::Zero
  $OutputHandle = [IntPtr]::Zero
  $ErrorHandle = [IntPtr]::Zero
  $CommandBuffer = [IntPtr]::Zero
  $Startup = [IntPtr]::Zero
  $ProcInfo = [IntPtr]::Zero
  try {
    # GUI relaunch must not inherit Node-only launch/debug flags. Preserve the
    # user's profile/runtime configuration and restore our own environment.
    foreach ($Name in @('ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH')) {
      $SavedEnvironment[$Name] = [Environment]::GetEnvironmentVariable($Name, 'Process')
      [Environment]::SetEnvironmentVariable($Name, $null, 'Process')
    }
    $InputHandle = Open-PortableDesktopStream 'NUL' $true
    $OutputHandle = Open-PortableDesktopStream "$LaunchLog.stdout" $false
    $ErrorHandle = Open-PortableDesktopStream "$LaunchLog.stderr" $false
    $PtrSize = [IntPtr]::Size
    $StartupSize = if ($PtrSize -eq 8) { 104 } else { 68 }
    $FlagsOffset = if ($PtrSize -eq 8) { 60 } else { 44 }
    $ShowOffset = if ($PtrSize -eq 8) { 64 } else { 48 }
    $StdInOffset = if ($PtrSize -eq 8) { 80 } else { 56 }
    $StdOutOffset = if ($PtrSize -eq 8) { 88 } else { 60 }
    $StdErrOffset = if ($PtrSize -eq 8) { 96 } else { 64 }
    $ProcInfoSize = if ($PtrSize -eq 8) { 24 } else { 16 }
    $Startup = [Runtime.InteropServices.Marshal]::AllocHGlobal($StartupSize)
    $ProcInfo = [Runtime.InteropServices.Marshal]::AllocHGlobal($ProcInfoSize)
    for ($Offset = 0; $Offset -lt $StartupSize; $Offset++) { [Runtime.InteropServices.Marshal]::WriteByte($Startup, $Offset, 0) }
    for ($Offset = 0; $Offset -lt $ProcInfoSize; $Offset++) { [Runtime.InteropServices.Marshal]::WriteByte($ProcInfo, $Offset, 0) }
    [Runtime.InteropServices.Marshal]::WriteInt32($Startup, 0, $StartupSize)
    [Runtime.InteropServices.Marshal]::WriteInt32($Startup, $FlagsOffset, 0x101)
    [Runtime.InteropServices.Marshal]::WriteInt16($Startup, $ShowOffset, [int16]1)
    [Runtime.InteropServices.Marshal]::WriteIntPtr($Startup, $StdInOffset, $InputHandle)
    [Runtime.InteropServices.Marshal]::WriteIntPtr($Startup, $StdOutOffset, $OutputHandle)
    [Runtime.InteropServices.Marshal]::WriteIntPtr($Startup, $StdErrOffset, $ErrorHandle)
    $CommandBuffer = [Runtime.InteropServices.Marshal]::StringToHGlobalUni("`"$Executable`" $Arguments")
    $WorkingDirectory = [IO.Path]::GetDirectoryName($Executable)
    $CreatedOk = [PangeaPortableDesktopNative]::CreateProcessW(
      $Executable, $CommandBuffer, [IntPtr]::Zero, [IntPtr]::Zero, 1,
      [uint32]0x10, [IntPtr]::Zero, $WorkingDirectory, $Startup, $ProcInfo
    )
    if ($CreatedOk -eq 0) {
      throw "Cannot start Desktop: $Executable"
    }
    $CreatedProcess = [Runtime.InteropServices.Marshal]::ReadIntPtr($ProcInfo, 0)
    $CreatedThread = [Runtime.InteropServices.Marshal]::ReadIntPtr($ProcInfo, $PtrSize)
    $CreatedPid = [Runtime.InteropServices.Marshal]::ReadInt32($ProcInfo, 2 * $PtrSize)
    try {
      $Desktop = [Diagnostics.Process]::GetProcessById($CreatedPid)
      # Retain the handle before closing CreatedProcess so PS 5.1 keeps ExitCode.
      try { $null = $Desktop.Handle } catch { Write-UpdateLog "Desktop handle unavailable after launch: pid=$CreatedPid; $($_.Exception.Message)" }
    } finally {
      if ($CreatedThread -ne [IntPtr]::Zero) { [void][PangeaPortableDesktopNative]::CloseHandle($CreatedThread) }
      if ($CreatedProcess -ne [IntPtr]::Zero) { [void][PangeaPortableDesktopNative]::CloseHandle($CreatedProcess) }
    }
    Write-UpdateLog "Desktop launch: pid=$($Desktop.Id); executable=$Executable; working-directory=$WorkingDirectory; health=$Marker; log=$LaunchLog; stdout=$LaunchLog.stdout; stderr=$LaunchLog.stderr"
    return $Desktop
  } finally {
    if ($CommandBuffer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::FreeHGlobal($CommandBuffer) }
    if ($Startup -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::FreeHGlobal($Startup) }
    if ($ProcInfo -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::FreeHGlobal($ProcInfo) }
    foreach ($StreamHandle in @($InputHandle, $OutputHandle, $ErrorHandle)) {
      if ($StreamHandle -ne [IntPtr]::Zero -and $StreamHandle -ne $InvalidHandle) {
        [void][PangeaPortableDesktopNative]::CloseHandle($StreamHandle)
      }
    }
    foreach ($Name in $SavedEnvironment.Keys) { [Environment]::SetEnvironmentVariable($Name, $SavedEnvironment[$Name], 'Process') }
  }
}

function Assert-PortableDesktopRunning {
  param($Process, [string]$Description, [string]$LaunchLog)
  $Process.Refresh()
  if (-not $Process.HasExited) { return }
  $Identity = "（PID $($Process.Id)，退出码 $($Process.ExitCode)）。"
  $Message = "$Description$Identity"
  if ($LaunchLog) {
    # Only relay the Desktop's own first error line. Other stderr can include
    # plugin output, credentials and stack traces. Never read another run's log.
    $Tail = Get-UpdateLogTail "$LaunchLog.stderr"
    $Reason = ''
    if ($Tail -cmatch '(?m)^\uFEFF?\[desktop\] candidate failed(?:[ \t]*:[ \t]*|[ \t]+)(?:Error:[ \t]*)?([^\r\n\u0085\u2028\u2029]+)') {
      $Reason = ($Matches[1] -replace '[\x00-\x1f\x7f]+',' ').Trim()
    }
    if ($Reason -and $Reason -notmatch '(?:authorization|cookie|api[-_]?key|password|passwd|token|secret|bearer|密码|密钥)[\s":=：]|://[^/\s]+@') {
      if ($Reason.Length -gt 160) { $Reason = $Reason.Substring(0,90) + '…' + $Reason.Substring($Reason.Length - 65) }
      $Message = "${Description}：$Reason$Identity"
    } else {
      $Message += "请查看启动日志：$LaunchLog.stderr"
    }
  }
  Write-UpdateLog $Message
  throw $Message
}

function Wait-PortableDesktopHealthy {
  param($Process, [string]$Marker, [string]$Version, [int]$TimeoutSeconds = 300,
    [string]$Stage = 'health-check', [int]$Percent = 92, [string]$LaunchLog = '')
  $Deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
  $LastProgress = [DateTime]::MinValue
  $Description = if ($Stage -eq 'rollback-health') { '原版本工作台' } else { '新版本工作台' }
  $HealthDetail = '尚未收到工作台就绪确认'
  while ([DateTime]::UtcNow -lt $Deadline) {
    Assert-PortableDesktopRunning $Process "${Description}启动进程已退出" $LaunchLog
    if (Test-Path -LiteralPath $Marker -PathType Leaf) {
      try {
        $Health = [IO.File]::ReadAllText($Marker, [Text.Encoding]::UTF8) | ConvertFrom-Json
        if ($Health.schema_version -eq 1 -and [int]$Health.pid -eq $Process.Id -and
            (-not $Version -or [string]$Health.version -eq $Version) -and
            ([DateTime]$Health.healthy_at).ToUniversalTime() -ge $Process.StartTime.ToUniversalTime().AddSeconds(-2)) {
          $Process.Refresh()
          if (-not $Process.HasExited) {
            Write-UpdateLog "$Description 已确认就绪：PID $($Process.Id)，版本 $($Health.version)"
            return $true
          }
        }
        $HealthDetail = '就绪标记的 PID、版本或时间与本次启动不符'
      } catch { $HealthDetail = '工作台就绪标记尚未完整写入或格式无效' }
    }
    if (([DateTime]::UtcNow - $LastProgress).TotalSeconds -ge 5) {
      $Remaining = [Math]::Max(0, [int]($Deadline - [DateTime]::UtcNow).TotalSeconds)
      Set-UpdateStage "正在等待$Description 就绪，PID $($Process.Id)，剩余 $Remaining 秒；$HealthDetail…" $Percent $Stage
      $LastProgress = [DateTime]::UtcNow
    }
    Start-Sleep -Milliseconds 250
  }
  throw "$Description 进程已启动，但 $TimeoutSeconds 秒内未确认工作台就绪（PID $($Process.Id)；$HealthDetail）。进程尚在运行，请查看启动日志。"
}

function Initialize-PortableFileIO {
  if ('PangeaPortableFileIO' -as [type]) { return }
  # PS 5.1 providers and .NET Framework path-based FileStream constructors can
  # still apply MAX_PATH, even when Windows long paths are enabled. Use Unicode
  # Win32 calls with extended paths, then wrap the native handle for streaming.
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;
public static class PangeaPortableFileIO {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  static extern uint GetFullPathNameW(string path, uint size, StringBuilder buffer, IntPtr part);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  static extern bool CreateDirectoryW(string path, IntPtr security);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  static extern uint GetFileAttributesW(string path);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  static extern bool CopyFileW(string source, string target, bool failIfExists);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  static extern bool CreateHardLinkW(string target, string source, IntPtr security);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  static extern bool MoveFileW(string source, string target);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool DeviceIoControl(SafeFileHandle handle,uint code,byte[] input,uint length,IntPtr output,uint outputLength,out uint returned,IntPtr overlap);
  [StructLayout(LayoutKind.Sequential)] struct FileInfo {
    public uint Attributes; public System.Runtime.InteropServices.ComTypes.FILETIME Created,Accessed,Written;
    public uint Volume,SizeHigh,SizeLow,Links,IndexHigh,IndexLow;
  }
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetFileInformationByHandle(SafeFileHandle handle,out FileInfo info);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint mode, uint flags, IntPtr template);

  static IOException Error(string operation, string path, int code) {
    return new IOException(operation + " failed (Win32 " + code + ", path length " + path.Length + "): " + path,
      new Win32Exception(code));
  }
  static string FullPath(string path) {
    if (String.IsNullOrWhiteSpace(path)) throw new IOException("Empty update path.");
    path = path.Replace('/', '\\');
    if (path.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) path = @"\\" + path.Substring(8);
    else if (path.StartsWith(@"\\?\", StringComparison.Ordinal)) path = path.Substring(4);
    if (path.StartsWith(@"\\.\", StringComparison.Ordinal)) throw new IOException("Device update path is not allowed.");
    string native;
    if (path.StartsWith(@"\\", StringComparison.Ordinal)) native = @"\\?\UNC\" + path.Substring(2);
    else if (path.Length >= 3 && Char.IsLetter(path[0]) && path[1] == ':' && path[2] == '\\') native = @"\\?\" + path;
    else throw new IOException("Update path must be absolute: " + path);
    // GetFullPathNameW also needs the extended prefix on non-opted-in hosts.
    // Most package paths are short. A 32K-char buffer per normalization creates
    // tens of GiB of transient allocations across a 100K-file patch.
    var buffer = new StringBuilder(Math.Min(32768,Math.Max(260,native.Length+2)));
    uint length = GetFullPathNameW(native, (uint)buffer.Capacity, buffer, IntPtr.Zero);
    if(length>=buffer.Capacity && length<32768) {
      buffer=new StringBuilder((int)length+1);
      length=GetFullPathNameW(native,(uint)buffer.Capacity,buffer,IntPtr.Zero);
    }
    if (length == 0) throw Error("Resolve path", path, Marshal.GetLastWin32Error());
    if (length >= buffer.Capacity || length>=32768) throw new PathTooLongException("Update path exceeds the Windows extended path limit.");
    string result = buffer.ToString();
    return result.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase) ? @"\\" + result.Substring(8) : result.Substring(4);
  }
  static string Extended(string path) {
    string full = FullPath(path);
    return full.StartsWith(@"\\", StringComparison.Ordinal) ? @"\\?\UNC\" + full.Substring(2) : @"\\?\" + full;
  }
  public static string Child(string root, string relative) {
    if (String.IsNullOrEmpty(relative)) throw new IOException("Unsafe empty package path.");
    relative = relative.Replace('/', '\\');
    foreach (string part in relative.Split('\\')) {
      if (part.Length == 0 || part == "." || part == ".." || part.EndsWith(".") || part.EndsWith(" ") ||
          part.IndexOfAny(new char[] { ':', '\0', '<', '>', '"', '|', '?', '*' }) >= 0)
        throw new IOException("Unsafe package path: " + relative);
    }
    // Validate components before concatenation: no provider expansion, drive
    // paths, traversal, alternate streams or normalization outside this root.
    return FullPath(root).TrimEnd('\\') + "\\" + relative;
  }
  static string Parent(string full) {
    int index = full.LastIndexOf('\\');
    if (index < 0) throw new IOException("Update path has no parent: " + full);
    return full.Substring(0, index);
  }
  static void EnsureExtendedDirectory(string path) {
    uint attributes = GetFileAttributesW(path);
    if (attributes != UInt32.MaxValue) {
      if ((attributes & 16) == 0 || (attributes & 0x400) != 0) throw new IOException("Update directory is a file or reparse point: " + path);
      return;
    }
    int code = Marshal.GetLastWin32Error();
    if (code != 2 && code != 3) throw Error("Inspect directory", path, code);
    // Do not recurse above a drive root or UNC share when either is unavailable.
    int rootEnd = path.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)
      ? path.IndexOf('\\', path.IndexOf('\\', 8) + 1) : 6;
    if (rootEnd < 0 || path.Length <= rootEnd + 1) throw Error("Find volume or share", path, code);
    string parent = Parent(path);
    if (parent.EndsWith(":")) parent += "\\";
    EnsureExtendedDirectory(parent);
    if (!CreateDirectoryW(path, IntPtr.Zero)) {
      code = Marshal.GetLastWin32Error();
      attributes = GetFileAttributesW(path);
      if (code != 183 || attributes == UInt32.MaxValue || (attributes & 16) == 0)
        throw Error("Create directory", path, code);
    }
  }
  public static void EnsureDirectory(string path) { EnsureExtendedDirectory(Extended(path)); }
  public static void ReserveDirectory(string path) {
    if (!CreateDirectoryW(Extended(path), IntPtr.Zero)) throw Error("Reserve version slot", path, Marshal.GetLastWin32Error());
  }
  public static string CreateWorkspace(string parent) {
    // Reserve a short, readable name atomically. Never reuse an old backup or
    // another updater's directory, including one left behind after a crash.
    for (int number = 1; number <= 9999; number++) {
      string path = Child(parent, "p-up-" + number);
      if (CreateDirectoryW(Extended(path), IntPtr.Zero)) return path;
      int code = Marshal.GetLastWin32Error();
      if (code != 183 && code != 80) throw Error("Reserve update directory", path, code);
    }
    throw new IOException("No unused portable update directory is available.");
  }
  public static bool IsFile(string path) {
    string full = Extended(path);
    uint attributes = GetFileAttributesW(full);
    if (attributes != UInt32.MaxValue) return (attributes & 16) == 0;
    int code = Marshal.GetLastWin32Error();
    if (code == 2 || code == 3) return false;
    throw Error("Inspect file", path, code);
  }
  public static void Copy(string source, string target) {
    string destination = Extended(target);
    EnsureExtendedDirectory(Parent(destination));
    if (!CopyFileW(Extended(source), destination, true)) throw Error("Copy file", target, Marshal.GetLastWin32Error());
  }
  public static uint Attributes(string path) {
    uint result=GetFileAttributesW(Extended(path));
    if(result==UInt32.MaxValue) {
      int code=Marshal.GetLastWin32Error();
      if(code==2 || code==3) return result;
      throw Error("Inspect path",path,code);
    }
    return result;
  }
  public static string DirectoryIdentity(string path, bool followLink) {
    using(var handle=CreateFileW(Extended(path),0,7,IntPtr.Zero,3,followLink ? 0x02000000u : 0x02200000u,IntPtr.Zero)) {
      if(handle.IsInvalid) throw Error("Open directory identity",path,Marshal.GetLastWin32Error());
      FileInfo info;
      if(!GetFileInformationByHandle(handle,out info)) throw Error("Read directory identity",path,Marshal.GetLastWin32Error());
      if((info.Attributes&16)==0 || (!followLink && (info.Attributes&0x400)!=0)) throw new IOException("Expected real directory: "+path);
      return info.Volume.ToString("x8")+"-"+info.IndexHigh.ToString("x8")+info.IndexLow.ToString("x8");
    }
  }
  public static void MoveDirectory(string source,string target) {
    if(!MoveFileW(Extended(source),Extended(target))) throw Error("Move user directory",source,Marshal.GetLastWin32Error());
  }
  public static void NewJunction(string path,string target) {
    string destination=Extended(path);
    if(!CreateDirectoryW(destination,IntPtr.Zero)) throw Error("Reserve junction",path,Marshal.GetLastWin32Error());
    string substitute=@"\??\"+FullPath(target);
    byte[] sub=Encoding.Unicode.GetBytes(substitute), print=Encoding.Unicode.GetBytes(FullPath(target));
    byte[] buffer=new byte[16+sub.Length+2+print.Length+2];
    Array.Copy(BitConverter.GetBytes(0xA0000003u),0,buffer,0,4);
    Array.Copy(BitConverter.GetBytes((ushort)(buffer.Length-8)),0,buffer,4,2);
    Array.Copy(BitConverter.GetBytes((ushort)sub.Length),0,buffer,10,2);
    Array.Copy(BitConverter.GetBytes((ushort)(sub.Length+2)),0,buffer,12,2);
    Array.Copy(BitConverter.GetBytes((ushort)print.Length),0,buffer,14,2);
    Array.Copy(sub,0,buffer,16,sub.Length); Array.Copy(print,0,buffer,18+sub.Length,print.Length);
    using(var handle=CreateFileW(destination,0x40000000,0,IntPtr.Zero,3,0x02200000,IntPtr.Zero)) {
      if(handle.IsInvalid) throw Error("Open junction",path,Marshal.GetLastWin32Error());
      uint returned;
      if(!DeviceIoControl(handle,0x000900A4,buffer,(uint)buffer.Length,IntPtr.Zero,0,out returned,IntPtr.Zero))
        throw Error("Create junction",path,Marshal.GetLastWin32Error());
    }
  }
  public static void AssertNoReparse(string path) {
    string current=FullPath(path);
    while(current.Length>3) {
      uint attributes=Attributes(current);
      if(attributes!=UInt32.MaxValue && (attributes&0x400)!=0) throw new IOException("Package path contains a reparse point: "+current);
      current=Parent(current);
    }
  }
  public sealed class ReuseSession : IDisposable {
    readonly Dictionary<string,SafeFileHandle> directories = new Dictionary<string,SafeFileHandle>(StringComparer.OrdinalIgnoreCase);
    bool disposed;
    void PinDirectory(string path,bool create) {
      string full=FullPath(path);
      if(directories.ContainsKey(full)) {
        FileInfo current;
        if(!GetFileInformationByHandle(directories[full],out current)) throw Error("Recheck pinned directory",full,Marshal.GetLastWin32Error());
        if((current.Attributes&0x410)!=0x10) throw new IOException("Pinned package directory became a reparse point: "+full);
        return;
      }
      int rootLength=full.StartsWith(@"\\",StringComparison.Ordinal) ? full.IndexOf('\\',full.IndexOf('\\',2)+1) : 3;
      if(rootLength<0 || full.TrimEnd('\\').Length<=rootLength) return;
      string parent=Parent(full);
      if(parent.Length==2 && parent[1]==':') parent+="\\";
      PinDirectory(parent,create);
      if(create) EnsureDirectory(full);
      // Read access is intentional: a zero-access handle does not enforce the
      // sharing restriction on Windows. Pin each directory against replacement.
      var handle=CreateFileW(Extended(full),0x80000000u,create ? 3u : 1u,IntPtr.Zero,3,0x02200000u,IntPtr.Zero);
      try {
        if(handle.IsInvalid) throw Error("Pin package directory",full,Marshal.GetLastWin32Error());
        FileInfo info;
        if(!GetFileInformationByHandle(handle,out info)) throw Error("Inspect pinned directory",full,Marshal.GetLastWin32Error());
        if((info.Attributes&0x410)!=0x10) throw new IOException("Package parent is not a real directory: "+full);
        directories.Add(full,handle);
      } catch { handle.Dispose(); throw; }
    }
    public void PinExistingParent(string path) { PinDirectory(Parent(FullPath(path)),false); }
    public bool Reuse(string source,string target,long size,string hash,string relative) {
      if(disposed) throw new ObjectDisposedException("ReuseSession");
      lock(directories) {
        PinDirectory(Parent(FullPath(source)),false);
        PinDirectory(Parent(FullPath(target)),true);
      }
      return ReuseVerifiedCore(source,target,size,hash,relative);
    }
    public int ReuseBatch(string baseRoot,string destination,string[] paths,long[] sizes,string[] hashes,bool copyOnly) {
      if(disposed) throw new ObjectDisposedException("ReuseSession");
      if(paths.Length!=sizes.Length || paths.Length!=hashes.Length) throw new IOException("Invalid reuse batch lengths.");
      int linked=0;
      var options=new System.Threading.Tasks.ParallelOptions(); options.MaxDegreeOfParallelism=3;
      try {
        System.Threading.Tasks.Parallel.For(0,paths.Length,options,delegate(int index) {
          string source=Child(baseRoot,paths[index]), target=Child(destination,paths[index]);
          try {
            if(!IsFile(source)) throw new IOException("Base package is missing unchanged file: "+paths[index]+"（安装目录缺少未变更的出厂文件，无法使用增量补丁升级，请下载或导入完整安装包升级）");
          } catch(IOException reason) {
            throw new IOException("PATCH_BASE_UNAVAILABLE: "+paths[index]+": "+reason.Message,reason);
          }
          if(copyOnly) {
            try { Copy(source,target); Verify(target,sizes[index],hashes[index],paths[index]); }
            catch(IOException failure) {
              // A full ZIP cannot fix an unwritable destination or exhausted disk.
              try { Verify(source,sizes[index],hashes[index],paths[index]); }
              catch(Exception reason) { throw new IOException("PATCH_BASE_UNAVAILABLE: "+paths[index]+": "+reason.Message,failure); }
              throw;
            }
          }
          else if(Reuse(source,target,sizes[index],hashes[index],paths[index])) System.Threading.Interlocked.Increment(ref linked);
        });
      } catch(AggregateException failure) {
        var messages=new List<string>();
        foreach(var error in failure.Flatten().InnerExceptions) messages.Add(error.Message);
        throw new IOException("Patch batch failed: "+String.Join("; ",messages.ToArray()),failure);
      }
      return linked;
    }
    public void Dispose() {
      if(disposed) return;
      disposed=true;
      foreach(var handle in directories.Values) handle.Dispose();
      directories.Clear();
    }
  }
  public static ReuseSession BeginReuse() { return new ReuseSession(); }
  public static bool ReuseVerified(string source,string target,long size,string hash,string relative) {
    AssertNoReparse(source);
    AssertNoReparse(target);
    return ReuseVerifiedCore(source,target,size,hash,relative);
  }
  static bool ReuseVerifiedCore(string source,string target,long size,string hash,string relative) {
    // This handle denies concurrent writes/deletion while verification and link
    // creation bind the candidate to the exact bytes just checked.
    using(var input=Open(source,false)) {
      if(input.Length!=size) throw new IOException("Patched file size mismatch: "+relative+"（安装目录中的出厂文件已被修改，无法使用增量补丁升级，请下载或导入完整安装包升级）");
      using(var sha=SHA256.Create()) {
        string actual=BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
        if(actual!=hash) throw new IOException("Patched file hash mismatch: "+relative+"（安装目录中的出厂文件已被修改，无法使用增量补丁升级，请下载或导入完整安装包升级）");
      }
      string destination=Extended(target);
      EnsureExtendedDirectory(Parent(destination));
      if(CreateHardLinkW(destination,Extended(source),IntPtr.Zero)) return true;
      int error=Marshal.GetLastWin32Error();
      // Only unsupported links/cross-volume/link-count exhaustion can fall back.
      // Existing destinations and access failures remain fatal, never overwrite.
      if(error!=1 && error!=17 && error!=50 && error!=1142) throw Error("Create hard link",target,error);
      Copy(source,target);
      Verify(target,size,hash,relative);
      return false;
    }
  }
  public static FileStream Open(string path, bool write) {
    string full = Extended(path);
    if (write) EnsureExtendedDirectory(Parent(full));
    SafeFileHandle handle = CreateFileW(full, write ? 0x40000000u : 0x80000000u,
      write ? 0u : 1u, IntPtr.Zero, write ? 1u : 3u, 0x08200000u, IntPtr.Zero);
    if (handle.IsInvalid) {
      int code = Marshal.GetLastWin32Error(); handle.Dispose();
      throw Error(write ? "Create file" : "Read file", path, code);
    }
    try {
      FileInfo info;
      if(!GetFileInformationByHandle(handle,out info)) throw Error("Inspect opened file",path,Marshal.GetLastWin32Error());
      if((info.Attributes&0x410)!=0) throw new IOException("Package file is a directory or reparse point: "+path);
      return new FileStream(handle, write ? FileAccess.Write : FileAccess.Read, 65536, false);
    }
    catch { handle.Dispose(); throw; }
  }
  public static void Verify(string path, long size, string hash, string relative) {
    using (FileStream input = Open(path, false)) {
      if (input.Length != size) throw new IOException("Patched file size mismatch: " + relative + "（安装目录中的出厂文件已被修改，无法使用增量补丁升级，请下载或导入完整安装包升级）");
      using (SHA256 sha = SHA256.Create()) {
        string actual = BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
        if (!String.Equals(actual, hash, StringComparison.Ordinal)) throw new IOException("Patched file hash mismatch: " + relative + "（安装目录中的出厂文件已被修改，无法使用增量补丁升级，请下载或导入完整安装包升级）");
      }
    }
  }
}
public sealed class PangeaPortableEntry {
  public string Path, Kind, Hash; public long Length;
}
public static class PangeaPortableTree {
  [StructLayout(LayoutKind.Sequential)] struct FileTime { public uint Low, High; }
  [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct FindData {
    public uint Attributes; public FileTime Created, Accessed, Written;
    public uint SizeHigh, SizeLow, Reserved0, Reserved1;
    [MarshalAs(UnmanagedType.ByValTStr,SizeConst=260)] public string Name;
    [MarshalAs(UnmanagedType.ByValTStr,SizeConst=14)] public string Alternate;
  }
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true,SetLastError=true)] static extern IntPtr FindFirstFileW(string pattern,out FindData data);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true,SetLastError=true)] static extern bool FindNextFileW(IntPtr handle,out FindData data);
  [DllImport("kernel32.dll")] static extern bool FindClose(IntPtr handle);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true,SetLastError=true)] static extern uint GetFileAttributesW(string path);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true,SetLastError=true)] static extern SafeFileHandle CreateFileW(string path,uint access,uint share,IntPtr security,uint mode,uint flags,IntPtr template);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool DeviceIoControl(SafeFileHandle handle,uint code,IntPtr input,uint inputLength,byte[] output,uint outputLength,out uint returned,IntPtr overlap);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true,SetLastError=true)] static extern bool GetDiskFreeSpaceExW(string directory,out ulong available,out ulong total,out ulong free);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true,SetLastError=true)] static extern bool GetDiskFreeSpaceW(string root,out uint sectors,out uint bytes,out uint free,out uint total);
  static string Native(string path) {
    return path.StartsWith(@"\\?\",StringComparison.Ordinal) ? path : path.StartsWith(@"\\",StringComparison.Ordinal) ? @"\\?\UNC\"+path.Substring(2) : @"\\?\"+path;
  }
  static IOException Error(string action,string path) { return new IOException(action+": "+path,new Win32Exception(Marshal.GetLastWin32Error())); }
  static string Hex(byte[] bytes) { return BitConverter.ToString(bytes).Replace("-","").ToLowerInvariant(); }
  public static long AvailableBytes(string directory) {
    ulong available,total,free;
    if(!GetDiskFreeSpaceExW(Native(directory),out available,out total,out free)) throw Error("Cannot inspect available installation space",directory);
    return available>long.MaxValue ? long.MaxValue : (long)available;
  }
  public static long AllocationUnit(string directory) {
    uint sectors,bytes,free,total;
    if(!GetDiskFreeSpaceW(System.IO.Path.GetPathRoot(directory),out sectors,out bytes,out free,out total)) throw Error("Cannot inspect installation allocation unit",directory);
    return Math.Max(4096L,checked((long)sectors*bytes));
  }
  static string LinkHash(string path) {
    using(var handle=CreateFileW(Native(path),0,7,IntPtr.Zero,3,0x02200000,IntPtr.Zero)) {
      if(handle.IsInvalid) throw Error("Cannot inspect user-data link",path);
      byte[] buffer=new byte[16384]; uint length;
      if(!DeviceIoControl(handle,0x000900A8,IntPtr.Zero,0,buffer,(uint)buffer.Length,out length,IntPtr.Zero)) throw Error("Cannot read user-data link",path);
      using(var sha=SHA256.Create()) return Hex(sha.ComputeHash(buffer,0,(int)length));
    }
  }
  static void Walk(string root,string relative,bool hashes,System.Collections.Generic.List<PangeaPortableEntry> entries,int depth,bool skipUserData) {
    if(depth>1024 || entries.Count>1000000) throw new IOException("Installation inventory exceeds safe traversal limits; original data is retained.");
    string directory=relative.Length==0 ? root : PangeaPortableFileIO.Child(root,relative);
    FindData data; IntPtr search=FindFirstFileW(Native(directory.TrimEnd('\\')+"\\*"),out data);
    if(search==new IntPtr(-1)) {
      if(Marshal.GetLastWin32Error()==2) return;
      throw Error("Cannot enumerate installation data",directory);
    }
    try {
      do {
        if(data.Name=="." || data.Name=="..") continue;
        string child=relative.Length==0 ? data.Name : relative+"/"+data.Name;
        string path=PangeaPortableFileIO.Child(root,child);
        bool link=(data.Attributes&0x400)!=0, folder=(data.Attributes&16)!=0;
        var entry=new PangeaPortableEntry {Path=child,Kind=link ? (folder ? "link-directory" : "link-file") : (folder ? "directory" : "file"),Length=folder ? 0 : checked(((long)data.SizeHigh<<32)+data.SizeLow),Hash=""};
        if(link) { entry.Length=0; if(hashes) entry.Hash=LinkHash(path); }
        else if(!folder && hashes) {
          using(var stream=PangeaPortableFileIO.Open(path,false)) {
            entry.Length=stream.Length;
            using(var sha=SHA256.Create()) entry.Hash=Hex(sha.ComputeHash(stream));
          }
        }
        entries.Add(entry);
        if(folder && !link && !(skipUserData && relative.Length==0 && (data.Name.Equals("launch-root",StringComparison.OrdinalIgnoreCase) || data.Name.Equals("local-skills",StringComparison.OrdinalIgnoreCase)))) Walk(root,child,hashes,entries,depth+1,skipUserData);
      } while(FindNextFileW(search,out data));
      if(Marshal.GetLastWin32Error()!=18) throw Error("Cannot finish installation inventory",directory);
    } finally { FindClose(search); }
  }
  public static PangeaPortableEntry[] Inventory(string root,bool hashes) { return Inventory(root,hashes,false); }
  public static PangeaPortableEntry[] Inventory(string root,bool hashes,bool skipUserData) {
    uint attributes=GetFileAttributesW(Native(root));
    if(attributes==UInt32.MaxValue) throw Error("Cannot inspect installation data",root);
    if((attributes&16)==0 || (attributes&0x400)!=0) throw new IOException("Data root must be a real directory, not a link: "+root);
    var entries=new System.Collections.Generic.List<PangeaPortableEntry>();
    Walk(root,"",hashes,entries,0,skipUserData);
    entries.Sort(delegate(PangeaPortableEntry a,PangeaPortableEntry b) {return StringComparer.OrdinalIgnoreCase.Compare(a.Path,b.Path);});
    return entries.ToArray();
  }
  public static string Fingerprint(string root) {
    using(var sha=SHA256.Create()) {
      foreach(var entry in Inventory(root,true)) {
        byte[] data=Encoding.UTF8.GetBytes(entry.Kind+"\0"+entry.Path+"\0"+entry.Length+"\0"+entry.Hash+"\n");
        sha.TransformBlock(data,0,data.Length,data,0);
      }
      sha.TransformFinalBlock(new byte[0],0,0); return Hex(sha.Hash);
    }
  }
}
'@
}

function Expand-VerifiedArchive {
  param([string]$Archive, [string]$Destination)
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  Initialize-PortableFileIO
  [PangeaPortableFileIO]::EnsureDirectory($Destination)
  $Zip = [System.IO.Compression.ZipFile]::OpenRead($Archive)
  try {
    $Total=@($Zip.Entries | Where-Object { -not [string]::IsNullOrEmpty($_.Name) }).Count
    $Completed=0; $LastProgress=[DateTime]::UtcNow
    foreach ($Entry in $Zip.Entries) {
      $Relative = $Entry.FullName.TrimEnd([char[]]@('/', '\'))
      $Target = [PangeaPortableFileIO]::Child($Destination, $Relative)
      if ([string]::IsNullOrEmpty($Entry.Name)) {
        [PangeaPortableFileIO]::EnsureDirectory($Target)
        continue
      }
      Write-ZipEntryFile $Entry $Target
      $Completed++
      if (($Completed % 100 -eq 0) -or $Completed -eq $Total -or ([DateTime]::UtcNow-$LastProgress).TotalSeconds -ge 2) {
        Set-UpdateStage "正在解压新版本：$Completed / $Total 个文件" (42+[int](24*$Completed/[Math]::Max(1,$Total))) 'extract' $Completed $Total
        $LastProgress=[DateTime]::UtcNow
      }
    }
  } finally {
    $Zip.Dispose()
  }
}

function Get-ZipEntry {
  param($Zip, [string]$Path)
  $Normalized = $Path.Replace('\', '/')
  foreach ($Entry in $Zip.Entries) {
    if ($Entry.FullName.Replace('\', '/') -ieq $Normalized) { return $Entry }
  }
  return $null
}

function Read-ZipEntryText {
  param($Zip, [string]$Path)
  $Entry = Get-ZipEntry $Zip $Path
  if ($null -eq $Entry) { throw "Patch entry is missing: $Path" }
  $Reader = [System.IO.StreamReader]::new($Entry.Open(), [System.Text.Encoding]::UTF8, $true)
  try { return $Reader.ReadToEnd() } finally { $Reader.Dispose() }
}

function Extract-ZipEntry {
  param($Zip, [string]$Path, [string]$Destination)
  $Entry = Get-ZipEntry $Zip $Path
  if ($null -eq $Entry) { throw "Patch entry is missing: $Path" }
  Write-ZipEntryFile $Entry $Destination
}

function Write-ZipEntryFile {
  param($Entry, [string]$Destination)
  Initialize-PortableFileIO
  $ZipInput = $Entry.Open()
  try {
    $Output = [PangeaPortableFileIO]::Open($Destination, $true)
    try { $ZipInput.CopyTo($Output) } finally { $Output.Dispose() }
  } finally { $ZipInput.Dispose() }
}

function Apply-VerifiedPatch {
  param([string]$Archive, [string]$BaseRoot, [string]$Destination)
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  Initialize-PortableFileIO
  $Zip = [System.IO.Compression.ZipFile]::OpenRead($Archive)
  $Reuse=[PangeaPortableFileIO]::BeginReuse()
  try {
    $Patch = Read-ZipEntryText $Zip 'pangea-patch-manifest.json' | ConvertFrom-Json
    if ($Patch.schema_version -ne 1 -or [string]$Patch.product -ne 'PANGEA Desktop') { throw 'Patch manifest is invalid.' }
    if ([string]$Patch.from_version -ne $ExpectedBaseVersion -or [string]$Patch.to_version -ne $ExpectedVersion) {
      throw 'Patch versions do not match the requested update.'
    }
    $TargetManifestText = Read-ZipEntryText $Zip 'target/resources/update/pangea-package-manifest.json'
    $TargetManifest = $TargetManifestText | ConvertFrom-Json
    if ([string]$TargetManifest.version -ne $ExpectedVersion) { throw 'Patch target manifest version is invalid.' }
    if ([string]$TargetManifest.channel -ne [string]$Plan.package_channel) { throw 'Patch target manifest channel is invalid.' }

    Write-UpdateLog "indexing $($TargetManifest.files.Count) target files and $($Patch.files.Count) patch files"
    $TargetFiles = @{}
    foreach ($File in $TargetManifest.files) { $TargetFiles[([string]$File.path).ToLowerInvariant()] = $File }
    $Payload = @{}
    foreach ($File in $Patch.files) {
      $Payload[([string]$File.path).ToLowerInvariant()] = $File
      $Target = $TargetFiles[([string]$File.path).ToLowerInvariant()]
      if ($null -eq $Target -or [long]$Target.size -ne [long]$File.size -or ([string]$Target.sha256) -ne ([string]$File.sha256)) {
        throw "Patch file does not match target manifest: $($File.path)"
      }
      $Entry = Get-ZipEntry $Zip ("payload/" + [string]$File.path)
      if ($null -eq $Entry) { throw "Patch payload is missing: $($File.path)" }
    }

    [PangeaPortableFileIO]::EnsureDirectory($Destination)
    $Completed = 0; $Linked=0; $Copied=0; $LastProgress=[DateTime]::UtcNow
    # Bounded batches keep progress observable and cap in-flight filesystem work.
    # An external editor may change old files in place. Never share file objects across versions.
    $CopyOnly=$true
    $PendingPaths=[Collections.Generic.List[string]]::new()
    $PendingSizes=[Collections.Generic.List[long]]::new()
    $PendingHashes=[Collections.Generic.List[string]]::new()
    foreach ($File in $TargetManifest.files) {
      $Relative = [string]$File.path
      $Key = $Relative.ToLowerInvariant()
      if ($Key.Replace('\','/').Split('/')[0] -in @('launch-root','local-skills')) { throw "Package manifest includes reserved user-data root: $Relative" }
      if ($Payload.ContainsKey($Key)) {
        $TargetPath = [PangeaPortableFileIO]::Child($Destination, $Relative)
        Extract-ZipEntry $Zip ("payload/" + $Relative) $TargetPath
        [PangeaPortableFileIO]::Verify($TargetPath, [long]$File.size, [string]$File.sha256, $Relative)
        $Completed++
      } else {
        $PendingPaths.Add($Relative); $PendingSizes.Add([long]$File.size); $PendingHashes.Add([string]$File.sha256)
      }
      if ($PendingPaths.Count -ge 512) {
        $BatchLinked=$Reuse.ReuseBatch($BaseRoot,$Destination,$PendingPaths.ToArray(),$PendingSizes.ToArray(),$PendingHashes.ToArray(),$CopyOnly)
        $Linked+=$BatchLinked; $Copied+=$PendingPaths.Count-$BatchLinked; $Completed+=$PendingPaths.Count
        $PendingPaths.Clear();$PendingSizes.Clear();$PendingHashes.Clear()
      }
      if ($Completed -gt 0 -and (($Completed % 512 -eq 0 -and $PendingPaths.Count -eq 0) -or ([DateTime]::UtcNow-$LastProgress).TotalSeconds -ge 2)) {
        Set-UpdateStage "正在重建并校验补丁：$Completed / $($TargetManifest.files.Count) 个文件" (42 + [int](24 * $Completed / $TargetManifest.files.Count)) 'rebuild' $Completed $TargetManifest.files.Count
        $LastProgress=[DateTime]::UtcNow
      }
    }
    if ($PendingPaths.Count) {
      $BatchLinked=$Reuse.ReuseBatch($BaseRoot,$Destination,$PendingPaths.ToArray(),$PendingSizes.ToArray(),$PendingHashes.ToArray(),$CopyOnly)
      $Linked+=$BatchLinked; $Copied+=$PendingPaths.Count-$BatchLinked; $Completed+=$PendingPaths.Count
    }
    Set-UpdateStage "补丁已重建并逐文件校验：$Completed / $($TargetManifest.files.Count) 个文件" 66 'rebuild' $Completed $TargetManifest.files.Count
    Write-UpdateLog "patch reconstruction: linked=$Linked; copied=$Copied; payload=$($Payload.Count)"
    Extract-ZipEntry $Zip 'target/resources/update/pangea-package-manifest.json' (Join-Path $Destination 'resources\update\pangea-package-manifest.json')
    Extract-ZipEntry $Zip 'target/resources/update/pangea-package-manifest.json.sig' (Join-Path $Destination 'resources\update\pangea-package-manifest.json.sig')
  } finally { $Reuse.Dispose(); $Zip.Dispose() }
}

function Initialize-PortableTransactionPaths {
  if ('PangeaTransactionPaths' -as [type]) { return }
  Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class PangeaTransactionPaths {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint mode, uint flags, IntPtr template);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, uint size, uint flags);
  public static string Parent(string path) {
    if (Path.DirectorySeparatorChar != '\\') return Path.GetFullPath(path);
    using (var handle=CreateFileW(path, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
      if (handle.IsInvalid) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "Cannot canonicalize installation parent");
      var result=new StringBuilder(32768);
      uint length=GetFinalPathNameByHandleW(handle, result, (uint)result.Capacity, 0);
      if (length==0 || length>=result.Capacity) throw new IOException("Cannot canonicalize installation parent");
      string value=result.ToString();
      if (value.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) return @"\\"+value.Substring(8);
      return value.StartsWith(@"\\?\", StringComparison.OrdinalIgnoreCase) ? value.Substring(4) : value;
    }
  }
}
'@
}

function Assert-PortableTransactionPath {
  param([string]$Path)
  # Recovery never follows links in a mutable transaction path or its parents.
  $Cursor = [IO.Path]::GetFullPath($Path)
  while ($Cursor) {
    $Item=$null
    try { $Item=Get-Item -LiteralPath $Cursor -Force -ErrorAction Stop }
    catch [System.Management.Automation.ItemNotFoundException] { }
    if ($Item) {
      if ($Item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Recovery refuses a linked path: $Cursor"
      }
    }
    $Parent = [IO.Path]::GetDirectoryName($Cursor)
    if (-not $Parent -or $Parent -eq $Cursor) { break }
    $Cursor = $Parent
  }
}

function Get-PortableTransactionContext {
  param([string]$Root)
  Initialize-PortableTransactionPaths
  $Full = [IO.Path]::GetFullPath($Root).TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)
  $Parent = [IO.Path]::GetDirectoryName($Full)
  if (-not $Parent -or -not [IO.Directory]::Exists($Parent)) { throw 'The installation must have an existing non-root parent directory.' }
  $Parent = [PangeaTransactionPaths]::Parent($Parent)
  $Canonical = Join-Path $Parent ([IO.Path]::GetFileName($Full))
  Assert-PortableTransactionPath $Canonical
  $Hasher = [Security.Cryptography.SHA256]::Create()
  try { $Key = ([BitConverter]::ToString($Hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($Canonical.ToLowerInvariant())))).Replace('-', '').ToLowerInvariant() }
  finally { $Hasher.Dispose() }
  $Prefix = Join-Path $Parent ".pangea-update-$Key"
  return [pscustomobject]@{ InstallRoot=$Canonical; Parent=$Parent; Journal="$Prefix.json"; LockPath="$Prefix.lock" }
}

function Enter-PortableUpdateLock {
  param($Context)
  Assert-PortableTransactionPath $Context.LockPath
  try {
    # A persistent file is intentional: deleting it after release could let two
    # different file objects protect the same install. Process death releases it.
    return [IO.File]::Open($Context.LockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
  } catch { throw "另一个升级或恢复进程正在使用此安装目录，或互斥文件不可写：$($Context.InstallRoot)。$($_.Exception.Message)" }
}

function Get-PortableTransactionOwner {
  if ([IO.Path]::DirectorySeparatorChar -eq '\') { return [Security.Principal.WindowsIdentity]::GetCurrent().User.Value }
  return [Environment]::UserName
}

function Get-PortableTransactionWorkerIdentity {
  $Process=[Diagnostics.Process]::GetCurrentProcess()
  try { return [pscustomobject]@{ pid=$Process.Id; started_at=$Process.StartTime.ToUniversalTime().ToString('o') } }
  finally { $Process.Dispose() }
}

function Write-PortableTransactionJson {
  param([string]$Path, $Value)
  Assert-PortableTransactionPath $Path
  $Temporary = "$Path.$([guid]::NewGuid().ToString('N')).tmp"
  $Stream = $null
  try {
    $Stream = New-Object IO.FileStream($Temporary, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::WriteThrough)
    $Bytes = [Text.Encoding]::UTF8.GetBytes(($Value | ConvertTo-Json -Depth 12))
    $Stream.Write($Bytes, 0, $Bytes.Length)
    $Stream.Flush($true); $Stream.Dispose(); $Stream=$null
    if ([IO.File]::Exists($Path)) { [IO.File]::Replace($Temporary, $Path, [NullString]::Value) }
    else { [IO.File]::Move($Temporary, $Path) }
  } finally {
    if ($Stream) { $Stream.Dispose() }
    if ([IO.File]::Exists($Temporary)) { [IO.File]::Delete($Temporary) }
  }
}

function Get-PortableRootIdentity {
  param([string]$Root)
  Assert-PortableTransactionPath $Root
  $Relative = 'resources/pangea-manifest.json'
  $Path = Join-Path $Root $Relative
  Assert-PortableTransactionPath $Path
  if (-not [IO.File]::Exists($Path)) { throw "Installation identity is missing: $Path" }
  $Manifest = [IO.File]::ReadAllText($Path) | ConvertFrom-Json
  if ([string]$Manifest.product.version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') { throw "Invalid installation version: $Path" }
  return [pscustomobject]@{ relative_path=$Relative; version=[string]$Manifest.product.version; sha256=(Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
}

function Test-PortableRootIdentity {
  param([string]$Root, $Identity)
  if (-not $Identity -or -not [IO.Directory]::Exists($Root)) { return $false }
  if ([string]$Identity.relative_path -ne 'resources/pangea-manifest.json' -or [string]$Identity.sha256 -notmatch '^[a-f0-9]{64}$') { throw 'Invalid transaction installation identity.' }
  $Actual = Get-PortableRootIdentity $Root
  return $Actual.version -eq [string]$Identity.version -and $Actual.sha256 -eq [string]$Identity.sha256
}

function Assert-PortableUpgradeSourceVersion {
  param([string]$Root, [string]$PackageKind, [string]$ExpectedBase)
  # Keep in sync with build/portable-update-policy.json; the signed helper is a
  # standalone file and cannot trust a separate policy file supplied at runtime.
  $MinimumSourceVersion = '3.0.30'
  $Identity = Get-PortableRootIdentity $Root
  if ($Identity.version -notmatch '^(\d+\.\d+\.\d+)(?:-[0-9A-Za-z.-]+)?$' -or [version]$Matches[1] -lt [version]$MinimumSourceVersion) {
    throw "当前版本 $($Identity.version) 低于最低可升级版本 $MinimumSourceVersion。请使用完整安装包迁移。"
  }
  if ($PackageKind -eq 'patch' -and ($ExpectedBase -ne $Identity.version)) { throw "Installed version $($Identity.version) does not match patch base $ExpectedBase." }
  return $Identity
}

function Get-PortableStartupHealthTimeout {
  param($UpdatePlan)
  if (-not $UpdatePlan.PSObject.Properties['startup_health_timeout_seconds']) { return 300 }
  $Value=[string]$UpdatePlan.startup_health_timeout_seconds
  if ($Value -notmatch '^\d{2,3}$' -or [int]$Value -lt 30 -or [int]$Value -gt 600) { throw 'startup_health_timeout_seconds must be an integer from 30 through 600.' }
  return [int]$Value
}

function New-PortableUpdateTransaction {
  param($Context, [string]$Workspace, $BaseIdentity, [string]$TargetVersion, [string]$OriginalPlan, [string]$UserDataRoot)
  $WorkerIdentity=Get-PortableTransactionWorkerIdentity
  $Transaction = [pscustomobject]@{
    schema_version=1; id=[guid]::NewGuid().ToString('N'); owner=(Get-PortableTransactionOwner)
    install_root=$Context.InstallRoot; workspace=[IO.Path]::GetFullPath($Workspace)
    plan_path=[IO.Path]::GetFullPath($OriginalPlan); user_data_root=[IO.Path]::GetFullPath($UserDataRoot)
    base_version=$BaseIdentity.version; target_version=$TargetVersion; base_identity=$BaseIdentity; target_identity=$null
    state='preparing'; profile_snapshot_ready=$false; new_version_started=$false
    worker_pid=$WorkerIdentity.pid; worker_started_at=$WorkerIdentity.started_at
    updated_at=[DateTime]::UtcNow.ToString('o')
  }
  Assert-PortableTransactionPath $Workspace
  if ([IO.Path]::GetDirectoryName($Transaction.workspace) -ine $Context.Parent -or [IO.Path]::GetFileName($Transaction.workspace) -notmatch '^p-up-[1-9][0-9]*$') { throw 'Unsafe transaction workspace.' }
  Write-PortableTransactionJson (Join-Path $Workspace '.pangea-update-owner.json') @{ schema_version=1; id=$Transaction.id; install_root=$Context.InstallRoot; owner=$Transaction.owner }
  Write-PortableTransactionJson $Context.Journal $Transaction
  return $Transaction
}

function Set-PortableTransactionState {
  param($Context, $Transaction, [string]$State)
  $Transaction.state=$State; $Transaction.updated_at=[DateTime]::UtcNow.ToString('o')
  Write-PortableTransactionJson $Context.Journal $Transaction
}

function Read-PortableUpdateTransaction {
  param($Context, [string]$UserDataRoot, [switch]$ForNewUpgrade)
  Assert-PortableTransactionPath $Context.Journal
  if (-not [IO.File]::Exists($Context.Journal)) { return $null }
  $Transaction = [IO.File]::ReadAllText($Context.Journal) | ConvertFrom-Json
  if ($Transaction.schema_version -ne 1 -or $Transaction.id -notmatch '^[a-f0-9]{32}$' -or
      [string]$Transaction.owner -ne (Get-PortableTransactionOwner) -or
      [string]$Transaction.install_root -ine $Context.InstallRoot -or
      [IO.Path]::GetFullPath([string]$Transaction.user_data_root) -ine [IO.Path]::GetFullPath($UserDataRoot) -or
      $Transaction.profile_snapshot_ready -isnot [bool] -or $Transaction.new_version_started -isnot [bool] -or
      $Transaction.state -notin @('preparing','candidate_ready','original_move_pending','original_moved','activate_pending','activated','rollback_pending','rollback_displaced','restored','committed')) { throw 'The interrupted update transaction has invalid identity or state; no files were moved.' }
  $UpdatesPrefix=(Join-Path ([IO.Path]::GetFullPath($UserDataRoot)) 'updates') + [IO.Path]::DirectorySeparatorChar
  if (-not [IO.Path]::GetFullPath([string]$Transaction.plan_path).StartsWith($UpdatesPrefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'The interrupted update plan is outside this user profile.' }
  if ($Transaction.base_identity.version -ne $Transaction.base_version -or ($Transaction.target_identity -and $Transaction.target_identity.version -ne $Transaction.target_version)) { throw 'The transaction version identities do not match.' }
  # Completed transactions no longer depend on disposable recovery files.
  # Confirm the installed version before accepting a terminal journal; never
  # recreate an ownership receipt or mutate an unowned workspace.
  if ($Transaction.state -in @('restored','committed')) {
    # A finished journal is historical for a NEW upgrade. Manual replacement
    # or a manifest edit after completion does not reopen that old transaction.
    # The new attempt validates the CURRENT installation and patch base below.
    # Explicit recovery and in-flight rollback never use this exception.
    if ($ForNewUpgrade) {
      Write-UpdateLog "completed transaction retained as history for new upgrade: id=$($Transaction.id); state=$($Transaction.state)"
      return $Transaction
    }
    $Identity=if ($Transaction.state -eq 'committed') { $Transaction.target_identity } else { $Transaction.base_identity }
    if (-not (Test-PortableRootIdentity $Context.InstallRoot $Identity)) { throw 'Completed update installation identity is missing or changed; no files were moved.' }
    return $Transaction
  }
  $Workspace = [IO.Path]::GetFullPath([string]$Transaction.workspace)
  if ([IO.Path]::GetDirectoryName($Workspace) -ine $Context.Parent -or [IO.Path]::GetFileName($Workspace) -notmatch '^p-up-[1-9][0-9]*$') { throw 'The interrupted update workspace is outside its reserved location.' }
  foreach ($Path in @($Workspace, (Join-Path $Workspace 'old'), (Join-Path $Workspace 'new'), (Join-Path $Workspace 'failed'), (Join-Path $Workspace 'profile'))) { Assert-PortableTransactionPath $Path }
  if ($Transaction.state -in @('preparing', 'candidate_ready') -and (-not [IO.Directory]::Exists($Workspace)) -and (-not [IO.File]::Exists($Workspace))) {
    if (Test-PortableRootIdentity $Context.InstallRoot $Transaction.base_identity) {
      Write-UpdateLog "pre-switch workspace already absent while base installation is intact: $Workspace"
      return $Transaction
    }
  }
  $OwnerPath = Join-Path $Workspace '.pangea-update-owner.json'
  Assert-PortableTransactionPath $OwnerPath
  if (-not [IO.File]::Exists($OwnerPath)) { throw "中断升级的工作区归属记录缺失，无法自动恢复。状态：$($Transaction.state)；事务：$($Context.Journal)；归属记录：$OwnerPath。所有版本目录保持不变。" }
  $Owner = [IO.File]::ReadAllText($OwnerPath) | ConvertFrom-Json
  if ($Owner.schema_version -ne 1 -or $Owner.id -ne $Transaction.id -or $Owner.install_root -ine $Context.InstallRoot -or $Owner.owner -ne $Transaction.owner) { throw 'The interrupted update workspace does not belong to this transaction.' }
  return $Transaction
}

function Restore-PortableUpdateTransaction {
  param($Context, $Transaction, [string]$UserDataRoot)
  # Re-read durable intent before any mutation. Never trust only in-memory flags.
  $Current = Read-PortableUpdateTransaction $Context $UserDataRoot
  if (-not $Current -or $Current.id -ne $Transaction.id) { throw 'The transaction changed before recovery.' }
  $Transaction=$Current
  $Root=$Context.InstallRoot; $Old=Join-Path $Transaction.workspace 'old'; $Failed=Join-Path $Transaction.workspace 'failed'
  if ($Transaction.state -eq 'committed') {
    if (-not (Test-PortableRootIdentity $Root $Transaction.target_identity)) { throw 'Committed installation identity is missing or changed; automatic rollback is forbidden.' }
    return $Transaction
  }
  if ($Transaction.state -eq 'restored') {
    if (-not (Test-PortableRootIdentity $Root $Transaction.base_identity)) { throw 'Restored installation identity has changed; no recovery actions were repeated.' }
    # A completed rollback is a terminal transaction. The user may have edited
    # configuration since then; never replay its profile snapshot again.
    return $Transaction
  }
  $DataSource=if ([IO.Directory]::Exists($Old)) { $Old } else { $Root }
  if (-not (Test-PortableRootIdentity $DataSource $Transaction.base_identity)) { throw 'Original installation identity changed before data recovery; all data retained.' }
  if (-not [IO.Directory]::Exists($Old)) {
    try {
      Resume-PortableDataMigration $Context $DataSource
    } catch {
      $MigrationError = $_
      Initialize-PortableFileIO
      $Data = Get-PortableDataContext $Context
      $MovedToExternal = $false
      $HasJunctionInRoot = $false
      foreach ($Name in @('launch-root', 'local-skills')) {
        if ([PangeaPortableFileIO]::Attributes((Join-Path $Data.Root $Name)) -ne [uint32]::MaxValue) { $MovedToExternal = $true }
        $RootAttrs = [PangeaPortableFileIO]::Attributes((Join-Path $Root $Name))
        if ($RootAttrs -ne [uint32]::MaxValue -and ($RootAttrs -band 0x400) -ne 0) { $HasJunctionInRoot = $true }
      }
      if (-not $MovedToExternal -and -not $HasJunctionInRoot) {
        Write-UpdateLog "pre-switch data migration aborted during rollback; original installation and in-place directories retained: $($MigrationError.Exception.Message)"
        if ([IO.File]::Exists($Data.Receipt)) {
          Assert-PortableTransactionPath $Data.Receipt
          [IO.File]::Move($Data.Receipt, "$($Data.Receipt).aborted-$([guid]::NewGuid().ToString('N')).bak")
        }
        if ([IO.Directory]::Exists($Data.Root)) {
          Assert-PortableTransactionPath $Data.Root
          try { [IO.Directory]::Delete($Data.Root, $false) }
          catch { Write-UpdateLog "Retained non-empty or busy external data root during pre-switch rollback: $($Data.Root) ($($_.Exception.Message))" }
        }
      } else {
        throw
      }
    }
  } else {
    Resume-PortableDataMigration $Context $DataSource
  }
  if ([IO.Directory]::Exists($Old)) {
    if (-not (Test-PortableRootIdentity $Old $Transaction.base_identity)) { throw 'Original backup identity does not match; all directories have been preserved.' }
    if ([IO.Directory]::Exists($Root)) {
      if (-not (Test-PortableRootIdentity $Root $Transaction.target_identity)) { throw 'An unexpected installation occupies the target path; recovery will not overwrite it.' }
      if (Test-Path -LiteralPath $Failed) { throw 'The recovery preservation directory already exists; no data will be overwritten.' }
      Set-PortableTransactionState $Context $Transaction 'rollback_pending'
      Move-UpdateDirectory $Root $Failed -ResolveLocks
      Set-PortableTransactionState $Context $Transaction 'rollback_displaced'
    } elseif (Test-Path -LiteralPath $Root) { throw 'A file occupies the installation path; recovery will not replace it.' }
    Set-PortableTransactionState $Context $Transaction 'rollback_displaced'
    Move-UpdateDirectory $Old $Root -ResolveLocks
  }
  if (-not (Test-PortableRootIdentity $Root $Transaction.base_identity)) { throw "Original installation could not be confirmed. Preserve the transaction workspace: $($Transaction.workspace)" }
  if ($Transaction.profile_snapshot_ready -eq $true -and $Transaction.new_version_started -eq $true) {
    Restore-UpdateProfileSnapshot -UserDataRoot $UserDataRoot -SnapshotRoot (Join-Path $Transaction.workspace 'profile') | Out-Null
  }
  # Retain candidate/failed/profile directories for diagnosis and user edits.
  # A future attempt reserves another p-up-N; recovery never recursively deletes.
  Set-PortableTransactionState $Context $Transaction 'restored'
  return $Transaction
}


# Flat packages and already managed installations share one stable install identity.
# Keep the v1 journal beside the install for compatibility, never reuse it as a v2 journal.
function Get-SwitchRecord([string]$Path) {
  Assert-PortableTransactionPath $Path
  if ([IO.Directory]::Exists($Path)) { throw "升级记录应为文件：$Path" }
  if (-not [IO.File]::Exists($Path)) { return $null }
  if ((Get-Item -LiteralPath $Path -Force).Length -gt 1MB) { throw "升级记录过大：$Path" }
  $Record = [IO.File]::ReadAllText($Path) | ConvertFrom-Json
  if (-not $Record -or -not $Record.PSObject.Properties['schema_version']) { throw "无法读取升级记录：$Path" }
  return $Record
}

function Get-SwitchHash([string]$Path) {
  Assert-PortableTransactionPath $Path
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
}

function Get-VersionRoot([string]$Root, [string]$Id) {
  if ($Id -cnotmatch '^v[0-9a-f]{12}$') { throw "版本目录标识无效：$Id" }
  $Path = Join-Path (Join-Path $Root 'versions') $Id
  Assert-PortableTransactionPath $Path
  return $Path
}

function Get-SwitchLayout([string]$Root) {
  $Control=Join-Path $Root '.pangea-switch'
  $CurrentPath=Join-Path $Control 'current.json'
  $Journal=Join-Path $Control 'transaction.json'
  $Owner=Get-SwitchRecord (Join-Path $Control 'owner.json')
  if ($Owner) {
    if ($Owner.schema_version -ne 1 -or $Owner.install_root -ine $Root -or $Owner.owner -ne (Get-PortableTransactionOwner)) { throw '版本目录归属与原安装不匹配。' }
  } elseif ([IO.Directory]::Exists($Control) -or [IO.File]::Exists($Control)) {
    throw "目录已存在且没有受管标记，已保留原内容：$Control"
  }
  $Current=Get-SwitchRecord $CurrentPath
  $Generation=0; $Active=$Root; $Id='legacy'
  if ($Current) {
    if ($Current.schema_version -ne 1 -or $Current.generation -lt 1 -or $Current.transaction_id -cnotmatch '^[0-9a-f]{32}$') { throw '当前版本记录无效。' }
    $Generation=[long]$Current.generation; $Id=[string]$Current.active
    $Active=Get-VersionRoot $Root $Id
    if ((Get-SwitchHash (Join-Path $Active 'resources/update/pangea-package-manifest.json')) -cne $Current.manifest_sha256 -or
        (Get-PortableRootIdentity $Active).version -ne $Current.version) { throw '当前程序与版本记录不一致。' }
  }
  return [pscustomobject]@{ Root=$Root; Control=$Control; CurrentPath=$CurrentPath; Journal=$Journal; Current=$Current
    Generation=$Generation; Active=$Active; ActiveId=$Id; Owner=$Owner }
}

function Initialize-SwitchStore($Layout) {
  $Versions=Join-Path $Layout.Root 'versions'
  Assert-PortableTransactionPath $Versions
  if (-not $Layout.Owner) {
    if (Test-Path -LiteralPath $Versions) { throw "版本目录已被其他内容占用，已保留：$Versions" }
    $NewOwner=@{schema_version=1;install_root=$Layout.Root;owner=(Get-PortableTransactionOwner)}
    [IO.Directory]::CreateDirectory($Layout.Control) | Out-Null
    Write-PortableTransactionJson (Join-Path $Layout.Control 'owner.json') $NewOwner
    $Layout.Owner=$NewOwner
  }
  [IO.Directory]::CreateDirectory($Versions) | Out-Null
}

function Assert-SwitchWorkspace($Context) {
  $Receipt=Read-PortableDataReceipt $Context
  foreach ($Name in @('launch-root','local-skills')) {
    $Path=Join-Path $Context.InstallRoot $Name
    if ($Receipt) {
      $Entry=@($Receipt.entries | Where-Object { $_.name -eq $Name })[0]
      $Target=Join-Path (Get-PortableDataContext $Context).Root $Name
      Assert-PortableTransactionPath $Target
      Assert-PortableDataLink $Path $Target $Entry.identity
    } else {
      Assert-PortableTransactionPath $Path
      if ([IO.File]::Exists($Path)) { throw "工作区路径不是目录：$Path" }
    }
  }
}

function Assert-SwitchBase($Layout,$UpdatePlan) {
  if ($UpdatePlan.PSObject.Properties['active_root']) {
    if ($UpdatePlan.active_root -ine $Layout.Active -or [long]$UpdatePlan.expected_generation -ne $Layout.Generation) {
      throw '准备期间当前版本已改变，请重新检查更新。'
    }
  } elseif ($Layout.Generation -ne 0) { throw '旧版升级计划不能用于已切换的安装。' }
  if ([string]$UpdatePlan.executable_name -ine 'PANGEA Desktop.exe') { throw '无法识别的程序入口。' }
}

function Get-SwitchArchiveHash([string]$Archive,[string]$Kind,[switch]$Signature) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $Name='resources/update/pangea-package-manifest.json'
  if ($Kind -eq 'patch') { $Name='target/'+$Name }
  if ($Signature) { $Name+='.sig' }
  $Zip=[IO.Compression.ZipFile]::OpenRead($Archive)
  try {
    $Entry=Get-ZipEntry $Zip $Name
    if (-not $Entry) { throw '缺少目标包清单。' }
    $Stream=$Entry.Open(); $Sha=[Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($Sha.ComputeHash($Stream)).Replace('-','').ToLowerInvariant() }
    finally { $Stream.Dispose(); $Sha.Dispose() }
  } finally { $Zip.Dispose() }
}

function Assert-SwitchFiles([string]$Root,[string]$ManifestHash,[string]$Version) {
  Initialize-PortableFileIO
  $Path=Join-Path $Root 'resources/update/pangea-package-manifest.json'
  if ((Get-SwitchHash $Path) -cne $ManifestHash) { throw '候选清单与已验证升级包不匹配。' }
  $Manifest=[IO.File]::ReadAllText($Path) | ConvertFrom-Json
  if ($Manifest.version -ne $Version -or (Get-PortableRootIdentity $Root).version -ne $Version) { throw '候选版本不匹配。' }
  $Expected=@{}
  foreach ($Entry in $Manifest.files) {
    $Relative=$Entry.path.Replace('\','/')
    if ($Relative.Split('/')[0] -in @('launch-root','local-skills','versions','.pangea-switch') -or $Expected.ContainsKey($Relative)) { throw "无效的受管文件：$Relative" }
    $Expected[$Relative]=$Entry
  }
  foreach ($Required in @('PANGEA Desktop.exe','resources/pangea-manifest.json','resources/update/pangea-launcher.exe','resources/update/apply-portable-update.ps1')) {
    if (-not $Expected.ContainsKey($Required)) { throw "新版安装包缺少 $Required" }
  }
  # Inventory uses extended Win32 paths and never follows junctions.
  foreach ($Actual in [PangeaPortableTree]::Inventory($Root,$true)) {
    if ($Actual.Kind -eq 'directory') { continue }
    if ($Actual.Kind -ne 'file') { throw "版本目录含有未受管链接：$($Actual.Path)" }
    if ($Actual.Path -in @('resources/update/pangea-package-manifest.json','resources/update/pangea-package-manifest.json.sig')) { continue }
    $Match=$Expected[$Actual.Path]
    if (-not $Match -or $Actual.Length -ne $Match.size -or $Actual.Hash -ine $Match.sha256) { throw "候选文件已改变或未登记：$($Actual.Path)" }
    $Expected.Remove($Actual.Path)
  }
  if ($Expected.Count -gt 0) { throw ('缺少候选文件：'+@($Expected.Keys)[0]) }
}

function New-SwitchCandidate($Layout,[string]$Id) {
  $Base = Assert-PortableUpgradeSourceVersion -Root $Layout.Active -PackageKind $PackageType -ExpectedBase $ExpectedBaseVersion
  $Destination=Get-VersionRoot $Layout.Root $Id
  if ($Id -eq $Layout.ActiveId -or ($Layout.Current -and $Id -eq $Layout.Current.previous)) { throw '不能复用正在运行的版本或回退版本。' }
  $ReceiptPath=Join-Path $Layout.Control "$Id.json"
  $Receipt=Get-SwitchRecord $ReceiptPath
  Set-UpdateStage '正在校验升级包…' 18 'verify-package'
  # Bind a reused candidate to the original verified archive, even on a later launch.
  $ArchiveHandle=[IO.File]::Open($PackagePath,'Open','Read','Read')
  try {
    Invoke-PortableIOWorker -Operation ValidatePackage -Arguments @{ Path=$PackagePath; Size=$ExpectedSize; Sha256=$ExpectedSha256 } | Out-Null
    $Digest=Get-SwitchArchiveHash $PackagePath $PackageType
    $Signature=Get-SwitchArchiveHash $PackagePath $PackageType -Signature
    if ($Receipt) {
      if ($Receipt.schema_version -ne 1 -or $Receipt.signature_sha256 -cne $Signature -or $Receipt.id -ne $Id -or $Receipt.package_sha256 -cne $ExpectedSha256 -or
          $Receipt.generation -ne $Layout.Generation -or $Receipt.manifest_sha256 -cne $Digest -or $Receipt.base_sha256 -cne $Base.sha256 -or
          $Receipt.identity -ne [PangeaPortableFileIO]::DirectoryIdentity($Destination,$false)) { throw '候选版本与本次升级不匹配，请重新准备。' }
    } else {
      if (Test-Path -LiteralPath $Destination) { throw "候选目录已存在，未覆盖：$Destination" }
      Assert-PortableUpdatePreflight -InstallRoot $Layout.Active -PackagePath $PackagePath -PackageType $PackageType -SideBySide | Out-Null
      Initialize-SwitchStore $Layout
      [PangeaPortableFileIO]::ReserveDirectory($Destination)
      try {
        if ($PackageType -eq 'patch') {
          Set-UpdateStage '正在从当前程序重建独立版本…' 42 'rebuild'
          Invoke-PortableIOWorker -Operation Patch -Arguments @{ Archive=$PackagePath; BaseRoot=$Layout.Active; Destination=$Destination } | Out-Null
        } elseif ($PackageType -eq 'full') {
          Set-UpdateStage '正在解压独立版本…' 42 'extract'
          Invoke-PortableIOWorker -Operation Extract -Arguments @{ Archive=$PackagePath; Destination=$Destination } | Out-Null
        } else { throw "Unsupported package type: $PackageType" }
      } catch {
        # Only remove a directory reserved by this invocation before it was ever published.
        $Failure=$_
        if (-not $script:UnsafeIOWorker) {
          try { Remove-PortableDirectory $Destination } catch { Write-UpdateLog "候选清理延后：$($_.Exception.Message)" }
        }
        throw $Failure
      }
    }
    Set-UpdateStage '正在确认新版程序清单与内容…' 67 'verify-candidate'
    Invoke-PortableIOWorker -Operation VerifySlot -Arguments @{Root=$Destination;ManifestHash=$Digest;Version=$ExpectedVersion} | Out-Null
    if ((Get-SwitchHash (Join-Path $Destination 'resources/update/pangea-package-manifest.json.sig')) -cne $Signature) {
      throw '候选版本的清单签名与已验证升级包不一致。'
    }
    if (-not $Receipt) {
      $Receipt=[pscustomobject]@{schema_version=1;id=$Id;version=$ExpectedVersion;generation=$Layout.Generation;base_sha256=$Base.sha256
        manifest_sha256=$Digest;committed=$false;signature_sha256=$Signature;package_sha256=$ExpectedSha256;identity=[PangeaPortableFileIO]::DirectoryIdentity($Destination,$false)}
      Write-PortableTransactionJson $ReceiptPath $Receipt
    }
    return $Receipt
  } finally { $ArchiveHandle.Dispose() }
}



function Get-PortableSwitch($Layout) {
  $Tx=Get-SwitchRecord $Layout.Journal
  if (-not $Tx) { return $null }
  if ($Tx.schema_version -ne 2 -or $Tx.id -cnotmatch '^[0-9a-f]{32}$' -or $Tx.install_root -ine $Layout.Root -or
      $Tx.owner -ne (Get-PortableTransactionOwner) -or $Tx.candidate_id -cnotmatch '^v[0-9a-f]{12}$' -or
      $Tx.state -notin @('switching','testing','restored','committed')) { throw '升级记录与安装目录不匹配。' }
  return $Tx
}

function Test-SwitchPublished($Layout,$Tx) {
  # The pointer is authoritative even when the supervisor died before its last journal write.
  if ($Layout.Current -and $Layout.Current.transaction_id -ceq $Tx.id) {
    if ($Layout.ActiveId -cne $Tx.candidate_id -or $Layout.Generation -ne ([long]$Tx.generation+1) -or
        $Layout.Current.version -ne $Tx.target_version -or $Layout.Current.manifest_sha256 -cne $Tx.manifest_sha256 -or
        -not $Tx.healthy) { throw '切换记录与已确认的程序版本不一致，已保留现场。' }
    return $true
  }
  if ($Layout.Generation -ne $Tx.generation -or $Layout.ActiveId -cne $Tx.source_id) { throw '默认版本已经改变，停止恢复旧事务。' }
  return $false
}

function Complete-PortableSwitch($Layout,$Tx) {
  if (-not (Test-SwitchPublished $Layout $Tx)) { throw '候选尚未提交。' }
  $Tx.state='committed'
  Write-PortableTransactionJson $Layout.Journal $Tx
  $RecordPath=Join-Path $Layout.Control "$($Tx.candidate_id).json"
  $Receipt=Get-SwitchRecord $RecordPath
  if ($Receipt -and $Receipt.manifest_sha256 -ceq $Tx.manifest_sha256) {
    $Receipt.committed=$true
    Write-PortableTransactionJson $RecordPath $Receipt
  }
}

function Set-PortableLauncher($Layout,$Tx) {
  $Exe=Join-Path $Layout.Root 'PANGEA Desktop.exe'
  $Candidate=Get-VersionRoot $Layout.Root $Tx.candidate_id
  $Launcher=Join-Path $Candidate 'resources/update/pangea-launcher.exe'
  $Temp=Join-Path $Layout.Control "$($Tx.id).exe"
  $Backup=Join-Path $Layout.Control "$($Tx.id).original.exe"
  Assert-PortableTransactionPath $Backup
  if ([IO.File]::Exists($Backup)) { throw '原入口备份已存在。' }
  # The old program must remain readable for patch reconstruction until this point.
  [IO.File]::Copy($Launcher,$Temp,$false)
  if ((Get-SwitchHash $Temp) -cne $Tx.launcher_sha256 -or (Get-SwitchHash $Exe) -cne $Tx.original_sha256) { throw '启动入口在切换前已改变。' }
  try { [IO.File]::Replace($Temp,$Exe,$Backup) }
  catch { throw "暂时无法替换启动文件 $Exe。请稍后重试，已保留候选版本。$($_.Exception.GetBaseException().Message)" }
  if ((Get-SwitchHash $Backup) -cne $Tx.original_sha256 -or (Get-SwitchHash $Exe) -cne $Tx.launcher_sha256) { throw '首次接管启动文件后验证失败。' }
}

function Restore-PortableLauncher($Layout,$Tx) {
  $Exe=Join-Path $Layout.Root 'PANGEA Desktop.exe'
  $Backup=Join-Path $Layout.Control "$($Tx.id).original.exe"
  $Present=[IO.File]::Exists($Exe)
  if ($Present) {
    $Hash=Get-SwitchHash $Exe
    if ($Hash -ceq $Tx.original_sha256) { return }
    if ($Hash -cne $Tx.launcher_sha256) { throw "原入口出现其他文件，已保留备份：$Backup" }
  }
  if ((Get-SwitchHash $Backup) -cne $Tx.original_sha256) { throw "原入口备份身份不符：$Backup" }
  # Keep the backup even when replacement was interrupted by a file lock or power loss.
  $Temp=Join-Path $Layout.Control ("restore-"+[guid]::NewGuid().ToString('N')+'.exe')
  [IO.File]::Copy($Backup,$Temp,$false)
  if ($Present) { [IO.File]::Replace($Temp,$Exe,[NullString]::Value) } else { [IO.File]::Move($Temp,$Exe) }
  if ((Get-SwitchHash $Exe) -cne $Tx.original_sha256) { throw '原版本程序入口未恢复。' }
}

function Stop-PortableTrial($Layout,$Tx) {
  $Candidate=Get-VersionRoot $Layout.Root $Tx.candidate_id
  $Executable=Join-Path $Candidate 'PANGEA Desktop.exe'
  $script:ActiveProgramRoot=$Candidate
  $script:OwnedUpdateProcesses=@()
  $Trial=$null
  try {
    if ($Tx.child_pid -gt 0) { $Trial=Get-Process -Id $Tx.child_pid -ErrorAction SilentlyContinue }
    if ($Trial -and $Trial.Path -ieq $Executable -and $Trial.StartTime.ToUniversalTime().ToFileTimeUtc() -eq [long]$Tx.child_created) {
      $script:OwnedUpdateProcesses=@(Get-OwnedUpdateProcesses $Trial.Id $Executable)
      $script:AutomaticUpdateCleanup=$true
      Initialize-HandleInspector
      if (-not [PangeaUpdateHandles]::Stop($Trial.Id,[long]$Tx.child_created)) { throw '新版工作台仍在退出，稍后可继续恢复。' }
      Stop-PortableOwnedWriters -InstallRoot $Candidate
    }
  } finally { if ($Trial) { $Trial.Dispose() } }
  # The supervisor can die between CreateProcess and recording the child. In
  # that window the trial detects its missing parent and exits by itself.
  $Until=[DateTime]::UtcNow.AddSeconds(12)
  do {
    $Live=@(Get-Process | Where-Object { try { $_.Path -ieq $Executable -or $_.Path -ieq (Join-Path $Candidate 'resources/app/node_modules/node/bin/node.exe') } catch { $false } })
    if (-not $Live.Count) { return }
    Start-Sleep -Milliseconds 300
  } while ([DateTime]::UtcNow -lt $Until)
  throw '试启进程尚未退出，保留原配置和恢复记录。'
}

function Restore-PortableSwitch($Layout,$Tx) {
  if ($Tx.state -notin @('switching','testing')) { throw '该事务已结束。' }
  if (Test-SwitchPublished $Layout $Tx) {
    Complete-PortableSwitch $Layout $Tx
    return 'committed'
  }
  if (-not (Test-PortableRootIdentity $Layout.Active $Tx.source_identity)) { throw '原程序版本发生变化，已保留恢复记录。' }
  if ($Tx.state -eq 'testing') {
    Stop-PortableTrial $Layout $Tx
    Assert-SwitchWorkspace $TransactionContext
    if (-not $Tx.snapshot_ready) { throw '试启缺少完整快照。' }
    $Snapshot=Join-Path $Layout.Control $Tx.id
    Assert-PortableTransactionPath $Snapshot
    Invoke-PortableIOWorker -Operation RestoreWorkspace -Arguments @{InstallRoot=$Layout.Root;SnapshotRoot=(Join-Path $Snapshot 'workspace')} | Out-Null
    Restore-UpdateProfileSnapshot -UserDataRoot $UserDataRoot -SnapshotRoot (Join-Path $Snapshot 'profile') | Out-Null
  }
  if ($Tx.source_id -eq 'legacy') { Restore-PortableLauncher $Layout $Tx }
  $Tx.state='restored'
  Write-PortableTransactionJson $Layout.Journal $Tx
  return 'restored'
}

function Invoke-PortableSwitch($Layout,$Receipt) {
  $Id=$Receipt.id
  $Candidate=Get-VersionRoot $Layout.Root $Id
  $Owner=Get-PortableTransactionWorkerIdentity
  $Tx=[pscustomobject]@{
    schema_version=2;id=[guid]::NewGuid().ToString('N');state='switching';install_root=$Layout.Root;owner=(Get-PortableTransactionOwner)
    source_id=$Layout.ActiveId;generation=$Layout.Generation;source_identity=(Get-PortableRootIdentity $Layout.Active)
    candidate_id=$Id;manifest_sha256=$Receipt.manifest_sha256;target_version=$ExpectedVersion
    worker_pid=$Owner.pid;worker_started_at=$Owner.started_at;plan_path=$PlanPath;health_marker=$HealthMarker
    snapshot_ready=$false;healthy=$false;child_pid=0;child_created='';original_sha256='';launcher_sha256=''
  }
  if ($Tx.source_identity.sha256 -cne $Receipt.base_sha256) { throw '源程序在升级准备后发生了变化。' }
  if ($Layout.ActiveId -eq 'legacy') {
    $Tx.original_sha256=Get-SwitchHash (Join-Path $Layout.Root 'PANGEA Desktop.exe')
    $Tx.launcher_sha256=Get-SwitchHash (Join-Path $Candidate 'resources/update/pangea-launcher.exe')
  }
  $Snapshot=Join-Path $Layout.Control $Tx.id
  Assert-PortableTransactionPath $Snapshot
  Write-PortableTransactionJson $Layout.Journal $Tx
  if ($Layout.ActiveId -eq 'legacy') {
    Set-UpdateStage '正在设置固定启动入口…' 71 'entry'
    Save-PortableLegacyReceipt $Layout $Tx
    Set-PortableLauncher $Layout $Tx
  }
  Set-UpdateStage '正在保存工作台配置和本次变更的工作区文件…' 75 'profile'
  Assert-SwitchWorkspace $TransactionContext
  New-UpdateProfileSnapshot -UserDataRoot $UserDataRoot -SnapshotRoot (Join-Path $Snapshot 'profile') | Out-Null
  Invoke-PortableIOWorker -Operation SnapshotWorkspace -Arguments @{InstallRoot=$Layout.Root;CandidateRoot=$Candidate;SnapshotRoot=(Join-Path $Snapshot 'workspace')} | Out-Null
  $Tx.snapshot_ready=$true; $Tx.state='testing'
  Write-PortableTransactionJson $Layout.Journal $Tx
  Set-UpdateStage '正在试启新版本并检查原工作区…' 82 'start-version'
  $script:ActiveProgramRoot=$Candidate
  $LaunchLog=Join-Path ([IO.Path]::GetDirectoryName($PlanPath)) 'desktop-start.log'
  $Child=Start-PortableDesktop (Join-Path $Candidate 'PANGEA Desktop.exe') $HealthMarker $LaunchLog
  try {
    Assert-PortableDesktopRunning $Child '新版启动后立即退出' $LaunchLog
    $Tx.child_pid=$Child.Id
    $Tx.child_created=$Child.StartTime.ToUniversalTime().ToFileTimeUtc().ToString()
    Write-PortableTransactionJson $Layout.Journal $Tx
    Wait-PortableDesktopHealthy $Child $HealthMarker $ExpectedVersion -TimeoutSeconds $StartupHealthTimeoutSeconds -LaunchLog $LaunchLog | Out-Null
    $Tx.healthy=$true
    Write-PortableTransactionJson $Layout.Journal $Tx
    $Before=Get-SwitchLayout $Layout.Root
    if (Test-SwitchPublished $Before $Tx) { throw '该事务已提交。' }
    Assert-PortableDesktopRunning $Child '新版在提交前退出' $LaunchLog
    # Only the durable current pointer allows trial writes and completes activation.
    $Pointer=@{schema_version=1;active=$Id;previous=$Tx.source_id;generation=([long]$Tx.generation+1)
      transaction_id=$Tx.id;version=$ExpectedVersion;manifest_sha256=$Receipt.manifest_sha256}
    Write-PortableTransactionJson $Layout.CurrentPath $Pointer
    Complete-PortableSwitch (Get-SwitchLayout $Layout.Root) $Tx
  } finally { $Child.Dispose() }
}


# The application updates only the following files during trial startup. Read
# their names and proposed contents from the verified candidate manifest,
# never by traversing launch-root (which can contain large source trees).
function Test-PortableWorkspaceAsset([string]$Relative, [switch]$IncludeLegacyPackages) {
  # OpenCode owns its dependency files. Only older snapshots can contain them.
  if ($IncludeLegacyPackages -and $Relative -cin @('.opencode/package.json', '.opencode/package-lock.json')) { return $true }
  return $Relative -cmatch '^(\.agents/.+|\.opencode/(agents|commands|plugins|skills)/.+|docs/source-first-cli-worker\.md)$'
}

function Get-PortableWorkspaceLocation([string]$InstallRoot) {
  $Launch = Join-Path $InstallRoot 'launch-root'
  if ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT) {
    Initialize-PortableFileIO
    Initialize-PortableTransactionPaths
    # The caller validated the original managed junction and its receipt.
    # Resolve just that entry; links beneath the workspace remain forbidden.
    $Real = [PangeaTransactionPaths]::Parent($Launch)
    [PangeaPortableFileIO]::AssertNoReparse($Real)
    return @{root=$Real; identity=[PangeaPortableFileIO]::DirectoryIdentity($Real,$false)}
  }
  return @{root=(Assert-UpdateProfilePath $Launch); identity=''}
}

function Get-PortableWorkspaceFile([string]$Root, [string]$Relative) {
  if (-not (Test-PortableWorkspaceAsset $Relative -IncludeLegacyPackages) -or
      $Relative -match '(^|/)\.{1,2}(/|$)|[\\:\x00]|[. ](/|$)|//') {
    throw "Invalid workspace asset path: $Relative"
  }
  if ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT) {
    $Target = [PangeaPortableFileIO]::Child($Root, $Relative)
    [PangeaPortableFileIO]::AssertNoReparse($Target)
    return $Target
  }
  return Assert-UpdateProfilePath (Join-Path $Root $Relative)
}

function Read-PortableWorkspaceFile([string]$Path) {
  if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
    if (Test-UpdateProfileFile $Path) { return ,(Read-UpdateProfileBytes $Path) }
    return $null
  }
  $Attributes = [PangeaPortableFileIO]::Attributes($Path)
  if ($Attributes -eq [uint32]::MaxValue) { return $null }
  $Stream = [PangeaPortableFileIO]::Open($Path, $false)
  try {
    if ($Stream.Length -gt 64MB) { throw "Workspace asset exceeds 64 MiB: $Path" }
    $Memory = New-Object IO.MemoryStream
    try { $Stream.CopyTo($Memory); return ,$Memory.ToArray() }
    finally { $Memory.Dispose() }
  } finally { $Stream.Dispose() }
}

function Assert-PortableTrialContent([string]$Target, [string]$ExpectedHash) {
  # Writing a temporary replacement or compiling the native helper can take
  # time. Recheck just before publication, not only when reading the journal.
  if ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT) {
    [PangeaPortableFileIO]::AssertNoReparse($Target)
  }
  $Live = Read-PortableWorkspaceFile $Target
  if ($null -eq $Live -or (Get-UpdateProfileHash $Live) -cne $ExpectedHash) {
    throw "恢复期间工作区文件已被修改，已保留原件和快照：$Target"
  }
}

function Set-PortableWorkspaceOriginal([string]$Target, $Bytes, [string]$ExpectedHash) {
  if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
    Assert-PortableTrialContent $Target $ExpectedHash
    if ($null -eq $Bytes) { [IO.File]::Delete($Target) }
    else { Write-UpdateProfileBytes $Target $Bytes }
    return
  }
  # Windows PowerShell 5.1 File.Replace/Delete may still hit MAX_PATH.
  if (-not ('PangeaWorkspaceRestore' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class PangeaWorkspaceRestore {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  static extern bool MoveFileExW(string source, string target, uint flags);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  static extern bool DeleteFileW(string path);
  static string Native(string path) {
    return path.StartsWith(@"\\", StringComparison.Ordinal) ? @"\\?\UNC\" + path.Substring(2) : @"\\?\" + path;
  }
  public static void Restore(string path,string replacement) {
    if (!(String.IsNullOrEmpty(replacement) ? DeleteFileW(Native(path)) : MoveFileExW(Native(replacement),Native(path),9)))
      throw new Win32Exception(Marshal.GetLastWin32Error(),"Cannot restore workspace file: "+path);
  }
}
'@
  }
  if ($null -eq $Bytes) {
    Assert-PortableTrialContent $Target $ExpectedHash
    [PangeaWorkspaceRestore]::Restore($Target, '')
    return
  }
  $Temp = $Target.Substring(0, $Target.LastIndexOf('\') + 1) + '.restore-' + [guid]::NewGuid().ToString('N')
  $Stream = [PangeaPortableFileIO]::Open($Temp, $true)
  try {
    try { $Stream.Write($Bytes,0,$Bytes.Length); $Stream.Flush($true) }
    finally { $Stream.Dispose() }
    Assert-PortableTrialContent $Target $ExpectedHash
    [PangeaWorkspaceRestore]::Restore($Target, $Temp)
  } finally {
    if ([PangeaPortableFileIO]::IsFile($Temp)) { [PangeaWorkspaceRestore]::Restore($Temp, '') }
  }
}

function New-PortableWorkspaceSnapshot {
  param([string]$InstallRoot, [string]$CandidateRoot, [string]$SnapshotRoot)
  $Location = Get-PortableWorkspaceLocation $InstallRoot
  $Snapshot = Assert-UpdateProfilePath $SnapshotRoot
  if ([IO.Directory]::Exists($Snapshot) -or [IO.File]::Exists($Snapshot)) { throw "Workspace snapshot already exists: $Snapshot" }
  $ManifestPath = Join-Path $CandidateRoot 'resources/update/pangea-package-manifest.json'
  $Manifest = [Text.Encoding]::UTF8.GetString((Read-UpdateProfileBytes $ManifestPath)) | ConvertFrom-Json
  $Prefix = 'resources/pangea-runtime/'
  $Changes = [Collections.Generic.List[object]]::new()
  $Seen = @{}
  [long]$Total = 0
  foreach ($File in $Manifest.files) {
    if (-not $File.path.StartsWith($Prefix, [StringComparison]::Ordinal)) { continue }
    $Relative = $File.path.Substring($Prefix.Length)
    if (-not (Test-PortableWorkspaceAsset $Relative)) { continue }
    if ($Seen.ContainsKey($Relative) -or $File.sha256 -cnotmatch '^[0-9a-f]{64}$') { throw "Invalid candidate workspace asset: $Relative" }
    $Seen[$Relative] = $true
    $Target = Get-PortableWorkspaceFile $Location.root $Relative
    $Bytes = Read-PortableWorkspaceFile $Target
    $Before = $null
    if ($null -ne $Bytes) {
      $Before = Get-UpdateProfileHash $Bytes
      if ($Before -ceq $File.sha256) { continue }
      $Total += $Bytes.LongLength
      if ($Total -gt 256MB) { throw 'Workspace changes exceed 256 MiB snapshot limit.' }
      Write-UpdateProfileBytes (Join-Path $Snapshot ($Changes.Count.ToString()+'.bin')) $Bytes -CreateOnly
    }
    $Changes.Add(@{path=$Relative; before=$Before; trial=$File.sha256})
  }
  $Record = @{schema_version=1; root=$Location.root; identity=$Location.identity; files=$Changes.ToArray()}
  $Json = ConvertTo-Json -InputObject $Record -Depth 5 -Compress
  Write-UpdateProfileBytes (Join-Path $Snapshot 'workspace.json') ([Text.Encoding]::UTF8.GetBytes($Json)) -CreateOnly
  Write-UpdateLog "Workspace snapshot ready: $($Changes.Count) affected files, $Total original bytes."
}

function Restore-PortableWorkspaceSnapshot {
  param([string]$InstallRoot, [string]$SnapshotRoot)
  $Location = Get-PortableWorkspaceLocation $InstallRoot
  $Snapshot = Assert-UpdateProfilePath $SnapshotRoot
  $Path = Join-Path $Snapshot 'workspace.json'
  $Record = [Text.Encoding]::UTF8.GetString((Read-UpdateProfileBytes $Path)) | ConvertFrom-Json
  if ($Record.schema_version -ne 1 -or $Record.root -ine $Location.root -or $Record.identity -cne $Location.identity -or $Record.files -isnot [array]) {
    throw 'Workspace snapshot does not match the original launch-root.'
  }
  $Seen = @{}
  $Verified = [Collections.Generic.List[object]]::new()
  [long]$Total = 0
  foreach ($File in $Record.files) {
    $Relative = [string]$File.path
    if ($Seen.ContainsKey($Relative) -or $File.trial -cnotmatch '^[0-9a-f]{64}$') { throw "Invalid workspace snapshot entry: $Relative" }
    $Seen[$Relative] = $true
    $null = Get-PortableWorkspaceFile $Location.root $Relative
    $Bytes = $null
    if ($null -ne $File.before) {
      $Bytes = Read-UpdateProfileBytes (Join-Path $Snapshot ($Verified.Count.ToString()+'.bin'))
      $Total += $Bytes.LongLength
      if ($Total -gt 256MB -or (Get-UpdateProfileHash $Bytes) -cne $File.before) { throw "Workspace snapshot integrity check failed: $Relative" }
    }
    $Verified.Add(@{entry=$File; bytes=$Bytes})
  }
  # Never replay a snapshot over edits made after the trial. An untouched or
  # already restored file is a no-op, including a file that was never created.
  $Conflicts = [Collections.Generic.List[string]]::new()
  foreach ($Item in $Verified) {
    $File = $Item.entry
    $Target = Get-PortableWorkspaceFile $Location.root $File.path
    $Live = Read-PortableWorkspaceFile $Target
    $Current = if ($null -ne $Live) { Get-UpdateProfileHash $Live } else { $null }
    if ($Current -ceq $File.before) { continue }
    if ($Current -cne $File.trial) { $Conflicts.Add($File.path); continue }
    Set-PortableWorkspaceOriginal $Target $Item.bytes $File.trial
  }
  if ($Conflicts.Count) {
    throw "试启后工作区文件已被外部修改，已保留当前内容和备份 $Snapshot。冲突文件：$($Conflicts -join '、')"
  }
  Write-UpdateLog "Workspace changes restored from $Snapshot"
}

# Retire only a previously committed version, while holding the same install
# lock as activation. Never recurse a delete over a directory supplied by a user.
# Optional first-takeover evidence. A flat installation can contain arbitrary
# user data, so the old manifest is the only list of files we ever consider.
function Save-PortableLegacyReceipt($Layout,$Tx) {
  try {
    if ($Layout.Generation -ne 0 -or $Tx.source_id -cne 'legacy' -or $Tx.id -cnotmatch '^[0-9a-f]{32}$') { return }
    Initialize-PortableFileIO
    $Path=Join-Path $Layout.Control 'legacy.json'
    Assert-PortableTransactionPath $Path
    $Manifest=Join-Path $Layout.Root 'resources/update/pangea-package-manifest.json'
    $Record=@{
      schema_version=1;kind='legacy';transaction_id=$Tx.id;first_id=$Tx.candidate_id
      install_root=$Layout.Root;identity=[PangeaPortableFileIO]::DirectoryIdentity($Layout.Root,$false)
      source_identity=$Tx.source_identity;original_sha256=$Tx.original_sha256;launcher_sha256=$Tx.launcher_sha256
      manifest_sha256=(Get-SwitchHash $Manifest);signature_sha256=(Get-SwitchHash "$Manifest.sig")
      cursor=0;retry=$false;complete=$false
    }
    # A failed, rolled-back takeover may be retried. Never adopt a different
    # manifest in place of an earlier receipt or replace an unrelated file.
    $Old=Get-SwitchRecord $Path
    if ($Old -and ($Old.schema_version -ne 1 -or $Old.kind -cne 'legacy' -or $Old.identity -cne $Record.identity -or
        $Old.install_root -ine $Layout.Root -or $Old.manifest_sha256 -cne $Record.manifest_sha256 -or
        $Old.signature_sha256 -cne $Record.signature_sha256 -or $Old.original_sha256 -cne $Tx.original_sha256)) { return }
    Write-PortableTransactionJson $Path $Record
  } catch { Write-UpdateLog "未记录平铺版本，保留旧程序：$($_.Exception.Message)" }
}

function Invoke-PortableLegacyCleanup($Layout) {
  try {
    $Current=$Layout.Current
    if (-not $Current -or $Current.generation -lt 2 -or $Current.active -cnotmatch '^v[0-9a-f]{12}$' -or
        $Current.previous -cnotmatch '^v[0-9a-f]{12}$' -or $Current.active -eq $Current.previous) { return }
    $Path=Join-Path $Layout.Control 'legacy.json'
    $Record=Get-SwitchRecord $Path
    if (-not $Record -or $Record.schema_version -ne 1 -or $Record.kind -cne 'legacy' -or $Record.complete -or
        $Record.transaction_id -cnotmatch '^[0-9a-f]{32}$' -or $Record.first_id -cnotmatch '^v[0-9a-f]{12}$' -or
        ($Current.generation -eq 2 -and $Current.previous -cne $Record.first_id) -or $Record.install_root -ine $Layout.Root) { return }
    Initialize-PortableFileIO
    $Backup=Join-Path $Layout.Control "$($Record.transaction_id).original.exe"
    $ManifestPath=Join-Path $Layout.Root 'resources/update/pangea-package-manifest.json'
    Assert-PortableTransactionPath $ManifestPath
    if ($Record.identity -cne [PangeaPortableFileIO]::DirectoryIdentity($Layout.Root,$false) -or
        -not (Test-PortableRootIdentity $Layout.Root $Record.source_identity) -or
        $Record.launcher_sha256 -cne (Get-SwitchHash (Join-Path $Layout.Root 'PANGEA Desktop.exe')) -or
        $Record.original_sha256 -cne (Get-SwitchHash $Backup) -or
        $Record.signature_sha256 -cne (Get-SwitchHash "$ManifestPath.sig")) { return }
    # Parse the very bytes whose fingerprint was captured before replacing the EXE.
    $Bytes=[IO.File]::ReadAllBytes($ManifestPath)
    if ((Get-UpdateProfileHash $Bytes) -cne $Record.manifest_sha256) { return }
    $Manifest=[Text.Encoding]::UTF8.GetString($Bytes) | ConvertFrom-Json
    if ($Manifest.schema_version -ne 1 -or $Manifest.product -cne 'PANGEA Desktop' -or
        $Manifest.version -cne $Record.source_identity.version -or $Manifest.files -isnot [array]) { return }
    $Desktop=$null; $Identity=$null
    foreach ($Entry in $Manifest.files) {
      if ($Entry.path -eq 'PANGEA Desktop.exe') { $Desktop=$Entry.sha256 }
      if ($Entry.path -eq 'resources/pangea-manifest.json') { $Identity=$Entry.sha256 }
    }
    if ($Desktop -cne $Record.original_sha256 -or $Identity -cne $Record.source_identity.sha256) { return }
    Initialize-SlotRetirement
    $Index=[int]$Record.cursor
    if ($Index -lt 0 -or $Index -ge $Manifest.files.Count) { return }
    $Removed=0
    $Session=[PangeaPortableFileIO]::BeginReuse()
    $Timer=[Diagnostics.Stopwatch]::StartNew()
    try {
      # Never enumerate the install, query processes or move directories.
      # Leave the entry point, backup, manifests and all data paths intact.
      for (; $Index -lt $Manifest.files.Count -and $Timer.ElapsedMilliseconds -lt 5000; $Index++) {
        $Entry=$Manifest.files[$Index]
        $Name=$Entry.path
        if ($Name -isnot [string] -or $Entry.sha256 -cnotmatch '^[0-9a-f]{64}$' -or
            ($Name -cnotmatch '^resources/(app|app\.asar\.unpacked|pangea-python|pangea-runtime)/' -and
             $Name -cnotmatch '^locales/[a-zA-Z0-9_-]+\.pak$' -and
             $Name -cnotin @('chrome_100_percent.pak','chrome_200_percent.pak','d3dcompiler_47.dll','ffmpeg.dll','icudtl.dat',
               'libEGL.dll','libGLESv2.dll','resources.pak','snapshot_blob.bin','v8_context_snapshot.bin','vk_swiftshader.dll',
               'vk_swiftshader_icd.json','vulkan-1.dll','resources/app.asar','resources/harness-node-entry.mjs',
               'resources/update/apply-portable-update.ps1'))) { continue }
        try {
          $File=[PangeaPortableFileIO]::Child($Layout.Root,$Name)
          $Session.PinExistingParent($File)
          if (-not [PangeaPortableFileIO]::IsFile($File)) { continue }
          # One exclusive handle checks for links, hashes and deletes only the
          # verified file. A busy or changed file is left for a later upgrade.
          [PangeaSlotRetirement]::RemoveFile($File,$Entry.sha256,$true)
          $Removed++
        } catch { $Record.retry=$true }
      }
    } finally { $Session.Dispose() }
    $Record.cursor=$Index
    if ($Index -ge $Manifest.files.Count) {
      $Record.complete=-not $Record.retry
      $Record.cursor=0; $Record.retry=$false
    }
    Write-PortableTransactionJson $Path $Record
    Write-UpdateLog "旧平铺程序已回收 $Removed 个文件，清单进度 $Index/$($Manifest.files.Count)。"
  } catch { Write-UpdateLog "平铺版本清理延后：$($_.Exception.Message)" }
}

function Initialize-SlotRetirement {
  if ('PangeaSlotRetirement' -as [type]) { return }
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;
public static class PangeaSlotRetirement {
  [StructLayout(LayoutKind.Sequential)] struct FileInfo {
    public uint Attributes; public System.Runtime.InteropServices.ComTypes.FILETIME Created,Accessed,Written;
    public uint Volume,SizeHigh,SizeLow,Links,IndexHigh,IndexLow;
  }
  [DllImport("kernel32.dll",SetLastError=true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle file,out FileInfo info);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  static extern SafeFileHandle CreateFileW(string path,uint access,uint share,IntPtr security,uint mode,uint flags,IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle handle,int kind,ref int info,uint size);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  static extern bool RemoveDirectoryW(string path);
  static string Native(string path) {
    return path.StartsWith(@"\\",StringComparison.Ordinal) ? @"\\?\UNC\" + path.Substring(2) : @"\\?\" + path;
  }
  public static void RemoveEmpty(string path) {
    if (!RemoveDirectoryW(Native(path))) throw new Win32Exception(Marshal.GetLastWin32Error(),path);
  }
  public static void RemoveFile(string path,string hash) { RemoveFile(path,hash,false); }
  public static void RemoveFile(string path,string hash,bool requireSingleLink) {
    // Check the exact file being deleted, under exclusive access. Opening the
    // reparse point itself avoids deleting a switched link target.
    using (var file=CreateFileW(Native(path),0x80010000u,0,IntPtr.Zero,3,0x00200000u,IntPtr.Zero)) {
      if (file.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error(),path);
      FileInfo info;
      if(!GetFileInformationByHandle(file,out info)) throw new Win32Exception(Marshal.GetLastWin32Error(),path);
      if((info.Attributes&0x410)!=0 || (requireSingleLink && info.Links!=1)) throw new IOException("Linked or non-file entry: "+path);
      using (var stream=new FileStream(file,FileAccess.Read,65536,false))
      using (var sha=SHA256.Create()) {
        string actual=BitConverter.ToString(sha.ComputeHash(stream)).Replace("-","");
        if (!String.Equals(hash,actual,StringComparison.OrdinalIgnoreCase)) throw new IOException("Changed file: "+path);
        int delete=1;
        if (!SetFileInformationByHandle(file,4,ref delete,sizeof(int))) throw new Win32Exception(Marshal.GetLastWin32Error(),path);
      }
    }
  }
}
'@
}

function Remove-RetiredSlotFiles($Path, $Receipt, $Retiring) {
  $ManifestName='resources/update/pangea-package-manifest.json'
  $SignatureName=$ManifestName+'.sig'
  $ManifestPath=Join-Path $Path $ManifestName
  if ((Get-SwitchHash $ManifestPath) -cne $Receipt.manifest_sha256) { throw "旧版清单已更改：$ManifestPath" }
  $Manifest=[IO.File]::ReadAllText($ManifestPath) | ConvertFrom-Json
  if ($Manifest.version -ne $Receipt.version) { throw '旧版清单版本不匹配。' }
  $Hashes=@{}
  $Hashes[$ManifestName]=$Receipt.manifest_sha256
  $Hashes[$SignatureName]=$Receipt.signature_sha256
  $Parents=@{'resources/update'=$true;resources=$true}
  foreach ($Entry in $Manifest.files) {
    $Relative=$Entry.path.Replace('\','/')
    if ($Hashes.ContainsKey($Relative) -or $Entry.sha256 -cnotmatch '^[0-9a-f]{64}$') { throw "旧版清单条目异常：$Relative" }
    $Hashes[$Relative]=$Entry.sha256
    while ($Relative.Contains('/')) {
      $Relative=$Relative.Substring(0,$Relative.LastIndexOf('/'))
      if ($Parents.ContainsKey($Relative)) { break }
      $Parents[$Relative]=$true
    }
  }
  $Files=[Collections.Generic.List[string]]::new()
  $Dirs=[Collections.Generic.List[string]]::new()
  # Complete the comparison before moving or removing anything. Inventory
  # returns sorted paths and never follows junctions, including nested ones.
  foreach ($Entry in [PangeaPortableTree]::Inventory($Path,$true)) {
    if ($Entry.Kind -eq 'directory' -and $Parents.ContainsKey($Entry.Path)) {
      $Dirs.Add($Entry.Path)
    } elseif ($Entry.Kind -eq 'file' -and $Hashes.ContainsKey($Entry.Path) -and $Hashes[$Entry.Path] -ceq $Entry.Hash) {
      if ($Entry.Path -ne $ManifestName) { $Files.Add($Entry.Path) }
    } else { throw "存在修改、外部文件或链接：$($Entry.Path)" }
  }
  # A retired directory can lack previously deleted files after interruption.
  # Its manifest is always the final file removed.
  if ($Path -ne $Retiring -and $Files.Count + 1 -ne $Hashes.Count) { throw '旧版清单对应的文件不完整。' }
  $Files.Add($ManifestName)
  if (@(Get-UpdateLockHolders -Root $Path -TimeoutMilliseconds 5000).Count) { throw '旧版本仍在使用。' }
  if ($Path -ne $Retiring) { [IO.Directory]::Move($Path,$Retiring) }
  if ([PangeaPortableFileIO]::DirectoryIdentity($Retiring,$false) -cne $Receipt.identity) { throw '旧版本目录已变化。' }
  foreach ($Relative in $Files) {
    $Target=[PangeaPortableFileIO]::Child($Retiring,$Relative)
    [PangeaPortableFileIO]::AssertNoReparse($Target)
    [PangeaSlotRetirement]::RemoveFile($Target,$Hashes[$Relative])
  }
  $Dirs.Reverse()
  foreach ($Relative in $Dirs) {
    $Target=[PangeaPortableFileIO]::Child($Retiring,$Relative)
    [PangeaPortableFileIO]::AssertNoReparse($Target)
    [PangeaSlotRetirement]::RemoveEmpty($Target)
  }
  [PangeaSlotRetirement]::RemoveEmpty($Retiring)
}

function Invoke-PortableSlotCleanup($Layout) {
  if (-not $Layout.Current -or $Layout.Current.generation -lt 3) { return }
  Initialize-PortableFileIO
  Initialize-SlotRetirement
  foreach ($Record in [IO.Directory]::EnumerateFiles($Layout.Control,'v*.json')) {
    $Id=[IO.Path]::GetFileNameWithoutExtension($Record)
    if ($Id -cnotmatch '^v[0-9a-f]{12}$' -or $Id -in @($Layout.Current.active,$Layout.Current.previous)) { continue }
    try {
      $Receipt=Get-SwitchRecord $Record
      if (-not $Receipt -or $Receipt.schema_version -ne 1 -or $Receipt.id -cne $Id -or
          -not $Receipt.PSObject.Properties['committed'] -or $Receipt.committed -isnot [bool] -or -not $Receipt.committed -or
          $Receipt.generation -lt 0 -or $Receipt.generation -ge ($Layout.Current.generation-2) -or
          $Receipt.signature_sha256 -cnotmatch '^[0-9a-f]{64}$' -or $Receipt.manifest_sha256 -cnotmatch '^[0-9a-f]{64}$') { continue }
      $Path=Get-VersionRoot $Layout.Root $Id
      $Retired=Join-Path $Layout.Control ("retired-"+$Id)
      Assert-PortableTransactionPath $Retired
      if (-not [IO.Directory]::Exists($Path)) { $Path=$Retired }
      if ([PangeaPortableFileIO]::DirectoryIdentity($Path,$false) -cne $Receipt.identity) { throw '旧版目录归属已变化。' }
      Remove-RetiredSlotFiles $Path $Receipt $Retired
      [IO.File]::Delete($Record)
      Write-UpdateLog "已清理旧版本：$Id"
    } catch { Write-UpdateLog "旧版本清理延后 $Id，$($_.Exception.Message)" }
  }
}

$script:UpdaterScriptPath = $PSCommandPath
if ($IOWorker) { Invoke-PortableIOWorkerEntry $IOWorker; exit 0 }
if ($HandleServer) { Invoke-UpdateHandleServer; exit 0 }
if ($ScanLocks) {
  Initialize-HandleInspector
  $Holders = @([PangeaUpdateHandles]::Scan($ScanRoot))
  [IO.File]::WriteAllText($ScanOutput, (ConvertTo-Json -InputObject $Holders -Depth 4), (New-Object Text.UTF8Encoding($false)))
  exit 0
}
if (-not $PlanPath) { throw 'PlanPath is required.' }
try {
  $Plan = Get-Content -LiteralPath $PlanPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($Plan.schema_version -notin @(1, 2)) { throw 'Unsupported portable update plan.' }
  $InstallRoot = [IO.Path]::GetFullPath([string]$Plan.install_root)
  $InstallParent = [IO.Path]::GetDirectoryName($InstallRoot)
  $PackagePath = [IO.Path]::GetFullPath([string]$Plan.package_path)
  $ExecutableName = [string]$Plan.executable_name
  $ExpectedVersion = [string]$Plan.expected_version
  $PackageType = if ($Plan.PSObject.Properties['package_type'] -and $Plan.package_type) { [string]$Plan.package_type } else { 'full' }
  $ExpectedBaseVersion = if ($Plan.PSObject.Properties['expected_base_version'] -and $Plan.expected_base_version) { [string]$Plan.expected_base_version } else { '' }
  $ExpectedSize = [long]$Plan.expected_size
  $ExpectedSha256 = [string]$Plan.expected_sha256
  $HealthMarker = [IO.Path]::GetFullPath([string]$Plan.health_marker)
  $ResultPath = [IO.Path]::GetFullPath([string]$Plan.result_path)
  $LogPath = [IO.Path]::GetFullPath([string]$Plan.log_path)
  $ParentPid = [int]$Plan.parent_pid
  $StartupHealthTimeoutSeconds=Get-PortableStartupHealthTimeout $Plan
  if ([IO.Path]::GetFileName($ExecutableName) -ne $ExecutableName -or -not $ExecutableName.EndsWith('.exe', [StringComparison]::OrdinalIgnoreCase)) { throw 'The portable executable name is invalid.' }
  $UpdatesRoot = [IO.Path]::GetDirectoryName($ResultPath)
  $UserDataRoot = [IO.Path]::GetDirectoryName($UpdatesRoot)
  if ([IO.Path]::GetFileName($UpdatesRoot) -ine 'updates' -or -not [IO.Path]::GetFullPath($PlanPath).StartsWith($UpdatesRoot.TrimEnd('\','/') + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'The update plan must belong to the profile updates directory.' }
  $TransactionContext = Get-PortableTransactionContext $InstallRoot
  $InstallRoot=$TransactionContext.InstallRoot; $InstallParent=$TransactionContext.Parent
  $InstalledExecutable = Join-Path $InstallRoot $ExecutableName
} catch {
  $ErrorFile=if ($PrepareOnly) { "$PlanPath.prepare-error" } elseif ($WatchUpdate) { "$PlanPath.ui-error" } else { "$PlanPath.startup-error" }
  try { [IO.File]::WriteAllText($ErrorFile,$_.Exception.Message,(New-Object Text.UTF8Encoding($false))) } catch { }
  throw
}
if ($WatchUpdate) { Watch-UpdateWindow; exit 0 }

$UpdateWorkspace = $null
$CandidateRoot = $null; $BackupRoot = $null; $FailedRoot = $null
$Transaction = $null; $InstallLock = $null; $RecoveryBlocked = $false; $RecoveryCompletionState = ''; $NewProcess = $null
$script:UnsafeIOWorker = $false
$script:OwnedUpdateProcesses = @()
$script:AutomaticUpdateCleanup = $Plan.PSObject.Properties['allow_owned_process_cleanup'] -and $Plan.allow_owned_process_cleanup -eq $true
$DesktopIdentity = $null
$script:ProtectedUpdateProcesses = @($PID, $ParentPid)


$AttemptStarted=$false
$CandidateId=if ($Plan.PSObject.Properties['candidate_id']) { [string]$Plan.candidate_id } else { 'v'+[guid]::NewGuid().ToString('N').Substring(0,12) }
if ($PrepareOnly) {
  try {
    $InstallLock=Enter-PortableUpdateLock $TransactionContext
    $Layout=Get-SwitchLayout $InstallRoot
    $PendingSwitch=Get-PortableSwitch $Layout
    $Legacy=Read-PortableUpdateTransaction $TransactionContext $UserDataRoot -ForNewUpgrade
    if (($PendingSwitch -and $PendingSwitch.state -notin @('committed','restored')) -or
        ($Legacy -and $Legacy.state -notin @('committed','restored'))) { throw '上次升级需要先完成恢复。' }
    if ($Plan.operation -ne 'prepare' -or $Plan.handoff_required) { throw '准备计划格式无效。' }
    Assert-SwitchBase $Layout $Plan
    Initialize-PortableFileIO
    Assert-SwitchWorkspace $TransactionContext
    New-SwitchCandidate $Layout $CandidateId | Out-Null
    Set-UpdateStage '独立版本准备完成。' 100 'ready'
    exit 0
  } catch {
    $ErrorText=$_.Exception.Message
    $Prefix=$ErrorText.IndexOf('PATCH_BASE_UNAVAILABLE: ')
    if ($Prefix -ge 0 -and $PackageType -eq 'patch') { $ErrorText=$ErrorText.Substring($Prefix) }
    Write-UpdateLog "prepare failed: $ErrorText"
    [IO.File]::WriteAllText("$PlanPath.prepare-error",$ErrorText,(New-Object Text.UTF8Encoding($false)))
    exit 1
  } finally { if ($InstallLock) { $InstallLock.Dispose() } }
}

# The installed Desktop remains open until the independent window is visible
# and process ownership has been captured. Never acknowledge a hidden updater.
try {
  $InstallLock = Enter-PortableUpdateLock $TransactionContext
  $Layout=Get-SwitchLayout $InstallRoot
  $PendingSwitch=Get-PortableSwitch $Layout
  $script:ActiveProgramRoot=$Layout.Active
  $InstalledExecutable=Join-Path $Layout.Active $ExecutableName
  if ($ResumeSwitch) {
    if (-not $PendingSwitch -or $PendingSwitch.state -notin @('switching','testing') -or
        $PendingSwitch.plan_path -ine $PlanPath -or (Test-UpdateWorkerIdentity $PendingSwitch)) { throw '恢复计划已失效或其他升级仍在运行。' }
    if ($PendingSwitch.target_version -ne $ExpectedVersion -or $PendingSwitch.health_marker -ine $HealthMarker -or
        [IO.Path]::GetDirectoryName($HealthMarker) -ine [IO.Path]::GetDirectoryName($PlanPath)) {
      throw '恢复计划与原事务不一致。'
    }
    $ParentPid=0; $script:AutomaticUpdateCleanup=$false
    foreach ($Suffix in @('.ui-ready','.ui-error','.startup-error','.progress.json')) {
      if ([IO.File]::Exists("$PlanPath$Suffix")) { [IO.File]::Delete("$PlanPath$Suffix") }
    }
  } elseif ($PendingSwitch -and $PendingSwitch.state -notin @('committed','restored')) {
    throw '请先从安装目录的原启动器恢复上次升级。'
  } elseif ($RecoverOnly -and $Layout.Current) {
    throw '多版本安装没有等待恢复的切换。'
  } elseif (-not $RecoverOnly) {
    Assert-SwitchBase $Layout $Plan
    if ($Plan.PSObject.Properties['operation'] -and $Plan.operation -ne 'activate') { throw '此计划只允许后台准备。' }
  }
  Open-UpdateWindow
  $script:ProtectedUpdateProcesses += $script:UpdateMonitor.Id
  Set-UpdateStage '升级窗口已就绪，正在记录进程信息；当前主窗口暂时保持打开…' 5 'prepare'
  try {
    $ProcessRows = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    $AncestorId = $PID
    for ($Depth=0; $Depth -lt 32; $Depth++) {
      $Row = $ProcessRows | Where-Object { [int]$_.ProcessId -eq $AncestorId } | Select-Object -First 1
      if (-not $Row -or [int]$Row.ParentProcessId -le 0) { break }
      $AncestorId = [int]$Row.ParentProcessId
      if ($AncestorId -in $script:ProtectedUpdateProcesses) { break }
      $script:ProtectedUpdateProcesses += $AncestorId
    }
    if ($script:AutomaticUpdateCleanup) {
      $Desktop = Get-Process -Id $ParentPid -ErrorAction Stop
      if ($Desktop.Path -ine $InstalledExecutable) { throw 'Desktop executable identity does not match update plan.' }
      $DesktopIdentity = [pscustomobject]@{ Id=$Desktop.Id; Created=$Desktop.StartTime.ToUniversalTime().ToFileTimeUtc() }
      $script:OwnedUpdateProcesses = @(Get-OwnedUpdateProcesses $ParentPid $InstalledExecutable -ProcessRows $ProcessRows)
      $script:OwnedUpdateProcesses = @($script:OwnedUpdateProcesses | Where-Object { $_.Id -notin $script:ProtectedUpdateProcesses })
    }
  } catch {
    $script:AutomaticUpdateCleanup=$false; $script:OwnedUpdateProcesses=@()
    Write-UpdateLog "Process ownership snapshot unavailable; descendant cleanup disabled: $($_.Exception.Message)"
  }
  if (Test-Path -LiteralPath "$PlanPath.cancel") { throw '升级启动已取消，当前版本保持运行。' }
  $script:UpdateMonitor.Refresh()
  if ($script:UpdateMonitor.HasExited -or (Test-Path -LiteralPath "$PlanPath.ui-error")) { throw '升级窗口已关闭或启动失败，已取消升级。' }
  Write-AtomicUpdateJson "$PlanPath.ready" @{ schema_version=1; ui_ready=$true; worker_pid=$PID; monitor_pid=$script:UpdateMonitor.Id }
  if (-not $ResumeSwitch) { Wait-UpdateHandoff }
} catch {
  $StartupMessage=$_.Exception.Message
  Write-UpdateLog "updater startup cancelled: $StartupMessage"
  try { [IO.File]::WriteAllText("$PlanPath.startup-error",$StartupMessage,(New-Object Text.UTF8Encoding($false))) } catch { }
  Write-UpdateResult 'failed' $StartupMessage 'not_needed'
  Write-UpdateProgress -State failed -Stage 'startup' -Message $StartupMessage -Percent 0 -Rollback 'not_needed'
  if ($InstallLock) { $InstallLock.Dispose() }
  exit 1
}

try {
  Write-UpdateLog "waiting for PANGEA Desktop process $ParentPid"
  Set-UpdateStage '正在等待当前版本退出…' 12 'desktop-exit'
  Wait-UpdateDesktopExit $ParentPid $DesktopIdentity
  Stop-PortableOwnedWriters -InstallRoot $InstallRoot
  # Recover first: the install path may be temporarily absent between renames.
  # A new package is never applied in the same invocation as crash recovery.
  $RecoveryBlocked=$true
  $PriorTransaction = Read-PortableUpdateTransaction $TransactionContext $UserDataRoot -ForNewUpgrade:(-not $RecoverOnly)
  if ($PriorTransaction -and $PriorTransaction.state -notin @('restored','committed') -and ($Layout.Current -or $PendingSwitch)) {
    throw '发现两种升级记录，不能用旧目录切换方式覆盖当前安装。请保留现场。'
  }
  if ($RecoverOnly -or ($PriorTransaction -and $PriorTransaction.state -notin @('restored','committed'))) {
    if (-not $PriorTransaction) { throw '没有找到可恢复的升级事务；安装文件未改动。' }
    $Transaction=$PriorTransaction
    Set-UpdateStage '正在检查中断的升级并恢复原版本…' 25 'recover-interrupted'
    $Transaction = Restore-PortableUpdateTransaction $TransactionContext $Transaction $UserDataRoot
    $RecoveryCompletionState=$Transaction.state
    $ExpectedVersion = if ($Transaction.state -eq 'committed') { $Transaction.target_version } else { $Transaction.base_version }
    $RecoveryLog = Join-Path ([IO.Path]::GetDirectoryName($PlanPath)) 'recovered-start.log'
    $RecoveryProcess = Start-PortableDesktop $InstalledExecutable "$PlanPath.recovered-healthy.json" $RecoveryLog
    try { Wait-PortableDesktopHealthy $RecoveryProcess "$PlanPath.recovered-healthy.json" $ExpectedVersion -TimeoutSeconds $StartupHealthTimeoutSeconds -Stage 'rollback-health' -Percent 36 -LaunchLog $RecoveryLog | Out-Null }
    finally { $RecoveryProcess.Dispose() }
    $RecoveryMessage="中断升级已处理，版本 $ExpectedVersion 已启动并确认就绪。候选文件和配置快照已保留；如需升级，请重新发起。"
    Write-UpdateResult 'success' $RecoveryMessage $Transaction.state
    Write-UpdateProgress -State success -Stage 'complete' -Message $RecoveryMessage -Percent 100 -Rollback $Transaction.state
    exit 0
  }

  $RecoveryBlocked=$false
  if ($PendingSwitch -and $PendingSwitch.state -in @('testing','switching')) {
    $RecoveryBlocked=$true
    if ($PendingSwitch.plan_path -ine $PlanPath -or (Test-UpdateWorkerIdentity $PendingSwitch)) { throw '已有待恢复的升级，请从原启动器恢复。' }
    $RecoveryCompletionState=Restore-PortableSwitch $Layout $PendingSwitch
    $Layout=Get-SwitchLayout $InstallRoot
    $script:ActiveProgramRoot=$Layout.Active
    $InstalledExecutable=Join-Path $Layout.Active $ExecutableName
    $RestoredVersion=(Get-PortableRootIdentity $Layout.Active).version
    $RecoveryLog=Join-Path ([IO.Path]::GetDirectoryName($PlanPath)) 'recovered-start.log'
    $RecoveryProcess=Start-PortableDesktop $InstalledExecutable "$PlanPath.recovered-healthy.json" $RecoveryLog
    try { Wait-PortableDesktopHealthy $RecoveryProcess "$PlanPath.recovered-healthy.json" $RestoredVersion -TimeoutSeconds $StartupHealthTimeoutSeconds -Stage 'rollback-health' -Percent 36 -LaunchLog $RecoveryLog | Out-Null }
    finally { $RecoveryProcess.Dispose() }
    $RecoveryMessage="中断的升级已恢复，版本 $RestoredVersion 已就绪。"
    Write-UpdateResult 'success' $RecoveryMessage $RecoveryCompletionState
    Write-UpdateProgress -State success -Stage 'complete' -Message $RecoveryMessage -Percent 100 -Rollback $RecoveryCompletionState
    exit 0
  }
  if ($ResumeSwitch) { throw '未发现未完成的升级。' }
  Assert-SwitchBase $Layout $Plan
  Initialize-PortableFileIO
  Assert-SwitchWorkspace $TransactionContext
  $Slot=New-SwitchCandidate $Layout $CandidateId
  $AttemptStarted=$true
  Invoke-PortableSwitch $Layout $Slot
  $SuccessMessage='升级完成，新版本已通过健康检查并重新启动。'
  Write-UpdateResult 'success' $SuccessMessage
  Write-UpdateProgress -State success -Stage 'complete' -Message $SuccessMessage -Percent 100
  # Cleanup is strictly post-commit. A busy directory never affects activation.
  try {
    $PublishedLayout=Get-SwitchLayout $InstallRoot
    Invoke-PortableLegacyCleanup $PublishedLayout
    Invoke-PortableSlotCleanup $PublishedLayout
  }
  catch { Write-UpdateLog "旧版本清理延后：$($_.Exception.Message)" }
  exit 0
} catch {
  $FailureMessage = $_.Exception.Message
  Write-UpdateLog "update failed: $FailureMessage"
  Write-UpdateLog "failed operation: $($_.InvocationInfo.PositionMessage)"
  if ($script:UnsafeIOWorker -or $RecoveryBlocked) {
    $ReportedRollback=if ($RecoveryCompletionState) { $RecoveryCompletionState } else { 'unknown' }
    $FailureMessage="升级恢复需要继续处理。已保留程序和恢复记录。$FailureMessage"
    Write-UpdateResult 'failed' $FailureMessage $ReportedRollback
    Write-UpdateProgress -State failed -Stage 'interrupted' -Message $FailureMessage -Percent 35 -Rollback $ReportedRollback
    exit 1
  }
  $Rollback='not_needed'
  try {
    $Layout=Get-SwitchLayout $InstallRoot
    $Switch=Get-PortableSwitch $Layout
    if ($AttemptStarted -and $Switch -and $Switch.plan_path -ieq $PlanPath) {
      if (Test-SwitchPublished $Layout $Switch) {
        try { Complete-PortableSwitch $Layout $Switch } catch { Write-UpdateLog "提交记录待补写：$($_.Exception.Message)" }
        $CommittedMessage="新版已生效。后续记录或清理待完成：$FailureMessage"
        Write-UpdateResult 'success' $CommittedMessage
        Write-UpdateProgress -State success -Stage 'complete' -Message $CommittedMessage -Percent 100
        exit 0
      }
      Set-UpdateStage '升级未完成，正在恢复原工作台…' 35 'rollback'
      $Rollback=Restore-PortableSwitch $Layout $Switch
    }
    $script:ActiveProgramRoot=$Layout.Active
    $InstalledExecutable=Join-Path $Layout.Active $ExecutableName
    $Restored=$true
  } catch {
    $Restored=$false; $Rollback='failed'
    $FailureMessage+=" 恢复未完成：$($_.Exception.Message)。请保留安装目录并从原入口重试恢复。"
    Write-UpdateLog $FailureMessage
  }
  if ($Restored) {
    # Failed attempts may contain new user edits. Preserve them and the profile
    # snapshot even after rollback; do not silently discard diagnostic material.
    if (Test-Path -LiteralPath $InstalledExecutable -PathType Leaf) {
      $RecoveryProcess = $null
      $RecoveryLog = Join-Path ([IO.Path]::GetDirectoryName($PlanPath)) 'rollback-start.log'
      $RecoveryMarker = "$PlanPath.rollback-healthy.json"
      try {
        $PreviousVersion = $ExpectedBaseVersion
        $PreviousManifestPath = Join-Path $Layout.Active 'resources\pangea-manifest.json'
        if (Test-Path -LiteralPath $PreviousManifestPath -PathType Leaf) {
          try {
            $RecordedVersion = [string]((Get-Content -LiteralPath $PreviousManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json).product.version)
            if (-not [string]::IsNullOrWhiteSpace($RecordedVersion)) { $PreviousVersion = $RecordedVersion }
          }
          catch { Write-UpdateLog "Could not read restored version metadata: $($_.Exception.Message)" }
        }
        # Publish the failure before the restored Desktop loads its update status.
        Write-UpdateResult 'failed' ("$FailureMessage 原版本文件已保留，正在确认工作台恢复启动。") $Rollback
        Set-UpdateStage '原版本文件已保留，正在重新启动工作台…' 36 'rollback-start'
        $RecoveryProcess = Start-PortableDesktop $InstalledExecutable $RecoveryMarker $RecoveryLog
        Wait-PortableDesktopHealthy $RecoveryProcess $RecoveryMarker $PreviousVersion -TimeoutSeconds $StartupHealthTimeoutSeconds -Stage 'rollback-health' -Percent 36 -LaunchLog $RecoveryLog | Out-Null
        $FailureMessage+=' 原版本文件已保留，工作台已重新启动并确认就绪。'
      } catch {
        $FailureMessage+=" 原版本文件已保留，但工作台恢复启动未确认：$($_.Exception.Message) 启动日志：$RecoveryLog（另见 .stdout / .stderr）。"
        Write-UpdateLog $FailureMessage
      } finally {
        # Never kill a restored Desktop that is still starting after the timeout.
        if ($RecoveryProcess) { $RecoveryProcess.Dispose() }
      }
    } else { $FailureMessage+=' 未找到可启动的原版本程序，请查看日志。' }
  }
  $FailureMessage="升级失败。$FailureMessage"
  Write-UpdateResult 'failed' $FailureMessage $Rollback
  Write-UpdateProgress -State failed -Stage 'failed' -Message $FailureMessage -Percent 35 -Rollback $Rollback
  exit 1
} finally {
  try { Stop-UpdateHandleServer } catch { Write-UpdateLog "Handle inspector final cleanup: $($_.Exception.Message)" }
  # Best effort only: failures here must not erase the true terminal outcome.
  if ($InstallLock) { $InstallLock.Dispose() }
}
