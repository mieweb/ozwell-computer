import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { DesktopSessionStatus } from '../session.js';

/** Native evidence only. A Cua capture-scope session is not a Windows login session. */
export interface WindowsSessionEvidence {
  sessionId: number;
  sid: string;
  name: string;
  logonTime?: string;
  connectionState?: number;
  flags?: number;
  inputDesktop?: string;
  error?: string;
}

// WTSInfoEx identifies this process's logon, not whichever user happens to own
// the physical console. The input-desktop check also refuses UAC/secure desktops.
// No credentials, screen pixels, input, session switches or unlock calls occur.
export const WINDOWS_SESSION_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
public static class OzwellSession {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct Info1 {
    public UInt32 SessionId;
    public Int32 SessionState;
    public Int32 SessionFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 33)] public string WinStationName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 21)] public string UserName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 18)] public string DomainName;
    public Int64 LogonTime, ConnectTime, DisconnectTime, LastInputTime, CurrentTime;
    public UInt32 IncomingBytes, OutgoingBytes, IncomingFrames, OutgoingFrames, IncomingCompressedBytes, OutgoingCompressedBytes;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct InfoEx { public UInt32 Level; public Info1 Data; }
  [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool WTSQuerySessionInformationW(IntPtr server, int session, int infoClass, out IntPtr buffer, out int bytes);
  [DllImport("wtsapi32.dll")] public static extern void WTSFreeMemory(IntPtr memory);
  [DllImport("user32.dll", SetLastError = true)]
  public static extern IntPtr OpenInputDesktop(UInt32 flags, bool inherit, UInt32 access);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool GetUserObjectInformationW(IntPtr handle, int index, StringBuilder value, int length, out int needed);
  [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr desktop);
}
'@
function Read-OzwellSession {
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
$result = @{ sessionId = $sessionId; sid = $identity.User.Value; name = $identity.Name }
$buffer = [IntPtr]::Zero
try {
  $size = 0
  if (-not [OzwellSession]::WTSQuerySessionInformationW([IntPtr]::Zero, $sessionId, 25, [ref]$buffer, [ref]$size)) {
    throw 'WTSInfoEx query failed'
  }
  if ($size -lt [Runtime.InteropServices.Marshal]::SizeOf([type][OzwellSession+InfoEx])) { throw 'WTSInfoEx response is truncated' }
  $info = [Runtime.InteropServices.Marshal]::PtrToStructure($buffer, [type][OzwellSession+InfoEx])
  if ($info.Level -ne 1 -or $info.Data.SessionId -ne $sessionId) { throw 'WTSInfoEx session identity mismatch' }
  $result.logonTime = $info.Data.LogonTime.ToString([Globalization.CultureInfo]::InvariantCulture)
  $result.connectionState = $info.Data.SessionState
  $result.flags = $info.Data.SessionFlags
} catch { $result.error = $_.Exception.Message }
finally { if ($buffer -ne [IntPtr]::Zero) { [OzwellSession]::WTSFreeMemory($buffer) } }
$desktop = [OzwellSession]::OpenInputDesktop(0, $false, 1)
if ($desktop -ne [IntPtr]::Zero) {
  try {
    $name = New-Object Text.StringBuilder 256
    $needed = 0
    if ([OzwellSession]::GetUserObjectInformationW($desktop, 2, $name, 512, [ref]$needed)) { $result.inputDesktop = $name.ToString() }
  } finally { [void][OzwellSession]::CloseDesktop($desktop) }
}
$result
}
while ($null -ne [Console]::ReadLine()) {
  [Console]::WriteLine((Read-OzwellSession | ConvertTo-Json -Compress))
}
`;

export function windowsSessionStatus(evidence: WindowsSessionEvidence): DesktopSessionStatus {
  const session = Number.isInteger(evidence.sessionId) && evidence.sessionId >= 0 ? String(evidence.sessionId) : 'unknown';
  const identity = typeof evidence.sid === 'string' && /^S-\d-/.test(evidence.sid);
  const logon = typeof evidence.logonTime === 'string' && /^[1-9]\d*$/.test(evidence.logonTime);
  const base = {
    session_id: `windows:${session}`,
    session_generation: identity && logon ? `${evidence.sid}:${session}:${evidence.logonTime}` : 'unknown',
    ...(identity ? { user: { id: evidence.sid, name: evidence.name || evidence.sid } } : {}),
  };
  if (session === '0') return { ...base, state: 'inactive', reason: 'Session 0 has no interactive desktop; start Ozwell in the intended user logon session' };
  if (session === 'unknown' || !identity || !logon || evidence.error) return { ...base, state: 'unknown', reason: evidence.error || 'Windows login-session identity could not be verified' };
  if (typeof evidence.connectionState === 'number' && evidence.connectionState !== 0) return { ...base, state: 'inactive', reason: 'The Windows user session is not actively connected' };
  if (evidence.flags === 0) return { ...base, state: 'locked', reason: 'The Windows session is locked; shell access is independent of desktop availability' };
  if (typeof evidence.connectionState !== 'number' || evidence.flags !== 1) return { ...base, state: 'unknown', reason: 'Windows session lock/connection state could not be verified' };
  if (!evidence.inputDesktop) return { ...base, state: 'unknown', reason: 'The Windows input desktop cannot be inspected' };
  if (evidence.inputDesktop.toLowerCase() !== 'default') return { ...base, state: 'unavailable', reason: 'A secure or non-default input desktop is active' };
  return { ...base, state: 'available' };
}

export type WindowsSessionProbe = (() => Promise<DesktopSessionStatus>) & { close?: () => Promise<void> };

/** Keep the read-only Win32 helper warm; recompiling Add-Type per input step is prohibitively slow. */
class SessionReader {
  private child?: ChildProcessWithoutNullStreams;
  private waiting?: { resolve: (value: WindowsSessionEvidence) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
  private buffer = '';

  private start() {
    if (this.child) return this.child;
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_SESSION_SCRIPT, 'utf16le').toString('base64')], { windowsHide: true, stdio: 'pipe' });
    this.child = child;
    this.buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (text: string) => {
      this.buffer += text;
      if (this.buffer.length > 64 * 1024) { this.fail(new Error('Windows session probe response too large')); child.kill(); return; }
      let newline: number;
      while ((newline = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, newline).trim().replace(/^\uFEFF/, '');
        this.buffer = this.buffer.slice(newline + 1);
        if (!line || !this.waiting) continue;
        const waiting = this.waiting;
        this.waiting = undefined;
        clearTimeout(waiting.timer);
        try { waiting.resolve(JSON.parse(line)); }
        catch { waiting.reject(new Error('Windows session probe returned invalid JSON')); }
      }
    });
    // Drain diagnostics without exposing PowerShell output or growing a buffer.
    child.stderr.resume();
    child.on('error', error => { if (this.child === child) this.fail(error); });
    child.on('close', () => {
      if (this.child === child) { this.child = undefined; this.fail(new Error('Windows session probe closed')); }
    });
    child.stdin.on('error', error => { if (this.child === child) this.fail(error); });
    return child;
  }

  private fail(error: Error) {
    const waiting = this.waiting;
    this.waiting = undefined;
    if (waiting) { clearTimeout(waiting.timer); waiting.reject(error); }
  }

  query(): Promise<WindowsSessionEvidence> {
    return new Promise((resolve, reject) => {
      const child = this.start();
      const timer = setTimeout(() => { this.fail(new Error('Windows session probe timed out')); child.kill(); }, 10_000);
      this.waiting = { resolve, reject, timer };
      child.stdin.write('probe\n');
    });
  }

  async close() {
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    this.fail(new Error('Windows session probe stopped'));
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { child.kill(); resolve(); }, 1000);
      child.once('close', () => { clearTimeout(timer); resolve(); });
      child.stdin.end();
    });
  }
}

/** Probe the process's own session; never impersonate another Windows user. */
export function createWindowsSessionProbe(options: {
  platform?: NodeJS.Platform;
  query?: () => Promise<WindowsSessionEvidence>;
} = {}): WindowsSessionProbe {
  let pending: Promise<DesktopSessionStatus> | undefined;
  const reader = new SessionReader();
  const probe: WindowsSessionProbe = () => {
    if (pending) return pending;
    pending = (async () => {
      if ((options.platform ?? process.platform) !== 'win32') return {
        state: 'unavailable' as const, session_id: 'windows:unknown', session_generation: 'unknown', reason: 'The Windows backend requires Windows',
      };
      try {
        const evidence = await (options.query ?? (() => reader.query()))();
        return windowsSessionStatus(evidence);
      } catch {
        return { state: 'unknown' as const, session_id: 'windows:unknown', session_generation: 'unknown', reason: 'Windows session probe failed; desktop access is denied until it can be verified' };
      }
    })();
    const result = pending;
    void result.finally(() => { if (pending === result) pending = undefined; });
    return result;
  };
  probe.close = () => reader.close();
  return probe;
}
