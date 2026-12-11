[CmdletBinding()]
param([switch]$StatusOnly)
. (Join-Path $PSScriptRoot 'common.ps1')
if($StatusOnly){
    Write-Output ('Tailscale client: '+(Get-TailscaleLoginState))
    Write-Output ('Existing Tailscale Serve configuration: '+(Get-TunnelSnapshot))
    Write-Output 'Publication policy: BLOCKED. No route, ACL, auth state or connector changed.'
    return
}
throw 'Public Funnel blocked: no independently verified isolated worker/egress policy in this port. OAuth and a workspace root are not a Windows isolation boundary. No endpoint was published.'
