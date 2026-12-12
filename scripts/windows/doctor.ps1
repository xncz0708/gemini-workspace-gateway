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
$cfg=$null
try{
    $cfg=Get-GatewayProfile
    if([string]$cfg.profile -ceq 'hosted'){
        Report 'Service profile' 'hosted: unrestricted tools; existing Funnel required'
        Report 'Hosted listen port' ([string]$cfg.env.PORT)
    }else{
        Report 'Validated workspace roots' @($cfg.env.GEMINI_WORKSPACE_ALLOWED_ROOTS -split ';').Length
        Report 'Desktop, backends, Code Mode' 'disabled in service profile'
    }
}catch{Report 'Service profile' 'failed; check examples, built port and profile settings';$failed=$true}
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
function Test-GatewayHealth([int]$Port,[bool]$ExpectCodeMode,[bool]$ExpectWebUi,[bool]$ExpectNoSkills){
    $listeners=@([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() |Where-Object Port -eq $Port)
    if(!$listeners.Count){throw 'no listener'}
    if(@($listeners|Where-Object {-not [Net.IPAddress]::IsLoopback($_.Address)}).Count){throw 'unexpected public listener'}
    $r=[Net.HttpWebRequest]::Create('http://127.0.0.1:'+$Port+'/healthz')
    $r.Proxy=$null;$r.UseDefaultCredentials=$false;$r.AllowAutoRedirect=$false;$r.Timeout=2000;$r.ReadWriteTimeout=2000
    $resp=$r.GetResponse()
    try {
        if([int]$resp.StatusCode -ne 200){throw 'unexpected status'}
        $reader=New-Object IO.StreamReader($resp.GetResponseStream()); $buf=New-Object 'char[]' 4097
        $n=$reader.ReadBlock($buf,0,$buf.Length);if($n -gt 4096){throw 'unexpected size'}
        $health=(-join $buf[0..($n-1)])|ConvertFrom-Json
        # Identity check without pinning a second copy of the display name: this
        # build's SERVER_DISPLAY_NAME is reported, not hard-coded here.
        if($health.ok -ne $true){throw 'unexpected endpoint'}
        if(-not $health.name -or $health.name -isnot [string]){throw 'unexpected endpoint'}
        if($health.codeMode -ne $ExpectCodeMode -or $health.webUi -ne $ExpectWebUi){throw 'unexpected subsystem state'}
        if($ExpectNoSkills -and $health.skillsCount -ne 0){throw 'unexpected skills'}
        return $health
    }finally{$resp.Dispose()}
}
if($cfg -and [string]$cfg.profile -ceq 'hosted'){
    Report 'Skills exposed by hosted profile' 'enabled (upstream discovery)'
    try{$h=Test-GatewayHealth ([int]$cfg.env.PORT) $true $true $false;Report 'Loopback service (hosted port)' ('healthy; name "'+[string]$h.name+'"; Code Mode and dashboard on')}catch{Report 'Loopback service (hosted port)' 'not verified (absent, unsafe listener or unexpected response)';$failed=$true}
    try{Assert-HostedTunnel -PublicBaseUrl ([string]$cfg.env.GEMINI_WORKSPACE_PUBLIC_BASE_URL) -Port ([string]$cfg.env.PORT);Report 'Hosted Funnel precondition' 'matches public URL, loopback proxy and Funnel'}catch{Report 'Hosted Funnel precondition' 'mismatched or unverifiable (read-only check)';$failed=$true}
    $be=Join-Path $GatewayDir 'mcp_backends.json'
    if([IO.File]::Exists($be)){
        try{
            $missing=@()
            foreach($backend in @((([IO.File]::ReadAllText($be))|ConvertFrom-Json).backends)){
                if($backend.command -and ![IO.File]::Exists([string]$backend.command)){$missing+=[string]$backend.id}
            }
            if($missing.Count){Report 'Backend commands' ('missing: '+($missing -join ', '));$failed=$true}
            else{Report 'Backend commands' 'present'}
        }catch{Report 'Backend commands' 'mcp_backends.json unreadable';$failed=$true}
    }else{Report 'Backend commands' 'no mcp_backends.json; aggregated MCP disabled by absence'}
}else{
    Report 'Skills exposed by local service profile' 0
    try{$h=Test-GatewayHealth 7676 $false $false $true;Report 'Loopback service' ('healthy; name "'+[string]$h.name+'"; no Code Mode or dashboard')}catch{Report 'Loopback service' 'not verified (absent, unsafe listener or unexpected response)';$failed=$true}
}
try{
    $task=Get-GatewayTask
    if($task){
        Assert-GatewayTaskOwner $task; Report 'Owned logon task' ([string]$task.State)
        $info=Get-ScheduledTaskInfo -TaskPath '\' -TaskName $GatewayName -ErrorAction SilentlyContinue
        if($info){Report 'Last task result' ([string]$info.LastTaskResult)}
    }
    else{Report 'Owned logon task' 'not registered'}
}catch{Report 'Owned logon task' 'could not verify; no changes'}
Report 'Tailscale client' (Get-TailscaleLoginState)
Report 'Tailscale Serve existing configuration' (Get-TunnelSnapshot)
if($cfg -and [string]$cfg.profile -ceq 'hosted'){Report 'Funnel/HTTPS' 'public exposure expected via the existing Funnel; verified read-only above'}
else{Report 'Funnel/HTTPS' 'public exposure prohibited; no public reachability probe'}
if($failed){exit 1}
