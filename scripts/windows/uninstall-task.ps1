[CmdletBinding(SupportsShouldProcess=$true)]
param()
. (Join-Path $PSScriptRoot 'common.ps1')
$task=Get-GatewayTask
if(!$task){Write-Output 'Task absent. No change.';return}
Assert-GatewayTaskOwner $task
if(!$PSCmdlet.ShouldProcess($GatewayName,'Disable, stop owned process tree and remove scheduled task')){return}
Disable-ScheduledTask -InputObject $task|Out-Null
$task=Get-GatewayTask
if($task){Assert-GatewayTaskOwner $task; Stop-ScheduledTask -InputObject $task}
$until=[DateTime]::UtcNow.AddSeconds(12)
do {Start-Sleep -Milliseconds 200; $task=Get-GatewayTask} while($task -and [string]$task.State -eq 'Running' -and [DateTime]::UtcNow -lt $until)
if($task -and [string]$task.State -eq 'Running'){throw 'Task still running; disabled, but not removed. No unrelated process was stopped.'}
if($task){Assert-GatewayTaskOwner $task; Unregister-ScheduledTask -InputObject $task -Confirm:$false}
if(Get-GatewayTask){throw 'Task removal did not read back.'}
Write-Output 'Removed owned task. Configuration, OAuth state and logs retained; no other tasks or routes changed.'
