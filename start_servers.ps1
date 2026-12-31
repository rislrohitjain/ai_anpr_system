# Dynamic Local LAN IP HTTPS/WSS Launcher for ai_anpr_system
$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyCommand.Path
$Cert = Join-Path $Root "certs\lan-cert.pem"
$Key = Join-Path $Root "certs\lan-key.pem"

if (-not (Test-Path $Cert) -or -not (Test-Path $Key)) {
    & "$Root\backend\.venv\Scripts\python.exe" "$Root\generate_certs.py"
}

$Preferred = Get-NetIPAddress -AddressFamily IPv4 |
    Where-Object { $_.IPAddress -ne '127.0.0.1' -and $_.AddressState -eq 'Preferred' -and $_.IPAddress -notlike '169.254.*' } |
    Sort-Object { if ($_.IPAddress -like '192.168.*') { 0 } else { 1 } } |
    Select-Object -First 1

$LocalIP = if ($Preferred) { $Preferred.IPAddress } else { "192.168.137.1" }

Write-Host "Starting ai_anpr_system over HTTPS/WSS on local IP: $LocalIP" -ForegroundColor Green
$env:SERVER_HOST = $LocalIP

Start-Process powershell -ArgumentList "-NoExit", "-Command", "Set-Location '$Root\backend'; `$env:SERVER_HOST='$LocalIP'; uv run uvicorn app.main:app --host $LocalIP --port 7002 --ssl-certfile '$Cert' --ssl-keyfile '$Key'"
Start-Process powershell -ArgumentList "-NoExit", "-Command", "Set-Location '$Root\backend'; `$env:SERVER_HOST='$LocalIP'; uv run uvicorn app.ws_worker:app --host $LocalIP --port 7004 --ssl-certfile '$Cert' --ssl-keyfile '$Key'"
Start-Process powershell -ArgumentList "-NoExit", "-Command", "Set-Location '$Root\frontend'; npx ng serve --host $LocalIP --port 7003 --ssl --ssl-cert '$Cert' --ssl-key '$Key'"

Write-Host "Frontend : https://${LocalIP}:7003"
Write-Host "API      : https://${LocalIP}:7002/api/health"
Write-Host "WebSocket: wss://${LocalIP}:7004/ws/live-scan"
