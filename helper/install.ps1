<#
  ChartPilot helper installer (Windows PowerShell 5.1 compatible, ASCII only).
  Registers the Chrome Native Messaging host "com.chartpilot.helper" for the current user (HKCU, no admin).

  .\install.ps1 -ExtensionId <32 chars a-p>   install
  .\install.ps1 -ExtensionId <id> -DryRun     print what would happen, change nothing
#>
[CmdletBinding()]
param(
  [string]$ExtensionId,
  [string]$NodePath,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$HostName = 'com.chartpilot.helper'
$RegKey = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"
$Dir = $PSScriptRoot
$ManifestPath = Join-Path $Dir "$HostName.json"
$CmdPath = Join-Path $Dir 'chartpilot-helper.cmd'
$HelperJs = Join-Path $Dir 'helper.mjs'

function Fail([string]$msg) {
  Write-Host "ERROR: $msg" -ForegroundColor Red
  exit 1
}

# 1. extension id
if (-not $ExtensionId) {
  $ExtensionId = Read-Host 'Extension ID (32 letters a-p, see ChartPilot settings > CLI subscription)'
}
$ExtensionId = "$ExtensionId".Trim()
if ($ExtensionId -cnotmatch '^[a-p]{32}$') {
  Fail "Invalid extension ID '$ExtensionId'. Expected exactly 32 lowercase letters a-p (chrome://extensions, Developer mode)."
}

# 2. node >= 20
if (-not $NodePath) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $cmd) { Fail 'node.exe not found in PATH. Install Node.js 20 or newer from https://nodejs.org and retry.' }
  $NodePath = $cmd.Source
}
if (-not (Test-Path -LiteralPath $NodePath -PathType Leaf)) { Fail "node not found at $NodePath" }
$NodePath = (Resolve-Path -LiteralPath $NodePath).Path
$nodeVer = (& $NodePath -p 'process.versions.node' 2>$null | Select-Object -First 1)
$major = 0
if ($nodeVer -and ($nodeVer -match '^(\d+)\.')) { $major = [int]$Matches[1] }
if ($major -lt 20) { Fail "Node.js 20 or newer is required (found '$nodeVer' at $NodePath)." }
if (-not (Test-Path -LiteralPath $HelperJs -PathType Leaf)) { Fail "helper.mjs not found next to install.ps1 ($HelperJs)" }

# 3. files and registry
$manifest = [ordered]@{
  name            = $HostName
  description     = 'ChartPilot helper'
  path            = $CmdPath
  type            = 'stdio'
  allowed_origins = @("chrome-extension://$ExtensionId/")
}
$manifestJson = $manifest | ConvertTo-Json -Depth 4
$cmdText = "@`"$NodePath`" `"%~dp0helper.mjs`" %*`r`n"

if ($DryRun) {
  Write-Host '[DryRun] nothing is written, no registry change.'
  Write-Host "[DryRun] node        : $NodePath (v$nodeVer)"
  Write-Host "[DryRun] would write : $CmdPath"
  Write-Host "           $($cmdText.Trim())"
  Write-Host "[DryRun] would write : $ManifestPath"
  Write-Host $manifestJson
  Write-Host "[DryRun] would set   : $RegKey (Default) = $ManifestPath"
  Write-Host '[DryRun] Antigravity (agy, Gemini subscription): run agy once in a terminal to sign in. The helper looks for agy.exe in PATH, then in %LOCALAPPDATA%\agy\bin (or set CHARTPILOT_AGY_CLI).'
  exit 0
}

[System.IO.File]::WriteAllText($CmdPath, $cmdText, [System.Text.Encoding]::Default)
[System.IO.File]::WriteAllText($ManifestPath, $manifestJson, (New-Object System.Text.UTF8Encoding($false)))
New-Item -Path $RegKey -Force -Value $ManifestPath | Out-Null

Write-Host "Installed host $HostName for extension $ExtensionId"
Write-Host "  manifest: $ManifestPath"
Write-Host "  launcher: $CmdPath"
Write-Host "  registry: $RegKey"
Write-Host 'Next: reload the ChartPilot extension, then use Settings > CLI subscription > Test connection.'
Write-Host 'Antigravity (agy, Gemini subscription): run agy once in a terminal to sign in. The helper looks for agy.exe in PATH, then in %LOCALAPPDATA%\agy\bin (or set CHARTPILOT_AGY_CLI).'
exit 0
