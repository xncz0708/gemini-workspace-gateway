[CmdletBinding()]
param()
. (Join-Path $PSScriptRoot 'common.ps1')
function Report($name,$value){Write-Output ('{0}: {1}' -f $name,$value)}
$failed=$false
foreach($tool in 'node.exe','pnpm','git.exe','rg.exe','powershell.exe','pwsh.exe','agy.exe','pandoc.exe'){
    $cmd=Get-Command $tool -ErrorAction SilentlyContinue|Select-Object -First 1
    if($cmd){Report $tool 'found'}else{
        Report $tool $(if($tool -in @('agy.exe','pandoc.exe','pwsh.exe')){'optional; not found'}else{'not found'})
    }
}
$node=Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue|Select-Object -First 1
if($node -and !$env:NODE_OPTIONS -and !$env:NODE_PATH){
    $v=& $node.Source -p 'process.versions.node'
    if($LASTEXITCODE -eq 0 -and $v -match '^[0-9]+\.[0-9]+\.[0-9]+$'){
        $ver=[version]$v; Report 'Node' ($v+' (requires >=22.19 <27)')
        if($ver -lt [version]'22.19' -or $ver.Major -ge 27){$failed=$true}
    }else{$failed=$true}
    & $node.Source --disable-warning=ExperimentalWarning -e "new (require('node:sqlite').DatabaseSync)(':memory:').close()" *> $null
    if($LASTEXITCODE -eq 0){Report 'SQLite memory probe' 'passed'}else{Report 'SQLite memory probe' 'failed';$failed=$true}
}else{Report 'Node runtime' 'missing or unsafe inherited loader';$failed=$true}
Report 'dist/cli.js' (Test-Path -LiteralPath (Join-Path $GatewayRepo 'dist\cli.js') -PathType Leaf)
try{$cfg=Get-GatewayProfile; Report 'Validated workspace roots' @($cfg.GEMINI_WORKSPACE_ALLOWED_ROOTS -split ';').Length; Report 'Desktop, backends, Code Mode' 'disabled in service profile'}
catch{Report 'Service profile' 'failed; check examples, built port and explicit roots';$failed=$true}
Report 'Owner password location (never read)' (Join-Path $GatewayDir 'auth.json')
Report 'Owner file present' (Test-Path -LiteralPath (Join-Path $GatewayDir 'auth.json') -PathType Leaf)
$db=Join-Path $GatewayDir 'state\gemini-workspace.sqlite'
try{
    $handle=[IO.File]::Open($db,[IO.FileMode]::Open,[IO.FileAccess]::Read,([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete));$handle.Dispose()
    Report 'OAuth database' 'readable by OS; private records not inspected'
}catch{Report 'OAuth database' 'not readable or not initialised'}
$count=0
foreach($rel in '.agents\skills','.claude\skills','.codex\skills','.gemini-workspace\skills'){
    $d=Join-Path $env:USERPROFILE $rel
    if([IO.Directory]::Exists($d)){
        foreach($item in @(Get-ChildItem -LiteralPath $d -Directory -ErrorAction SilentlyContinue)){
            if($item.Name -notlike '.*' -and !(($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) -and [IO.File]::Exists((Join-Path $item.FullName 'SKILL.md'))){$count++}
        }
    }
}
Report 'Installed skill files (unlinked folders; contents not read)' $count
Report 'Skills exposed by local service profile' 0
try{
    $task=Get-GatewayTask
    if($task){Assert-GatewayTaskOwner $task; Report 'Owned logon task' ([string]$task.State)}
    else{Report 'Owned logon task' 'not registered'}
}catch{Report 'Owned logon task' 'could not verify; no changes'}
Report 'Tailscale client' (Get-TailscaleLoginState)
Report 'Tailscale Serve existing configuration' (Get-TunnelSnapshot)
Report 'Funnel/HTTPS' 'public exposure prohibited; no public reachability probe'
try{
    $listeners=@([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() |Where-Object Port -eq 7676)
    if(!$listeners.Count){throw 'no listener'}
    if(@($listeners|Where-Object {-not [Net.IPAddress]::IsLoopback($_.Address)}).Count){throw 'unexpected public listener'}
    $r=[Net.HttpWebRequest]::Create('http://127.0.0.1:7676/healthz')
    $r.Proxy=$null;$r.UseDefaultCredentials=$false;$r.AllowAutoRedirect=$false;$r.Timeout=2000;$r.ReadWriteTimeout=2000
    $resp=$r.GetResponse()
    try {
        if([int]$resp.StatusCode -ne 200){throw 'unexpected status'}
        $reader=New-Object IO.StreamReader($resp.GetResponseStream()); $buf=New-Object 'char[]' 4097
        $n=$reader.ReadBlock($buf,0,$buf.Length);if($n -gt 4096){throw 'unexpected size'}
        $health=(-join $buf[0..($n-1)])|ConvertFrom-Json
        if($health.name -cne 'gemini-workspace' -or $health.ok -ne $true -or $health.codeMode -ne $false -or $health.webUi -ne $false -or $health.skillsCount -ne 0){throw 'unexpected endpoint'}
        Report 'Loopback service' 'healthy; no Code Mode or dashboard'
    }finally{$resp.Dispose()}
}catch{Report 'Loopback service' 'not verified (absent, unsafe listener or unexpected response)';$failed=$true}
if($failed){exit 1}
