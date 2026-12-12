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
try{& (Join-Path $PSScriptRoot 'setup-funnel.ps1')}catch{$blocked=$_.Exception.Message -like 'Tunnel unchanged*'}
if(!$blocked){throw 'Funnel did not fail closed'}
Remove-Variable GatewayOpsSyntheticForeign -Scope Global
# Hosted paths: load common.ps1's functions with their file scope (body is assignments only).
. (Join-Path $PSScriptRoot 'common.ps1')
# Task-owner identities: SID, DOMAIN\user and bare user all accepted; others refused.
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
$bareName=$identity.Name.Split('\')[-1]
foreach($form in @($identity.User.Value,$identity.Name,$bareName)){
    if(!(Test-GatewayTaskUser $form)){throw ('Own principal refused: '+$form)}
    $fake=[pscustomobject]@{Principal=[pscustomobject]@{UserId=$form};Description=$GatewayMarker;Actions=@([pscustomobject]@{Execute=$GatewayPS;Arguments=$GatewayArgs})}
    Assert-GatewayTaskOwner $fake
}
foreach($foreign in @('DefinitelyNotARealUser4242','S-1-5-18')){
    if(Test-GatewayTaskUser $foreign){throw ('Foreign principal accepted: '+$foreign)}
    $fake=[pscustomobject]@{Principal=[pscustomobject]@{UserId=$foreign};Description=$GatewayMarker;Actions=@([pscustomobject]@{Execute=$GatewayPS;Arguments=$GatewayArgs})}
    $refused=$false
    try{Assert-GatewayTaskOwner $fake}catch{$refused=$_.Exception.Message -match 'another user'}
    if(!$refused){throw ('Foreign task not refused by owner check: '+$foreign)}
}
# Tunnel parser fixtures (file snapshots only; no Tailscale call, no listener).
$fx=Join-Path ([IO.Path]::GetTempPath()) ('gw-tunnel-'+[Guid]::NewGuid().ToString('n'))
[void][IO.Directory]::CreateDirectory($fx)
try{
    $hostFix='gw-fixture.example.ts.net'
    $ok='{"TCP":{"443":{"HTTPS":true}},"Web":{"'+$hostFix+':443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:7693"}}}},"AllowFunnel":{"'+$hostFix+':443":true}}'
    $wrongPort=$ok.Replace('7693','7694')
    $noFunnel=$ok.Replace(':443":true}',':443":false}')
    $empty='{}'
    [IO.File]::WriteAllText((Join-Path $fx 'ok.json'),$ok)
    [IO.File]::WriteAllText((Join-Path $fx 'wrong-port.json'),$wrongPort)
    [IO.File]::WriteAllText((Join-Path $fx 'no-funnel.json'),$noFunnel)
    [IO.File]::WriteAllText((Join-Path $fx 'empty.json'),$empty)
    Assert-HostedTunnel -PublicBaseUrl ('https://'+$hostFix) -Port 7693 -SnapshotFile (Join-Path $fx 'ok.json')
    $seen=@{}
    foreach($case in @(@('wrong-port.json','another port'),@('no-funnel.json','funnel off'),@('empty.json','unknown status'))){
        $threw=$false
        try{Assert-HostedTunnel -PublicBaseUrl ('https://'+$hostFix) -Port 7693 -SnapshotFile (Join-Path $fx $case[0])}catch{$threw=$true;$seen[$case[1]]=$true}
        if(!$threw){throw ('Tunnel fixture not refused: '+$case[0])}
    }
    if($seen.Count -ne 3){throw 'Tunnel refusal cases did not all run.'}
}finally{[IO.Directory]::Delete($fx,$true)}
Write-Output ('PASS: PowerShell '+$PSVersionTable.PSVersion+'; scripts parse; C# compiles; mocked Scheduler WhatIf/foreign collision; SID-based owner matrix; tunnel fixtures; mandatory tunnel-unchanged refusal.')
