[CmdletBinding()]
param([string]$FixtureDir,[switch]$JobOwner,[switch]$Leaf)
$ErrorActionPreference='Stop'
$shell=(Get-Process -Id $PID).Path
if($JobOwner -or $Leaf){
    if(!$FixtureDir -or [IO.Path]::GetDirectoryName($FixtureDir) -ine [IO.Path]::GetTempPath().TrimEnd('\') -or [IO.Path]::GetFileName($FixtureDir) -notmatch '^gemini-job-[0-9a-f]{32}$'){throw 'Invalid synthetic directory.'}
}
if($Leaf){[IO.File]::WriteAllText((Join-Path $FixtureDir 'ready'),[string]$PID);Start-Sleep -Seconds 8;[IO.File]::WriteAllText((Join-Path $FixtureDir 'unexpected'),'1');exit 0}
if($JobOwner){
    Add-Type -Path (Join-Path $PSScriptRoot 'owned-job.cs');[GatewayOwnedJob]::Bind()
    $argsLine='-NoLogo -NoProfile -NonInteractive -File "'+$PSCommandPath+'" -Leaf -FixtureDir "'+$FixtureDir+'"'
    $child=Start-Process -FilePath $shell -ArgumentList $argsLine -WindowStyle Hidden -PassThru
    $until=[DateTime]::UtcNow.AddSeconds(6)
    while(!(Test-Path -LiteralPath (Join-Path $FixtureDir 'ready')) -and [DateTime]::UtcNow -lt $until){Start-Sleep -Milliseconds 60}
    if($child.HasExited -or !(Test-Path -LiteralPath (Join-Path $FixtureDir 'ready'))){exit 2}
    exit 0
}
$dir=Join-Path ([IO.Path]::GetTempPath()) ('gemini-job-'+[Guid]::NewGuid().ToString('n'))
[IO.Directory]::CreateDirectory($dir)|Out-Null
try{
    $argsLine='-NoLogo -NoProfile -NonInteractive -File "'+$PSCommandPath+'" -JobOwner -FixtureDir "'+$dir+'"'
    $parent=Start-Process -FilePath $shell -ArgumentList $argsLine -WindowStyle Hidden -PassThru
    if(!$parent.WaitForExit(12000) -or $parent.ExitCode -ne 0){throw 'Synthetic job owner failed or timed out. Live gateway not started.'}
    $leafPid=[int]([IO.File]::ReadAllText((Join-Path $dir 'ready')))
    $until=[DateTime]::UtcNow.AddSeconds(2)
    do {$child=Get-Process -Id $leafPid -ErrorAction SilentlyContinue; if($child){Start-Sleep -Milliseconds 50}} while($child -and [DateTime]::UtcNow -lt $until)
    if($child -or [IO.File]::Exists((Join-Path $dir 'unexpected'))){throw 'Synthetic worker survived job owner; no other process will be killed.'}
    Write-Output 'PASS: verified synthetic child alive before wrapper exit and gone after; no task, listener, or production process touched.'
}finally{
    foreach($name in 'ready','unexpected'){$fp=Join-Path $dir $name;if([IO.File]::Exists($fp)){[IO.File]::Delete($fp)}}
    [IO.Directory]::Delete($dir,$false)
}
