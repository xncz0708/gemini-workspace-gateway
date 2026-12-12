# Copies the owner token from %USERPROFILE%\.gemini-workspace\auth.json to the clipboard
# for pasting into the Gemini consent page. The token is never written to a console,
# a file, or output in any form; only its length is reported.
[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$authPath=Join-Path $GatewayDir 'auth.json'
if(!(Test-Path -LiteralPath $authPath -PathType Leaf)){throw 'auth.json not found; initialise the gateway OAuth store first.'}
if(!(Test-OwnerOnlyAcl (Get-Acl -LiteralPath $authPath) $false)){throw 'auth.json is not owner-only; fix permissions before reading it.'}
$auth=[IO.File]::ReadAllText($authPath)|ConvertFrom-Json
$token=[string]$auth.ownerToken
if(!$token){throw 'auth.json has no ownerToken.'}
Set-Clipboard -Value $token
Write-Output ('Owner token copied to the clipboard ('+$token.Length+' characters). Paste it into the consent page; clear the clipboard afterwards if shared machines are a concern.')
