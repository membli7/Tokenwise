# Backup TokenWise data folder\n$src = "C:\\Users\\ADMIN\\Downloads\\Kplc\\data"
$destFolder = "C:\\Users\\ADMIN\\Downloads\\Kplc\\backup"
if (-not (Test-Path $destFolder)) { New-Item -ItemType Directory -Path $destFolder | Out-Null }
$timestamp = Get-Date -Format "yyyyMMdd_HHmmss"
$zipPath = Join-Path $destFolder "data_backup_$timestamp.zip"
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($src, $zipPath)
# Keep only the last 30 backups\n$files = Get-ChildItem $destFolder -Filter "data_backup_*.zip" | Sort-Object LastWriteTime -Descending\n$files | Select-Object -Skip 30 | Remove-Item -Force
