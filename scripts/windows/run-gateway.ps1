[CmdletBinding()]
param()
. (Join-Path $PSScriptRoot 'common.ps1')
$argv=[Environment]::GetCommandLineArgs()
$fileIx=[Array]::IndexOf(([string[]]@($argv|ForEach-Object {$_.ToLowerInvariant()})),'-file')
if($fileIx -lt 0 -or $fileIx+1 -ge $argv.Length -or [IO.Path]::GetFullPath($argv[$fileIx+1]) -ine $GatewayLauncher){
    throw 'Use the scheduled task, or start a fresh powershell.exe -NoProfile -File with the absolute run-gateway.ps1 path. Existing shells are never attached to the service job.'
}
$logdir=Join-Path $GatewayDir 'logs'
[IO.Directory]::CreateDirectory($logdir)|Out-Null
if(((Get-Item -LiteralPath $logdir).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw 'Linked service log directory refused.'}
$log=Join-Path $logdir 'service.log'
function Add-ServiceEvent([string]$line) {
    if([IO.File]::Exists($log) -and (Get-Item -LiteralPath $log).Length -ge 1048576){
        Move-Item -LiteralPath $log -Destination ($log+'.previous') -Force
    }
    [IO.File]::AppendAllText($log,([DateTime]::UtcNow.ToString('o')+' '+$line+[Environment]::NewLine))
}
# The hidden task discards console output, so record any failure before exiting.
trap {
    try{Add-ServiceEvent ('FAILED: '+$_.Exception.Message+' at '+$_.InvocationInfo.PositionMessage)}catch{}
    exit 1
}
$profileValues=Get-GatewayProfile
$hosted=([string]$profileValues.profile) -ceq 'hosted'
$listenPort=[string]$profileValues.env.PORT
if($hosted){
    Assert-HostedTunnel -PublicBaseUrl ([string]$profileValues.env.GEMINI_WORKSPACE_PUBLIC_BASE_URL) -Port $listenPort
}else{
    Assert-NoForward
}
if(!(Test-Path -LiteralPath (Join-Path $GatewayDir 'auth.json') -PathType Leaf)){throw 'Owner must initialise OAuth first.'}
Add-Type -Path (Join-Path $PSScriptRoot 'owned-job.cs')
[GatewayOwnedJob]::Bind()
# No token or shell snippet from the interactive environment is forwarded to the gateway.
foreach($k in @([Environment]::GetEnvironmentVariables().Keys)){
    if($k -match '^(?:GEMINI_WORKSPACE_|SYNREX_CORE_)'){[Environment]::SetEnvironmentVariable($k,$null,'Process')}
}
foreach($k in $profileValues.env.PSObject.Properties){[Environment]::SetEnvironmentVariable($k.Name,[string]$k.Value,'Process')}
$env:GEMINI_WORKSPACE_CONFIG_DIR=$GatewayDir
$env:GEMINI_WORKSPACE_LISTEN_PORT=$listenPort
if(!$hosted){$env:GEMINI_WORKSPACE_AGY_WORKSPACE=@($env:GEMINI_WORKSPACE_ALLOWED_ROOTS -split ';')[0].Trim()}
Protect-GatewayState
# Hosted only: the gateway's structured JSON lines are private audit records; persist them
# per day under the owner-only logs directory. Restricted stays discard-only.
function Add-GatewayRawLine([string]$line) {
    $path=Join-Path $logdir ('service-{0:yyyyMMdd}.log' -f [DateTime]::Now)
    [IO.File]::AppendAllText($path,$line+[Environment]::NewLine)
}
function Limit-GatewayLogs {
    # Keep at most 14 day files and 64 MiB total of service-*.log; prune oldest first.
    $files=@(Get-ChildItem -LiteralPath $logdir -Filter 'service-*.log' | Sort-Object Name)
    if(!$files.Count){return}
    $sum=($files|Measure-Object Length -Sum).Sum
    $bytes=if($sum){[long]$sum}else{0}
    while($files.Count -gt 1 -and ($files.Count -gt 14 -or $bytes -gt 64MB)){
        $bytes-=$files[0].Length
        Remove-Item -LiteralPath $files[0].FullName -Force
        $files=@($files|Select-Object -Skip 1)
    }
}
if($hosted){Limit-GatewayLogs}
Set-Location -LiteralPath $GatewayRepo
$node=(Get-Command node.exe -CommandType Application |Select-Object -First 1).Source
if($hosted){Add-ServiceEvent ('Starting hosted gateway on loopback:'+$listenPort+'.')}else{Add-ServiceEvent 'Starting restricted loopback gateway.'}
$records=0
$old=$ErrorActionPreference
try{
    $ErrorActionPreference='Continue'
    # Restricted: raw output may contain credentials, file contents or client input; record only
    # a positive allowlisted startup marker and the count, never the original lines. Hosted: the
    # gateway's own logging config is the privacy control, so the JSON lines are persisted as-is.
    $ready='gemini-workspace agy-bridge listening on http://127.0.0.1:'+$listenPort+'/mcp'
    & $node --import ./bin/silence-sqlite-warning.js ./dist/cli.js serve 2>&1 | ForEach-Object {
        $records++
        $s=[string]$_
        if($hosted){Add-GatewayRawLine $s}
        if($s -ceq $ready){Add-ServiceEvent ('Listening on loopback:'+$listenPort+'.')}
    }
    $exitCode=$LASTEXITCODE
}finally{$ErrorActionPreference=$old}
if($hosted){Add-ServiceEvent ('Node exited: '+[int]$exitCode+'; persisted raw output records: '+$records)}
else{Add-ServiceEvent ('Node exited: '+[int]$exitCode+'; discarded raw output records: '+$records)}
exit $exitCode
