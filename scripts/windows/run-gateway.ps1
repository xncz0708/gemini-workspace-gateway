[CmdletBinding()]
param()
. (Join-Path $PSScriptRoot 'common.ps1')
$argv=[Environment]::GetCommandLineArgs()
$fileIx=[Array]::IndexOf(([string[]]@($argv|ForEach-Object {$_.ToLowerInvariant()})),'-file')
if($fileIx -lt 0 -or $fileIx+1 -ge $argv.Length -or [IO.Path]::GetFullPath($argv[$fileIx+1]) -ine $GatewayLauncher){
    throw 'Use the scheduled task, or start a fresh powershell.exe -NoProfile -File with the absolute run-gateway.ps1 path. Existing shells are never attached to the service job.'
}
$profileValues=Get-GatewayProfile
Assert-NoForward
if(!(Test-Path -LiteralPath (Join-Path $GatewayDir 'auth.json') -PathType Leaf)){throw 'Owner must initialise OAuth first.'}
Add-Type -Path (Join-Path $PSScriptRoot 'owned-job.cs')
[GatewayOwnedJob]::Bind()
# No token or shell snippet from the interactive environment is forwarded to the gateway.
foreach($k in @([Environment]::GetEnvironmentVariables().Keys)){
    if($k -match '^(?:GEMINI_WORKSPACE_|SYNREX_CORE_)'){[Environment]::SetEnvironmentVariable($k,$null,'Process')}
}
foreach($k in $profileValues.PSObject.Properties){[Environment]::SetEnvironmentVariable($k.Name,[string]$k.Value,'Process')}
$env:GEMINI_WORKSPACE_CONFIG_DIR=$GatewayDir
$env:GEMINI_WORKSPACE_LISTEN_PORT='7676'
$env:GEMINI_WORKSPACE_AGY_WORKSPACE=@($env:GEMINI_WORKSPACE_ALLOWED_ROOTS -split ';')[0].Trim()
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
Set-Location -LiteralPath $GatewayRepo
$node=(Get-Command node.exe -CommandType Application |Select-Object -First 1).Source
Add-ServiceEvent 'Starting restricted loopback gateway.'
$records=0
$old=$ErrorActionPreference
try{
    $ErrorActionPreference='Continue'
    # Raw output may contain credentials, file contents or client input. Record only
    # a positive allowlisted startup marker and the count, never the original lines.
    & $node --import ./bin/silence-sqlite-warning.js ./dist/cli.js serve 2>&1 | ForEach-Object {
        $records++
        if([string]$_ -ceq 'gemini-workspace listening on http://127.0.0.1:7676/mcp'){Add-ServiceEvent 'Listening on loopback:7676.'}
    }
    $exitCode=$LASTEXITCODE
}finally{$ErrorActionPreference=$old}
Add-ServiceEvent ('Node exited: '+[int]$exitCode+'; discarded raw output records: '+$records)
exit $exitCode
