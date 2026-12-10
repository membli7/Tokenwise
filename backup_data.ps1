[CmdletBinding()]
param(
  [string]$DataDirectory = (Join-Path $PSScriptRoot 'data'),
  [string]$BackupDirectory = (Join-Path $PSScriptRoot 'backup')
)

$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath (Join-Path $DataDirectory 'tracker-state.json') -PathType Leaf)) {
  throw 'No tracker state found in the selected data directory.'
}

$files = foreach ($name in @('tracker-state.json', 'sms-purchases.json', 'usage-log.json', 'kplc-status.json')) {
  $file = Join-Path $DataDirectory $name
  if (Test-Path -LiteralPath $file -PathType Leaf) { $file }
}

New-Item -ItemType Directory -Path $BackupDirectory -Force | Out-Null
if ($env:OS -eq 'Windows_NT') {
  $acl = Get-Acl -LiteralPath $BackupDirectory
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($rule in @($acl.Access)) { $acl.RemoveAccessRuleSpecific($rule) }
  $owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  foreach ($sid in @($owner.Value, 'S-1-5-18', 'S-1-5-32-544')) {
    $identity = [System.Security.Principal.SecurityIdentifier]::new($sid)
    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
      $identity, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'
    )
    $acl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $BackupDirectory -AclObject $acl
}
$zipPath = Join-Path $BackupDirectory ('data_backup_{0}.zip' -f (Get-Date -Format 'yyyyMMdd_HHmmss_fff'))
Compress-Archive -LiteralPath $files -DestinationPath $zipPath

Get-ChildItem -LiteralPath $BackupDirectory -Filter 'data_backup_*.zip' -File |
  Sort-Object Name -Descending |
  Select-Object -Skip 30 |
  ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force }

Write-Output $zipPath
