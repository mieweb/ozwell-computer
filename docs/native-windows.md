# Nebuchadnezzar on Windows

Nebuchadnezzar (`neb` for short) exposes the current Windows user's desktop through
Ozwell's HTTP API and MCP. It uses the optional `@trycua/cua-driver` SDK pinned to `0.38.0`
inside the daemon process. Docker, an X server and a separately installed Cua
daemon are unnecessary for this mode.

The ship's default listening port is **2069**. The npm package remains
`@mieweb/ozwell-computer`; `neb`, `nebuchadnezzar` and the existing
`ozwell-computer` command use the same CLI. `dist/cli.js` remains available for
existing integrations.

Run Windows 10/11 and Node.js 24 or newer,
using matching x64 or ARM64 packages. Install dependencies on Windows with optional
dependencies enabled; a Mac's `node_modules` cannot be copied into a Windows
deployment. The native dependency ships its Windows runtime; it does not need a
separate Visual C++ Redistributable. See the [Cua SDK guide](https://cua.ai/docs/cua-driver/guides/use-the-sdk).
Windows Server and simultaneous RDP desktop compatibility require separate
validation on the intended edition and deployment.

## Run from a checkout

From PowerShell in the intended user's interactive desktop session:

```powershell
npm.cmd ci --include=optional
npm.cmd run build
.\scripts\neb.ps1 --backend windows --host 127.0.0.1 --port 2069 --exec --update-url off
```

The transparent `neb.ps1` shim locates the checkout's built CLI. The convenience
wrapper `.\scripts\start-windows.ps1 -Shell` selects the Windows backend and port
2069 automatically. Its `-Shell` option, or the CLI's `--exec`, enables process and
filesystem APIs as that Windows account; the wrapper disables them when `-Shell`
is omitted. It does not switch users or elevate the agent. The default listener
is `127.0.0.1`; the startup access URL authenticates the preview and the same token
works as a Bearer credential for `/api/v1/*` and `/mcp`. The token stays in the
user's configured token file rather than in the scheduled task's arguments.

To connect this user agent to an existing orchestrator, first enroll it using the
single-use credential issued by that installation:

```powershell
.\scripts\neb.ps1 --backend windows --host 127.0.0.1 --port 2069 --exec --update-url off `
  --orchestrator 'https://ozwell.example.org' `
  --enrollment-token-file "$env:USERPROFILE\neb-enrollment-token" `
  --connector-state-file "$env:USERPROFILE\.config\ozwell-computer\windows\connector.json" `
  --device-name 'Lab workstation'
```

Remove the enrollment credential after successful enrollment. Retain the local
connector state, which identifies the enrolled agent. A reconnect uses that
state; it does not require reusing a redeemed enrollment token. Server-side
authentication, grants and leases remain the orchestrator's responsibility.

## Install a distributable

On a build machine with the checkout and its dependencies installed:

```powershell
.\scripts\package-windows.ps1 -OutputDirectory C:\NebuchadnezzarRelease
```

`nebuchadnezzar-windows.zip` contains an npm tarball, `neb.ps1`, the startup/logon
scripts and this guide. It does not contain the build machine's `node_modules`.
On the target Windows machine,
extract it to a stable location writable only by the account or administrator
responsible for the agent, then install dependencies for that machine:

```powershell
Expand-Archive C:\Downloads\nebuchadnezzar-windows.zip -DestinationPath "$env:USERPROFILE\Nebuchadnezzar"
Set-Location "$env:USERPROFILE\Nebuchadnezzar"
npm.cmd install --include=optional --no-audit .\ozwell-computer.tgz
.\neb.ps1 --backend windows --host 127.0.0.1 --port 2069 --exec --update-url off
```

The packaged `neb.ps1` and startup script find the installed npm package automatically.
Build/installation policy, signing and managed software distribution can wrap
this archive; the pilot does not supply an MSI or a privileged Windows service.

## Start at this user's login

After verifying a foreground run, stop it and register the per-user task:

```powershell
.\scripts\install-windows-task.ps1 -Port 2069 -Shell
```

For an extracted archive use `.\install-windows-task.ps1`. Pass the same
`-Orchestrator`, `-ConnectorStateFile` and `-DeviceName` options for an enrolled
agent. Both scripts accept `-TokenFile` when the local API token needs a separate
path. `-EmpFile` passes an explicit local emergency-latch path to the daemon.
Registration uses an interactive-token task at limited privilege and does
not store a Windows password. It does not start a second agent immediately. Task
names start with **Nebuchadnezzar** and include the user's SID and port; inspect
or remove them in Task Scheduler. Existing **Ozwell Computer** tasks retain their
old identity: stop and remove one before replacing it, so both names do not start
daemons for the same session.

Each Windows account has its own token, connector state and process permissions.
Assign a different listening port to each concurrently running account/session;
ports are machine-wide. Give simultaneous logons of one account separate
`-TokenFile` and `-ConnectorStateFile` paths as well. A logon task is account-bound
and configured to ignore another launch while it is running; it does not select
or provision multiple simultaneous RDP logons. The default per-user configuration does not
create independent application state or arbitrate a shared microscope.

OpenSSH and Windows services normally run in Session 0. This backend explicitly
reports that session as inactive for GUI work. Start Nebuchadnezzar in the desktop login
session instead of assuming an SSH process owns that desktop. Cua's separate
[named-pipe proxy mode](https://cua.ai/docs/cua-driver/guides/vms-and-remote#windows-over-ssh)
is not enabled implicitly by this backend.

## Local EMP control

Trip the persistent local emergency latch from a terminal on the computer:

```powershell
.\neb.ps1 --backend windows --emp
```

From a checkout use `.\scripts\neb.ps1`. The latch defaults to `neb.emp` beside
the selected token file; `--emp-file` or `NEB_EMP_FILE` overrides it. Match the
daemon's backend/token settings or explicit latch path. The running daemon checks
the latch about every 100 ms and on admission, drops its connections and exits.
The latch survives a restart and blocks startup, including scheduled-task retries.
Actions already delivered and detached shell jobs may continue. After the daemon
is stopped, rearm it locally before starting a new run:

```powershell
.\neb.ps1 --backend windows --rearm
```

Rearming is a local operation while the daemon is stopped; there is no remote
reset. The Windows task name changes the label in Task Scheduler; the Node runtime
can still appear as `node.exe` in process listings.

## Desktop state and shell access

`GET /api/v1/session` reports desktop availability independently of shell
availability. Native session evidence includes the actual Windows SID, session
ID and logon-time generation. This avoids confusing another user's console or
reused session ID with the worker's original login.

| Desktop state | Meaning |
|---|---|
| `available` | This process's session is active, unlocked and exposes the default input desktop. |
| `locked` | Windows reports this logon session as locked. |
| `inactive` | Session 0 or a user session that is no longer actively connected, including disconnected RDP. |
| `unavailable` | A secure/non-default input desktop is active, or the backend is selected on another OS. |
| `unknown` | The Win32 session probe cannot establish identity, logon generation, lock or input-desktop state. |

Screenshots, UIA, window discovery, native input and clipboard access fail closed
unless the session is `available`. The agent does not unlock Windows, switch
users, accept UAC prompts or operate the login screen. A read-only PowerShell
helper queries WTSInfoEx and the input desktop; it is stopped with Nebuchadnezzar. Windows
PowerShell, `Add-Type` and access to the corresponding Win32 APIs must be allowed
by the machine's application-control policy. Probe failure reports `unknown`.

The HTTP server, connector and explicitly enabled shell/file APIs are independent
of the desktop lock. Commands run under the account that started Nebuchadnezzar, including
while its screen is locked. They still depend on that process remaining alive:
logging off the account terminates an interactive agent. A system service that
impersonates or provisions users is outside this pilot.

Session checks occur before native calls and again when queued input begins.
They are admission checks, not an atomic transaction with the Windows desktop.
An in-flight operation may complete during a lock or disconnect; inspect actual
state before retrying an uncertain mutation.

## Native capabilities and limits

| Surface | Behavior |
|---|---|
| Screenshots | Primary display PNG/JPEG/WebP, optional region or window crop. A window crop uses desktop pixels and can include an occluding app. No cursor capture, OCR or protected/secure-desktop capture. |
| Coordinates | Physical pixels for screen, window, cursor and UIA bounds. DPI scale is informational; it is not applied to input again. Use `screenshot_id` to map downscaled screenshot pixels. |
| Input | Foreground click, move, line scroll, text, key and hotkey. Drag, held input, pointer modifiers, extra buttons, paste mode and pixel scrolling refuse explicitly. Windows integrity and application limits apply. |
| Windows | Opaque hexadecimal HWNDs preserve all 64 bits. Enumeration and bounds only; focused/maximized fields are `null`, and window mutations are unsupported. |
| UI Automation | Normalized tree/search and exact-token `press` where the app exposes an invocation. Tokens bind PID, HWND, native snapshot and observed session generation. No coordinate or foreground retry after a refusal. Generic `set_value`, focus and hidden traversal are unsupported. |
| Clipboard | Plain text in the user's real clipboard; generation tracks daemon writes, not external changes. |
| Viewer | Screenshot preview; native VNC streaming is unavailable. |
| App launch/open | Native app-launch and open-target routes refuse. An authorized shell can launch programs independently. |

Multiple MCP clients in one user session share focus, files, credentials and the
clipboard. The input queue serializes individual native operations; it does not
reserve a complete experiment. The current reverse-channel broker reserves only
one daemon's desktop. Different connector state files create separate ledgers;
agents exposing the same OS session through different daemons, accounts or
installations do not share a reservation. Host-wide arbitration and shared
instrument leases require the further work in the orchestrator plan. Establish
one instrument authority before exposing one microscope through multiple sessions.
NIS-Elements and other application-specific UIA/custom-canvas behavior require
validation on the actual Windows machine.

## Verification status

Automated unit tests use fake native drivers and fake Win32 session evidence.
They verify DPI mapping, exact HWND/token identity, stale snapshots, lock-state
admission, queued input, reconnect behavior and API adapters without touching a
desktop. A successful build on macOS/Linux does not establish Windows runtime
or application compatibility.

On the Windows target, first verify `/api/v1/session`, capabilities, health,
windows, a screenshot and a UIA tree with the screen unlocked. Repeat the session
and refusal checks after locking and disconnecting RDP, while independently
checking a harmless shell command if shell access is enabled. Verify actual text
and click delivery separately in a disposable application document. Do not infer
successful NIS-Elements or microscope control from passing fake-driver tests.
