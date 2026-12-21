$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$Updater=Join-Path $PSScriptRoot '../build/apply-portable-update.ps1'
$Tokens=$null; $Errors=$null
$Ast=[Management.Automation.Language.Parser]::ParseFile($Updater,[ref]$Tokens,[ref]$Errors)
if ($Errors.Count) { throw ($Errors | Out-String) }
foreach ($Function in $Ast.FindAll({param($Node) $Node -is [Management.Automation.Language.FunctionDefinitionAst]},$true)) { Invoke-Expression $Function.Extent.Text }
$Windows=[Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT
# Windows CI uses the real pinned directories and exclusive delete handles.
# On Linux substitute only the native calls, including the hard-link count.
if (-not $Windows) {
  Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Security.Cryptography;
public sealed class PangeaPortableFileIO : IDisposable {
  public static string Child(string root,string name) {
    foreach(string part in name.Replace('\\','/').Split('/'))
      if(part=="" || part=="." || part=="..") throw new IOException("Unsafe path");
    return Path.Combine(root,name);
  }
  public static string DirectoryIdentity(string path,bool links) {return path;}
  public static bool IsFile(string path) {return File.Exists(path);}
  public static PangeaPortableFileIO BeginReuse() {return new PangeaPortableFileIO();}
  public void PinExistingParent(string path) {
    for(var dir=Directory.GetParent(path);dir!=null;dir=dir.Parent)
      if ((dir.Attributes&FileAttributes.ReparsePoint)!=0) throw new IOException("Link");
  }
  public void Dispose() {}
}
public static class PangeaSlotRetirement {
  public static string HardLink;
  public static void RemoveFile(string path,string hash,bool single) {
    if(!single || path==HardLink || (File.GetAttributes(path)&FileAttributes.ReparsePoint)!=0)
      throw new IOException("Link");
    using(var stream=File.Open(path,FileMode.Open,FileAccess.Read,FileShare.None))
      if(Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant()!=hash) throw new IOException("Changed file");
    File.Delete(path);
  }
}
'@
}
$Root=Join-Path ([IO.Path]::GetTempPath()) ('legacy-'+[guid]::NewGuid().ToString('N'))
$Install=Join-Path $Root '安装 [旧版]'
$Control=Join-Path $Install '.pangea-switch'
$LogPath=Join-Path $Root 'test.log'
$Layout=[pscustomobject]@{Root=$Install;Control=$Control;Generation=0;Current=$null}
$Manifest=Join-Path $Install 'resources/update/pangea-package-manifest.json'
$Exe=Join-Path $Install 'PANGEA Desktop.exe'
$Legacy=Join-Path $Control 'legacy.json'
$script:Probes=0
function Get-UpdateLockHolders { $script:Probes++; throw 'A process was scanned.' }
function Stop-UpdateHolder { $script:Probes++; throw 'A process was stopped.' }
function Get-Process { $script:Probes++; throw 'A process was queried.' }
function Put([string]$File,[string]$Text) {
  [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($File))
  [IO.File]::WriteAllText($File,$Text)
}
function Require-Text([string]$File,[string]$Text) {
  if ([IO.File]::ReadAllText($File) -cne $Text) { throw "Changed user or retained file: $File" }
}
$Link=Join-Path $Install 'resources/app/linked'
$Outside=Join-Path $Root 'elsewhere'
$Busy=$null
try {
  [void][IO.Directory]::CreateDirectory($Control)
  $Data=@{
    'PANGEA Desktop.exe'='electron'
    'resources/pangea-manifest.json'='{"product":{"version":"3.0.34"}}'
    'resources/app/index.js'='old'
    'resources/app/changed.js'='old'
    'resources/pangea-python/python.exe'='python'
    'resources/pangea-runtime/main.py'='main'
    'resources/update/pangea-launcher.exe'='keep-launcher'
    'resources.pak'='pak'
    'launch-root/dsh.md'='user'
    'local-skills/session.txt'='user'
    'versions/v222222222222/resources/app/index.js'='current'
    '.pangea-switch/note.txt'='keep'
    'unknown.txt'='unknown'
  }
  $Entries=@(foreach ($Name in $Data.Keys) {
    $File=Join-Path $Install $Name
    Put $File $Data[$Name]
    @{path=$Name;sha256=(Get-SwitchHash $File);size=[IO.FileInfo]::new($File).Length}
  })
  Put (Join-Path $Outside 'important.js') 'outside'
  Put (Join-Path $Install 'resources/app/user.js') 'unlisted'
  $Hard=Join-Path $Install 'resources/app/hard.js'
  New-Item -ItemType HardLink -Path $Hard -Target (Join-Path $Outside 'important.js') | Out-Null
  if (-not $Windows) { [PangeaSlotRetirement]::HardLink=$Hard }
  $LinkType=if ($Windows) { 'Junction' } else { 'SymbolicLink' }
  New-Item -ItemType $LinkType -Path $Link -Target $Outside | Out-Null
  $Hash=Get-SwitchHash $Hard
  $Entries+=@(
    @{path='resources/app/hard.js';sha256=$Hash;size=7}
    @{path='resources/app/linked/important.js';sha256=$Hash;size=7}
    @{path='resources/app/../../launch-root/dsh.md';sha256=(Get-SwitchHash (Join-Path $Install 'launch-root/dsh.md'));size=4}
  )
  $Tx=[pscustomobject]@{
    id=[guid]::NewGuid().ToString('N');candidate_id='v111111111111';source_id='legacy'
    source_identity=(Get-PortableRootIdentity $Install);original_sha256=(Get-SwitchHash $Exe)
    launcher_sha256=(Get-UpdateProfileHash ([Text.Encoding]::UTF8.GetBytes('launcher')))
  }
  Save-PortableLegacyReceipt $Layout $Tx
  if ([IO.File]::Exists($Legacy)) { throw 'Receipt written without a package manifest.' }
  Put $Manifest (@{product='PANGEA Desktop';version='3.0.34';schema_version=1;files=$Entries}|ConvertTo-Json -Depth 4)
  Put "$Manifest.sig" 'signature'
  Save-PortableLegacyReceipt $Layout $Tx
  if (-not [IO.File]::Exists($Legacy)) { throw "Receipt missing. $([IO.File]::ReadAllText($LogPath))" }
  $Backup=Join-Path $Control "$($Tx.id).original.exe"
  [IO.File]::Move($Exe,$Backup)
  Put $Exe 'launcher'
  $Layout.Current=[pscustomobject]@{active='v222222222222';previous=$Tx.candidate_id;generation=1}
  $Program=Join-Path $Install 'resources/app/index.js'
  Invoke-PortableLegacyCleanup $Layout
  Require-Text $Program 'old'
  $Layout.Current.generation=2
  $Layout.Current.previous='legacy'
  Invoke-PortableLegacyCleanup $Layout
  Require-Text $Program 'old'
  $Layout.Current.previous=$Tx.candidate_id
  foreach ($File in @($Manifest,"$Manifest.sig",$Exe,$Backup,(Join-Path $Install 'resources/pangea-manifest.json'))) {
    $Text=[IO.File]::ReadAllText($File)
    Put $File 'changed'
    Invoke-PortableLegacyCleanup $Layout
    Require-Text $Program 'old'
    Put $File $Text
  }
  Write-Output 'PASS: requires a second successful switch and the original installation, metadata, backup and launcher'
  $Changed=Join-Path $Install 'resources/app/changed.js'
  Put $Changed 'user-edit'
  $Python=Join-Path $Install 'resources/pangea-python/python.exe'
  $Busy=[IO.File]::Open($Python,'Open','Read','None')
  Invoke-PortableLegacyCleanup $Layout
  $Busy.Dispose(); $Busy=$null
  Require-Text $Python 'python'
  foreach ($Name in @('resources/app/index.js','resources.pak','resources/pangea-runtime/main.py')) {
    if ([IO.File]::Exists((Join-Path $Install $Name))) { throw "Missed obsolete $Name. $([IO.File]::ReadAllText($LogPath))" }
  }
  Invoke-PortableLegacyCleanup $Layout
  if ([IO.File]::Exists($Python)) { throw 'A released file was not retried.' }
  Require-Text $Changed 'user-edit'
  Require-Text $Exe 'launcher'
  Require-Text $Backup 'electron'
  Require-Text $Hard 'outside'
  Require-Text (Join-Path $Link 'important.js') 'outside'
  Require-Text (Join-Path $Install 'resources/app/user.js') 'unlisted'
  foreach ($Name in @('launch-root/dsh.md','local-skills/session.txt','versions/v222222222222/resources/app/index.js',
      '.pangea-switch/note.txt','unknown.txt','resources/update/pangea-launcher.exe','resources/pangea-manifest.json')) {
    Require-Text (Join-Path $Install $Name) $Data[$Name]
  }
  if ($script:Probes -or -not [IO.Directory]::Exists((Join-Path $Install 'resources/pangea-runtime'))) { throw 'Unexpected scan or subtree deletion.' }
  Write-Output 'PASS: only unchanged old program files were removed, locked files retried, links, other versions and user data retained'
} finally {
  if ($Busy) { $Busy.Dispose() }
  if ([IO.Directory]::Exists($Link)) { [IO.Directory]::Delete($Link,$false) }
  if ([IO.Directory]::Exists($Root)) { [IO.Directory]::Delete($Root,$true) }
}
$global:LASTEXITCODE=0
