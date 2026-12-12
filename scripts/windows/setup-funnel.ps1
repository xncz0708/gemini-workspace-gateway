[CmdletBinding()]
param([switch]$StatusOnly)
. (Join-Path $PSScriptRoot 'common.ps1')
if($StatusOnly){
    Write-Output ('Tailscale client: '+(Get-TailscaleLoginState))
    Write-Output ('Existing Tailscale Serve configuration: '+(Get-TunnelSnapshot))
    try{
        $profileValues=Get-GatewayProfile
        if([string]$profileValues.profile -ceq 'hosted'){
            Assert-HostedTunnel -PublicBaseUrl ([string]$profileValues.env.GEMINI_WORKSPACE_PUBLIC_BASE_URL) -Port ([string]$profileValues.env.PORT)
            Write-Output ('Hosted Funnel precondition: matches '+[string]$profileValues.env.GEMINI_WORKSPACE_PUBLIC_BASE_URL+' -> http://127.0.0.1:'+[string]$profileValues.env.PORT)
        }else{
            Write-Output 'Hosted Funnel precondition: not applicable to the local-restricted profile.'
        }
    }catch{Write-Output ('Hosted Funnel precondition: mismatched or unverifiable ('+($_.Exception.Message -replace '\s+',' ')+')')}
    Write-Output 'Publication policy: this helper never publishes or retracts. No route, ACL, auth state or connector changed.'
    return
}
throw 'Tunnel unchanged: the Funnel already exists and install-task verifies it read-only; publishing or retracting routes stays a manual Tailscale operation. No endpoint was changed.'
