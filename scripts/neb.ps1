# Transparent CLI alias for a checkout or the extracted Windows distribution.
# Keep arguments untouched so local controls such as --emp/--rearm use the same
# token and latch options as the npm-installed neb/nebuchadnezzar commands.
$ErrorActionPreference = 'Stop'
$runtimeRoot = $PSScriptRoot
if ((Split-Path $runtimeRoot -Leaf) -eq 'scripts') { $runtimeRoot = Split-Path $runtimeRoot -Parent }
$entry = Join-Path $runtimeRoot 'dist\neb\cli.js'
if (-not (Test-Path -LiteralPath $entry)) { $entry = Join-Path $runtimeRoot 'node_modules\@mieweb\ozwell-computer\dist\neb\cli.js' }
if (-not (Test-Path -LiteralPath $entry)) { throw 'Nebuchadnezzar package not found. Build the checkout or install ozwell-computer.tgz first.' }
$node = Get-Command node.exe -ErrorAction Stop
& $node.Source $entry @args
exit $LASTEXITCODE
