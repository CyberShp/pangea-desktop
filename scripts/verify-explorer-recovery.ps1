$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$Updater = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../build/apply-portable-update.ps1'))
$Tokens=$null; $Errors=$null
$Ast = [Management.Automation.Language.Parser]::ParseFile($Updater, [ref]$Tokens, [ref]$Errors)
if ($Errors.Count) { throw ($Errors | Out-String) }
foreach ($Function in $Ast.FindAll({param($Node) $Node -is [Management.Automation.Language.FunctionDefinitionAst]}, $true)) { Invoke-Expression $Function.Extent.Text }

# No GUI automation or real Explorer shutdown. Exercise the exact Windows
# shell path that previously triggered the automatic shell restart exception.
$WindowsRoot=if ($env:SystemRoot) { $env:SystemRoot } else { [IO.Path]::GetTempPath() }
$script:ActiveProgramRoot=Join-Path $WindowsRoot 'PANGEA'
$script:Shell=[pscustomobject]@{
  Id=231; Created=123456; Name='explorer'; Executable=(Join-Path $WindowsRoot 'explorer.exe')
  SameUser=$true; Critical=$false; Session=[Diagnostics.Process]::GetCurrentProcess().SessionId
}
$script:OwnedUpdateProcesses=@($script:Shell)
if ((Get-UpdateHolderPolicy $script:Shell $script:OwnedUpdateProcesses @() @()) -ne 'protected') {
  throw 'An Explorer instance must never be considered a product runtime.'
}
$script:Mutations=0
function Write-UpdateLog { param($Message) }
function Set-UpdateStage { param($Message,$Percent,$Stage) }
function Get-UpdateLockHolders { param($Root,$TimeoutMilliseconds) $script:Shell }
function Stop-UpdateHolder { $script:Mutations++ }
function Close-InstallationExplorerWindows { $script:Mutations++ }
function Start-ExplorerRecovery { $script:Mutations++ }
foreach ($Pass in 1..3) {
  $Report=Resolve-UpdateDirectoryLocks $script:ActiveProgramRoot
  if ($script:Mutations -or -not $Report.Detail.Contains('explorer (PID 231)')) {
    throw 'Explorer must stay open and appear in legacy lock diagnostics.'
  }
}
if ($Ast.Extent.Text -match 'Shell\.Application|Start-ExplorerRecovery|Watch-ExplorerRecovery|Close-InstallationExplorerWindows|Restore-ExplorerShell') {
  throw 'An Explorer close or restart path remains in the portable update helper.'
}
Write-Output 'PASS: Explorer windows and shell stay active during repeated recovery diagnostics'
$global:LASTEXITCODE=0
