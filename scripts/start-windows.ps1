param(
  [string]$Root = '',
  [ValidateRange(1, 65535)][int]$Port = 2069,
  [string]$HostAddress = '127.0.0.1',
  # Retained only to reject old invocations explicitly; startup cannot grant assets.
  [switch]$Shell,
  [string]$SharingFile,
  [string]$TokenFile,
  [string]$EmpFile,
  [string]$Orchestrator,
  [string]$EnrollmentTokenFile,
  [string]$ConnectorStateFile,
  [string]$DeviceName
)
$ErrorActionPreference = 'Stop'
if ($Shell) { throw 'Configure sharing locally with neb configure --share shell (or another explicit asset set), then start without -Shell.' }
if (-not $Root) {
  $Root = $PSScriptRoot
  if ((Split-Path $Root -Leaf) -eq 'scripts') { $Root = Split-Path $Root -Parent }
}
$Root = (Resolve-Path -LiteralPath $Root).Path
$entry = Join-Path $Root 'dist\neb\cli.js'
if (-not (Test-Path -LiteralPath $entry)) { $entry = Join-Path $Root 'node_modules\@mieweb\ozwell-computer\dist\neb\cli.js' }
if (-not (Test-Path -LiteralPath $entry)) { throw 'Nebuchadnezzar package not found. Build this checkout or install the package tarball in -Root first.' }
$node = Get-Command node.exe -ErrorAction Stop
$nodeVersion = (& $node.Source --version) | Select-Object -Last 1
if ($nodeVersion -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 24) { throw 'Nebuchadnezzar requires Node.js 24 or newer.' }
if ([Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) { Write-Warning 'Session 0 cannot control a desktop. Shell/transport can run, but start a separate worker in the intended interactive user session for GUI access.' }
$arguments = @($entry, '--backend', 'windows', '--host', $HostAddress, '--port', "$Port", '--update-url', 'off')
foreach ($option in @(
  @('--sharing-file', $SharingFile), @('--token-file', $TokenFile), @('--emp-file', $EmpFile), @('--orchestrator', $Orchestrator), @('--enrollment-token-file', $EnrollmentTokenFile),
  @('--connector-state-file', $ConnectorStateFile), @('--device-name', $DeviceName)
)) { if ($option[1]) { $arguments += @($option[0], $option[1]) } }
& $node.Source @arguments
exit $LASTEXITCODE
