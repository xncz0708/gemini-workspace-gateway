[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
foreach($f in Get-ChildItem -LiteralPath $PSScriptRoot -Filter '*.ps1'){
    $tok=$null;$err=$null
    [void][Management.Automation.Language.Parser]::ParseFile($f.FullName,[ref]$tok,[ref]$err)
    if($err.Count){throw ('Parser failed: '+$f.Name)}
}
Add-Type -Path (Join-Path $PSScriptRoot 'owned-job.cs')
function Get-ScheduledTask{[CmdletBinding()]param($TaskPath) if($global:GatewayOpsSyntheticForeign){[pscustomobject]@{TaskName='GeminiWorkspaceGateway';Principal=[pscustomobject]@{UserId='UNKNOWN'};Actions=@()}} }
function Register-ScheduledTask {throw 'unexpected scheduler write'}
function Stop-ScheduledTask {throw 'unexpected scheduler write'}
function Disable-ScheduledTask {throw 'unexpected scheduler write'}
function Unregister-ScheduledTask {throw 'unexpected scheduler write'}
function tailscale.exe {throw 'unexpected tunnel invocation'}
$global:GatewayOpsSyntheticForeign=$false
& (Join-Path $PSScriptRoot 'install-task.ps1') -WhatIf
& (Join-Path $PSScriptRoot 'uninstall-task.ps1') -WhatIf
$global:GatewayOpsSyntheticForeign=$true
foreach($op in 'install-task.ps1','uninstall-task.ps1'){
    $blocked=$false
    try{& (Join-Path $PSScriptRoot $op) -WhatIf}catch{$blocked=$_.Exception.Message -match 'another user'}
    if(!$blocked){throw ('Foreign task not refused: '+$op)}
}
$blocked=$false
try{& (Join-Path $PSScriptRoot 'setup-funnel.ps1')}catch{$blocked=$_.Exception.Message -like 'Public Funnel blocked*'}
if(!$blocked){throw 'Funnel did not fail closed'}
Remove-Variable GatewayOpsSyntheticForeign -Scope Global
Write-Output ('PASS: PowerShell '+$PSVersionTable.PSVersion+'; scripts parse; C# compiles; mocked Scheduler WhatIf/foreign collision and mandatory Funnel refusal.')
