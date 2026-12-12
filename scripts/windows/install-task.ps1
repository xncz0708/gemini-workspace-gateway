[CmdletBinding(SupportsShouldProcess=$true)]
param([switch]$Start)
. (Join-Path $PSScriptRoot 'common.ps1')
$existing=Get-GatewayTask
if($existing){Assert-GatewayTaskOwner $existing}
if(!$PSCmdlet.ShouldProcess($GatewayName,'Register current-user logon task (do not start now)')){return}
$profileValues=Get-GatewayProfile
$hosted=([string]$profileValues.profile) -ceq 'hosted'
if(!(Test-Path -LiteralPath (Join-Path $GatewayDir 'auth.json') -PathType Leaf)){throw 'Private auth.json missing; the owner must initialise it first. No task registered.'}
if($hosted){
    Assert-HostedTunnel -PublicBaseUrl ([string]$profileValues.env.GEMINI_WORKSPACE_PUBLIC_BASE_URL) -Port ([string]$profileValues.env.PORT)
}else{
    Assert-NoForward
}
Protect-GatewayState
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
$principal=New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
$trigger=New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
$act=New-ScheduledTaskAction -Execute $GatewayPS -Argument $GatewayArgs -WorkingDirectory $GatewayRepo
$settings=New-ScheduledTaskSettingsSet -Hidden -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
$task=New-ScheduledTask -Action $act -Trigger $trigger -Settings $settings -Principal $principal -Description $GatewayMarker
if($existing){Register-ScheduledTask -TaskPath '\' -TaskName $GatewayName -InputObject $task -Force|Out-Null}
else{Register-ScheduledTask -TaskPath '\' -TaskName $GatewayName -InputObject $task |Out-Null}
$verified=Get-GatewayTask
if(!$verified){throw 'Task registration did not read back.'}
Assert-GatewayTaskOwner $verified
if($Start){
    if(!$PSCmdlet.ShouldProcess($GatewayName,'Start the registered task now')){return}
    Start-ScheduledTask -TaskPath '\' -TaskName $GatewayName
    Write-Output 'Registered current-user logon task and requested start.'
}else{
    Write-Output 'Registered current-user logon task. No immediate start requested.'
}
