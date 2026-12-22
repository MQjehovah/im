# Build Flutter Web and open it in Edge for local debugging.
# Usage:
#   powershell -ExecutionPolicy Bypass -File E:\workspace_ai\im\apps\mobile\tool\run_web_edge.ps1
#   powershell -ExecutionPolicy Bypass -File E:\workspace_ai\im\apps\mobile\tool\run_web_edge.ps1 -NoBuild
param(
  [switch]$NoBuild,
  [int]$Port = 5273
)

$ErrorActionPreference = 'Stop'
$mobileDir = Split-Path -Parent $PSScriptRoot
Set-Location $mobileDir

if (-not $NoBuild) {
  Write-Host 'Building Flutter Web...'
  flutter build web --dart-define=IM_SSO_TOKEN_URL="http://127.0.0.1:$Port/sso/token"
  if ($LASTEXITCODE -ne 0) { throw 'flutter build web failed' }
}

$proxyRunning = $false
try {
  $client = New-Object System.Net.Sockets.TcpClient
  $client.Connect('127.0.0.1', $Port)
  $proxyRunning = $client.Connected
  $client.Close()
} catch { $proxyRunning = $false }

if (-not $proxyRunning) {
  Write-Host 'Starting local web debug proxy (static + /im + /sso)...'
  Start-Process -FilePath 'node' -ArgumentList @('tool\web_dev_proxy.mjs', "$Port") -WorkingDirectory $mobileDir -WindowStyle Hidden
  Start-Sleep -Seconds 1
}

$edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
if (-not (Test-Path $edge)) {
  $edge = 'C:\Program Files\Microsoft\Edge\Application\msedge.exe'
}
$url = "http://127.0.0.1:$Port/"
Write-Host "Opening Edge: $url"
Start-Process -FilePath $edge -ArgumentList @('--new-window', $url)
Write-Host 'Done. The proxy stays in the background if started by this script.'
