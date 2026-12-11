Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
$GatewayName='GeminiWorkspaceGateway'
$GatewayMarker='GeminiWorkspaceGateway/native-local-v1'
$GatewayRepo=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$GatewayDir=Join-Path $env:USERPROFILE '.gemini-workspace'
$GatewayEnv=Join-Path $PSScriptRoot '.env'
$GatewayLauncher=Join-Path $PSScriptRoot 'run-gateway.ps1'
$GatewayPS=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$GatewayArgs='-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -File "'+$GatewayLauncher+'"'
function Get-GatewayTask {
    @(Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object {$_.TaskName -eq $GatewayName}) | Select-Object -First 1
}
function Assert-GatewayTaskOwner($Task) {
    $a=@($Task.Actions)
    $u=[Security.Principal.WindowsIdentity]::GetCurrent()
    $id=[string]$Task.Principal.UserId
    if ($id -ne $u.User.Value -and $id -ne $u.Name) {throw 'Task belongs to another user. No change.'}
    if ($Task.Description -cne $GatewayMarker -or $a.Count -ne 1 -or $a[0].Execute -ine $GatewayPS -or $a[0].Arguments -cne $GatewayArgs) {throw 'Different task or checkout already uses this name. No change.'}
}
function Get-GatewayProfile {
    $node=(Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    if($env:NODE_OPTIONS -or $env:NODE_PATH){throw 'Use a clean Node environment without NODE_OPTIONS or NODE_PATH.'}
    $result=& $node (Join-Path $PSScriptRoot 'profile.cjs') $GatewayEnv $GatewayDir $GatewayRepo
    if($LASTEXITCODE -ne 0 -or !$result){throw 'Local deployment profile did not pass preflight.'}
    return ($result | ConvertFrom-Json)
}
function Get-TailscaleBinary {
    $ts=Get-Command tailscale.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if(!$ts -and $env:ProgramFiles) { $path=Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'; if([IO.File]::Exists($path)){ $ts=Get-Item -LiteralPath $path } }
    if(!$ts){return $null}
    if($ts -is [IO.FileInfo]){return $ts.FullName};return $ts.Source
}
function Get-TailscaleLoginState {
    $exe=Get-TailscaleBinary
    if(!$exe){return 'not-installed'}
    try{
        $raw=(& $exe status --json 2>$null) -join ''
        if($LASTEXITCODE -ne 0 -or !$raw){return 'unknown'}
        $status=$raw|ConvertFrom-Json
        if($status.BackendState -ceq 'Running' -and $status.Self.Online -eq $true){return 'connected'}
        if($status.BackendState -ceq 'NeedsLogin'){return 'not-logged-in'}
        return 'offline-or-unknown'
    }catch{return 'unknown'}
}
function Get-TunnelSnapshot {
    $exe=Get-TailscaleBinary
    if(!$exe){return 'not-installed'}
    try {
       $json=(& $exe serve status --json 2>$null) -join ''
       if($LASTEXITCODE -ne 0 -or !$json){return 'unknown'}
       $parsed=$json|ConvertFrom-Json
       if(!$parsed){return 'unknown'}
       if($json -notmatch '^\s*\{\s*\}\s*$'){return 'configured-or-ambiguous'}
       return 'unconfigured'
    } catch {return 'unknown'}
}
function Assert-NoForward {
    $s=Get-TunnelSnapshot
    if($s -notin @('unconfigured','not-installed')){throw 'Tailscale forwarding exists or could not be verified absent. Local launch refused; review existing routes independently.'}
}
