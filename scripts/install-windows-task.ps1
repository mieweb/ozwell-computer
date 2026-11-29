param(
  [string]$Root = '',
  [ValidateRange(1, 65535)][int]$Port = 2069,
  [switch]$Shell,
  [string]$SharingFile,
  [string]$TokenFile,
  [string]$EmpFile,
  [string]$Orchestrator,
  [string]$ConnectorStateFile,
  [string]$DeviceName
)
$ErrorActionPreference = 'Stop'
if ($Shell) { throw 'Configure sharing locally with neb configure --share shell (or another explicit asset set), then register without -Shell.' }
if (-not $Root) {
  $Root = $PSScriptRoot
  if ((Split-Path $Root -Leaf) -eq 'scripts') { $Root = Split-Path $Root -Parent }
}
$Root = (Resolve-Path -LiteralPath $Root).Path
$start = Join-Path $PSScriptRoot 'start-windows.ps1'
if (-not (Test-Path -LiteralPath $start)) { throw 'Keep install-windows-task.ps1 beside start-windows.ps1.' }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$taskName = "Nebuchadnezzar $($identity.User.Value) $Port"
# All values are literal task arguments, never interpolated into executable code.
# Windows file names cannot contain quotes; reject them in other supplied values.
function Quote-Argument([string]$Value) {
  if ($Value.Contains('"') -or $Value.Contains("`r") -or $Value.Contains("`n")) { throw 'Task arguments cannot contain quotes or line breaks.' }
  # Escape a trailing backslash run before the closing command-line quote.
  $trailing = $Value.Length - $Value.TrimEnd([char]'\').Length
  return '"' + $Value + ('\' * $trailing) + '"'
}
$arguments = '-NoProfile -NonInteractive -File ' + (Quote-Argument $start) + ' -Root ' + (Quote-Argument $Root) + " -Port $Port"
foreach ($option in @(@('-SharingFile', $SharingFile), @('-TokenFile', $TokenFile), @('-EmpFile', $EmpFile), @('-Orchestrator', $Orchestrator), @('-ConnectorStateFile', $ConnectorStateFile), @('-DeviceName', $DeviceName))) {
  if ($option[1]) { $arguments += ' ' + $option[0] + ' ' + (Quote-Argument $option[1]) }
}
$powershell = Join-Path ([Environment]::GetFolderPath('System')) 'WindowsPowerShell\v1.0\powershell.exe'
$action = New-ScheduledTaskAction -Execute $powershell -Argument $arguments -WorkingDirectory $Root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.User.Value
$principal = New-ScheduledTaskPrincipal -UserId $identity.User.Value -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Nebuchadnezzar crew daemon in this account interactive logon session; no stored password or elevation.' -Force | Out-Null
Write-Output "Registered '$taskName' for $($identity.Name)."
Write-Output 'It starts at the next login. Stop an existing foreground instance before using Start-ScheduledTask to avoid a port conflict.'
