$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$Updater=Join-Path $PSScriptRoot '../build/apply-portable-update.ps1'
$Tokens=$null; $Errors=$null
$Ast=[Management.Automation.Language.Parser]::ParseFile($Updater,[ref]$Tokens,[ref]$Errors)
if ($Errors.Count) { throw ($Errors | Out-String) }
foreach ($Function in $Ast.FindAll({param($Node) $Node -is [Management.Automation.Language.FunctionDefinitionAst]},$true)) { Invoke-Expression $Function.Extent.Text }

# Exercise the same cleanup logic under pwsh on Linux, substituting only native
# filesystem APIs. Windows CI executes the actual file-disposition implementation.
$Windows=[Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT
if (-not $Windows) {
  Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Collections.Generic;
using System.Security.Cryptography;
public static class PangeaPortableFileIO {
  public static string Child(string root,string path) { return Path.Combine(root,path); }
  public static void AssertNoReparse(string path) {
    if ((File.GetAttributes(path) & FileAttributes.ReparsePoint)!=0) throw new IOException("Reparse point");
  }
  public static string DirectoryIdentity(string path,bool follow) {
    AssertNoReparse(path);
    return Path.GetFileName(path).Replace("retired-","");
  }
}
public static class PangeaPortableTree {
  public class Entry { public string Path,Kind,Hash; }
  public static string Hash(string path) {
    return Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(path))).ToLowerInvariant();
  }
  static void Visit(string root,string name,List<Entry> all) {
    foreach (var p in Directory.GetFileSystemEntries(name)) {
      var entry=new Entry { Path=Path.GetRelativePath(root,p) };
      all.Add(entry);
      if ((File.GetAttributes(p) & FileAttributes.ReparsePoint)!=0) entry.Kind="link-file";
      else if (Directory.Exists(p)) { entry.Kind="directory"; Visit(root,p,all); }
      else { entry.Kind="file"; entry.Hash=Hash(p); }
    }
  }
  public static List<Entry> Inventory(string root,bool hashes) {
    var all=new List<Entry>(); Visit(root,root,all); return all;
  }
}
public static class PangeaSlotRetirement {
  public static void RemoveFile(string path,string hash) {
    if (PangeaPortableTree.Hash(path)!=hash) throw new IOException("Changed file");
    File.Delete(path);
  }
  public static void RemoveEmpty(string path) { Directory.Delete(path,false); }
}
'@
}

