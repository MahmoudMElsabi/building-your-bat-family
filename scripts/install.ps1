<#
.SYNOPSIS
  Installs the local-ai-workers plugin into Antigravity's global plugins folder.
  Preserves any existing state/ directory inside the target plugin folder.
#>
param(
  [string]$TargetDir = (Join-Path $env:USERPROFILE ".gemini\config\plugins\local-ai-workers")
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot

Write-Host "Installing local-ai-workers to $TargetDir ..."
New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null

$RootFiles = @("plugin.json", "mcp_config.json", "README.md")
foreach ($file in $RootFiles) {
  $src = Join-Path $RepoRoot $file
  if (Test-Path $src) {
    Copy-Item -Path $src -Destination (Join-Path $TargetDir $file) -Force
  }
}

$Dirs = @("server", "rules", "skills", "tests")
foreach ($dir in $Dirs) {
  $src = Join-Path $RepoRoot $dir
  $dst = Join-Path $TargetDir $dir
  if (Test-Path $src) {
    if (Test-Path $dst) {
      Remove-Item -Path $dst -Recurse -Force
    }
    Copy-Item -Path $src -Destination $dst -Recurse -Force
  }
}

Write-Host ""
Write-Host "Installed successfully (existing state/ preserved if present)."
Write-Host "Verify MCP protocol:  node `"$TargetDir\tests\verify_mcp.mjs`" --offline"
Write-Host "Verify live workers:  node `"$TargetDir\tests\verify_mcp.mjs`""
Write-Host "Restart Antigravity if the plugin does not appear immediately."
