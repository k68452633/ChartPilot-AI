<#
  Undo install.ps1: removes the HKCU registry key and the two generated files. Nothing else is touched.
  .\uninstall.ps1 [-DryRun]
#>
[CmdletBinding()]
param([switch]$DryRun)

$ErrorActionPreference = 'Stop'
$HostName = 'com.chartpilot.helper'
$RegKey = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"
$Dir = $PSScriptRoot
$Files = @((Join-Path $Dir "$HostName.json"), (Join-Path $Dir 'chartpilot-helper.cmd'))

if (Test-Path -LiteralPath $RegKey) {
  if ($DryRun) { Write-Host "[DryRun] would remove registry key $RegKey" }
  else { Remove-Item -LiteralPath $RegKey; Write-Host "Removed $RegKey" }
} else {
  Write-Host "Registry key not present: $RegKey"
}

foreach ($f in $Files) {
  if (Test-Path -LiteralPath $f -PathType Leaf) {
    if ($DryRun) { Write-Host "[DryRun] would delete $f" }
    else { Remove-Item -LiteralPath $f; Write-Host "Deleted $f" }
  } else {
    Write-Host "Not present: $f"
  }
}
exit 0
