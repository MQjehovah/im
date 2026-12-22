param(
    [string]$BaseHref = "/im/m/",
    [string]$Origin = "https://ai.xzrobot.com"
)

# Build the Flutter Web app for the external address:
# https://ai.xzrobot.com/im/m/
# SSO redirect URI must be registered in the SSO "im" client redirect_uris.
$ErrorActionPreference = "Stop"
if (-not $BaseHref.StartsWith("/")) { $BaseHref = "/$BaseHref" }
if (-not $BaseHref.EndsWith("/")) { $BaseHref = "$BaseHref/" }

Set-Location (Join-Path $PSScriptRoot "..")
$apiBase = "$Origin/im"
$ragBase = "$Origin/rag"
$redirectUri = "$Origin$BaseHref"
$tokenUrl = "${Origin}${BaseHref}sso-token"

flutter build web `
    "--base-href=$BaseHref" `
    "--dart-define=IM_API_BASE=$apiBase" `
    "--dart-define=IM_RAG_BASE=$ragBase" `
    "--dart-define=IM_OIDC_REDIRECT_URI=$redirectUri" `
    "--dart-define=IM_SSO_TOKEN_URL=$tokenUrl"

Write-Output "Built build/web for $redirectUri"
