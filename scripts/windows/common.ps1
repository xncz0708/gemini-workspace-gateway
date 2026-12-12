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
function Test-GatewayTaskUser([string]$TaskUserId) {
    $u=[Security.Principal.WindowsIdentity]::GetCurrent()
    if ($TaskUserId -ceq $u.User.Value -or $TaskUserId -ieq $u.Name) {return $true}
    if ($TaskUserId -match '^S-1-[0-9-]+$') {return $false}
    # Task Scheduler may hand back a bare account name; resolve it to a SID before comparing.
    $qualified = if ($TaskUserId -match '\\') {$TaskUserId} else {Join-Path $env:COMPUTERNAME $TaskUserId}
    try {return (New-Object Security.Principal.NTAccount($qualified)).Translate([Security.Principal.SecurityIdentifier]).Value -ceq $u.User.Value} catch {return $false}
}
function Assert-GatewayTaskOwner($Task) {
    $a=@($Task.Actions)
    if (!(Test-GatewayTaskUser ([string]$Task.Principal.UserId))) {throw 'Task belongs to another user. No change.'}
    if ($Task.Description -cne $GatewayMarker -or $a.Count -ne 1 -or $a[0].Execute -ine $GatewayPS -or $a[0].Arguments -cne $GatewayArgs) {throw 'Different task or checkout already uses this name. No change.'}
}
function Get-GatewayProfile {
    $node=(Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    if($env:NODE_OPTIONS -or $env:NODE_PATH){throw 'Use a clean Node environment without NODE_OPTIONS or NODE_PATH.'}
    $result=& $node (Join-Path $PSScriptRoot 'profile.cjs') $GatewayEnv $GatewayDir $GatewayRepo
    if($LASTEXITCODE -ne 0 -or !$result){throw 'Service profile did not pass preflight.'}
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
function Assert-HostedTunnel {
    param([string]$PublicBaseUrl,[string]$Port,[string]$SnapshotFile)
    if(!$PublicBaseUrl -or !$Port){throw 'Hosted tunnel precondition needs the public URL and port from the profile.'}
    $raw=$null
    if($SnapshotFile){
        if(!(Test-Path -LiteralPath $SnapshotFile -PathType Leaf)){throw 'Tunnel snapshot fixture missing.'}
        $raw=[IO.File]::ReadAllText($SnapshotFile)
    }else{
        $exe=Get-TailscaleBinary
        if(!$exe){throw 'Tailscale client not found; hosted launch refused.'}
        $raw=(& $exe serve status --json 2>$null) -join ''
        if($LASTEXITCODE -ne 0 -or !$raw){throw 'Tailscale serve status unavailable; hosted launch refused.'}
    }
    $tmp=[IO.Path]::GetTempFileName()
    try{
        [IO.File]::WriteAllText($tmp,$raw)
        $node=(Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
        $verdict=(& $node (Join-Path $PSScriptRoot 'profile.cjs') --tunnel $tmp $PublicBaseUrl $Port 2>&1) -join ' '
        if($LASTEXITCODE -ne 0){throw ('Hosted tunnel precondition refused: '+$verdict.Trim())}
    }finally{[IO.File]::Delete($tmp)}
}
function Test-OwnerOnlyAcl($Acl,[bool]$IsContainer) {
    $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $rules=@($Acl.Access)
    if(!$Acl.AreAccessRulesProtected -or $rules.Count -ne 1){return $false}
    $inherit=if($IsContainer){'ContainerInherit, ObjectInherit'}else{'None'}
    $rule=$rules[0]
    try{$ruleSid=$rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value}catch{return $false}
    return $ruleSid -ceq $sid -and $rule.AccessControlType -eq 'Allow' -and
        [string]$rule.InheritanceFlags -ceq $inherit -and [string]$rule.PropagationFlags -ceq 'None' -and
        ([int]$rule.FileSystemRights -band 0x1F01FF) -eq 0x1F01FF
}
function Protect-OwnerOnly([string]$Path) {
    $isContainer=Test-Path -LiteralPath $Path -PathType Container
    if(Test-OwnerOnlyAcl (Get-Acl -LiteralPath $Path) $isContainer){return}
    # Write the access list alone through .NET. The Set-Acl cmdlet asks for SeSecurityPrivilege
    # whenever the target is already protected, and reports "privilege not held" (fatally, under
    # Stop) on every non-elevated start after the first, even though its write succeeds.
    $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $inherit=if($isContainer){'OICI;'}else{';'}
    $item=if($isContainer){New-Object IO.DirectoryInfo($Path)}else{New-Object IO.FileInfo($Path)}
    if($isContainer){$descriptor=New-Object Security.AccessControl.DirectorySecurity}else{$descriptor=New-Object Security.AccessControl.FileSecurity}
    $descriptor.SetSecurityDescriptorSddlForm(('D:PAI(A;{0}FA;;;{1})' -f $inherit,$sid),[Security.AccessControl.AccessControlSections]::Access)
    if($PSVersionTable.PSEdition -eq 'Core'){[IO.FileSystemAclExtensions]::SetAccessControl($item,$descriptor)}else{$item.SetAccessControl($descriptor)}
    if(!(Test-OwnerOnlyAcl (Get-Acl -LiteralPath $Path) $isContainer)){throw ('Could not restrict permissions on '+$Path)}
}
function Protect-GatewayState {
    foreach($d in @($GatewayDir,(Join-Path $GatewayDir 'state'),(Join-Path $GatewayDir 'logs'))){
        if(!(Test-Path -LiteralPath $d -PathType Container)){[void][IO.Directory]::CreateDirectory($d)}
        Protect-OwnerOnly $d
    }
    foreach($f in 'auth.json','config.jsonc','mcp_backends.json'){
        $fp=Join-Path $GatewayDir $f
        if(Test-Path -LiteralPath $fp -PathType Leaf){Protect-OwnerOnly $fp}
    }
}