Initialize-PortableFileIO
$Root=Join-Path ([IO.Path]::GetTempPath()) ('pangea-slots-'+[guid]::NewGuid().ToString('N'))
$Control=Join-Path $Root '.pangea-switch'
[void][IO.Directory]::CreateDirectory($Control)
$LogPath=Join-Path $Root 'test.log'
$script:Inspected=@()
$script:Busy=$true
function Get-UpdateLockHolders {
  param($Root,$TimeoutMilliseconds)
  $Id=[IO.Path]::GetFileName($Root)
  $script:Inspected+=$Id
  if ($Id -eq 'v000000000003' -and $script:Busy) { return [pscustomobject]@{Name='DSH';Id=321} }
  if ($Id -eq 'v000000000004') { throw 'Fixture scan failed' }
}
function New-TestSlot([int]$Number,[int]$Generation,[bool]$Committed=$true) {
  $Id='v'+$Number.ToString('D12')
  $Path=Get-VersionRoot $Root $Id
  [void][IO.Directory]::CreateDirectory((Join-Path $Path 'resources/update'))
  $Exe=Join-Path $Path 'PANGEA Desktop.exe'
  [IO.File]::WriteAllText($Exe,'test')
  $ManifestPath=Join-Path $Path 'resources/update/pangea-package-manifest.json'
  $Manifest=@{version='3.0.35';files=@(@{path='PANGEA Desktop.exe';sha256=(Get-SwitchHash $Exe)})}
  [IO.File]::WriteAllText($ManifestPath,($Manifest|ConvertTo-Json -Depth 4))
  [IO.File]::WriteAllText("$ManifestPath.sig",'signature')
  $Receipt=@{schema_version=1;id=$Id;version='3.0.35';generation=$Generation;committed=$Committed
    identity=[PangeaPortableFileIO]::DirectoryIdentity($Path,$false);manifest_sha256=(Get-SwitchHash $ManifestPath)
    signature_sha256=(Get-SwitchHash "$ManifestPath.sig")}
  Write-PortableTransactionJson (Join-Path $Control "$Id.json") $Receipt
  return $Path
}
try {
  $Layout=[pscustomobject]@{Root=$Root;Control=$Control;Current=[pscustomobject]@{active='v000000000001';previous='v000000000002';generation=6}}
  # Stale receipt generations alone must never authorize a live slot's removal.
  $A=New-TestSlot 1 0
  $B=New-TestSlot 2 0
  $BusySlot=New-TestSlot 3 0
  $NoScan=New-TestSlot 4 1
  $Edited=New-TestSlot 5 2
  [IO.File]::WriteAllText((Join-Path $Edited 'PANGEA Desktop.exe'),'user')
  $Custom=New-TestSlot 6 1
  [IO.File]::WriteAllText((Join-Path $Custom 'user.txt'),'user')
  $Candidate=New-TestSlot 7 1 $false
  $Recent=New-TestSlot 8 4
  $Eligible=New-TestSlot 9 3
  $Unknown=New-TestSlot 10 2
  [IO.File]::Delete((Join-Path $Control 'v000000000010.json'))
  $ExtraDir=New-TestSlot 11 1
  [void][IO.Directory]::CreateDirectory((Join-Path $ExtraDir 'untracked'))
  $WrongIdentity=New-TestSlot 12 1
  $IdentityPath=Join-Path $Control 'v000000000012.json'
  $Receipt=Get-SwitchRecord $IdentityPath
  $Receipt.identity='changed'
  Write-PortableTransactionJson $IdentityPath $Receipt
  $Signature=New-TestSlot 13 1
  [IO.File]::WriteAllText((Join-Path $Signature 'resources/update/pangea-package-manifest.json.sig'),'custom')
  $Linked=New-TestSlot 14 1
  $Link=Join-Path $Linked 'outside'
  $LinkType=if ($Windows) { 'Junction' } else { 'SymbolicLink' }
  New-Item -ItemType $LinkType -Path $Link -Target $Custom | Out-Null
  $Interrupted=New-TestSlot 15 2
  $Retiring=Join-Path $Control 'retired-v000000000015'
  [IO.Directory]::Move($Interrupted,$Retiring)
  [IO.File]::Delete((Join-Path $Retiring 'PANGEA Desktop.exe'))
  Invoke-PortableSlotCleanup $Layout
  if ([IO.Directory]::Exists($Eligible) -or [IO.Directory]::Exists($Retiring) -or [IO.File]::Exists((Join-Path $Control 'v000000000009.json'))) {
    throw "Verified obsolete or interrupted cleanup was not completed. $([IO.File]::ReadAllText($LogPath))"
  }
  foreach ($Slot in @($A,$B,$BusySlot,$NoScan,$Edited,$Custom,$Candidate,$Recent,$Unknown,$ExtraDir,$WrongIdentity,$Signature,$Linked)) {
    if (-not [IO.File]::Exists((Join-Path $Slot 'PANGEA Desktop.exe'))) { throw "Incorrectly reclaimed $Slot" }
  }
  if ('v000000000001' -in $script:Inspected -or 'v000000000002' -in $script:Inspected -or
      [IO.File]::ReadAllText((Join-Path $Custom 'user.txt')) -ne 'user') { throw 'Active slots or unknown files were touched.' }
  Write-Output 'PASS: old committed slots retire; active, fallback, occupied, modified, linked, unowned and failed inspection slots survive'
  $script:Busy=$false
  Invoke-PortableSlotCleanup $Layout
  if ([IO.Directory]::Exists($BusySlot) -or -not [IO.Directory]::Exists($NoScan)) { throw 'Deferred cleanup did not respect current handle state.' }
  Write-Output 'PASS: cleanup retries only after a holder releases; interrupted deletion resumes from the registered manifest'
} finally {
  if ((Get-Variable -Name Link -ErrorAction SilentlyContinue) -and [IO.Directory]::Exists($Link)) { [IO.Directory]::Delete($Link,$false) }
  if ([IO.Directory]::Exists($Root)) { [IO.Directory]::Delete($Root,$true) }
}
$global:LASTEXITCODE=0
