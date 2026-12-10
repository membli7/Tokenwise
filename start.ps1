$configPath = Join-Path $PSScriptRoot 'data\bridge-config.json'
if (-not (Test-Path -LiteralPath $configPath)) {
  New-Item -ItemType Directory -Force -Path (Split-Path $configPath) | Out-Null
  $bytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $config = @{ ingestKey = ([BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()) }
  $config | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding utf8
}
$env:TOKENWISE_INGEST_KEY = (Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json).ingestKey
Write-Host "Your receipt bridge key: $env:TOKENWISE_INGEST_KEY" -ForegroundColor Yellow
Write-Host 'Use this only in your phone SMS-forwarding rule. Keep it private.' -ForegroundColor Yellow
node .\server.js
