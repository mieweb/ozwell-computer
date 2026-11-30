param([string]$OutputDirectory = '')
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
if (-not $OutputDirectory) { $OutputDirectory = Join-Path $root 'artifacts\windows' }
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
$stage = Join-Path ([IO.Path]::GetTempPath()) ('nebuchadnezzar-windows-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage | Out-Null
Push-Location $root
try {
  & npm.cmd run build
  if ($LASTEXITCODE -ne 0) { throw 'Nebuchadnezzar build failed.' }
  $packed = (& npm.cmd pack --json --pack-destination $stage) | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0 -or -not $packed[0].filename) { throw 'npm pack failed.' }
  Move-Item -LiteralPath (Join-Path $stage $packed[0].filename) -Destination (Join-Path $stage 'ozwell-computer.tgz')
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'neb.ps1'), (Join-Path $PSScriptRoot 'start-windows.ps1'), (Join-Path $PSScriptRoot 'install-windows-task.ps1') -Destination $stage
  Copy-Item -LiteralPath (Join-Path $root 'docs\neb.md'), (Join-Path $root 'docs\orchestrator.md') -Destination $stage
  $archive = Join-Path $OutputDirectory 'nebuchadnezzar-windows.zip'
  Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $archive -Force
  Write-Output $archive
} finally {
  Pop-Location
  Remove-Item -LiteralPath $stage -Recurse -Force
}
