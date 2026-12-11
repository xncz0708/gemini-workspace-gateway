[CmdletBinding(SupportsShouldProcess=$true)]
param()
. (Join-Path $PSScriptRoot 'common.ps1')
$existing=Get-GatewayTask
if($existing){Assert-GatewayTaskOwner $existing}
if(!$PSCmdlet.ShouldProcess($GatewayName,'Register local-only current-user logon task (do not start now)')){return}
$null=Get-GatewayProfile
if(!(Test-Path -LiteralPath (Join-Path $GatewayDir 'auth.json') -PathType Leaf)){throw 'Private auth.json missing; the owner must initialise it first. No task registered.'}
Assert-NoForward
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
Write-Output 'Registered current-user logon task. No immediate start requested.'
