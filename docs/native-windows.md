# Nebuchadnezzar on Windows

Nebuchadnezzar (`neb` or `nebuchadnezzar`) is the actual-device agent, with a
separate `dist/neb/cli.js` entry point and default port **2069**. The shared npm
package remains `@mieweb/ozwell-computer`. The `ozwell-computer` command and
`dist/cli.js` are the separate virtual Linux/X11 computer service on port 8080;
they are not aliases for Neb.

A fresh Neb has `desktop`, `shell` and `files` ON by default. Local `neb configure`
opens a checklist with all three initially checked; the owner can uncheck and
save the desired categories. Saved subsets and `none` are respected without
automatically enabling additional assets. Desktop sharing uses the optional `@trycua/cua-driver` SDK pinned to
`0.38.0` in the daemon process. Shell/files/status-only operation starts without
the desktop SDK or graphical-session probe. Docker, an X server and a separately
installed Cua daemon are unnecessary for Neb.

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
.\scripts\neb.ps1 configure
.\scripts\neb.ps1 --backend windows --host 127.0.0.1 --port 2069 --update-url off
```

The terminal checklist uses Up/Down to move, Space to toggle and Enter to save.
Esc/Ctrl+C cancels without writing; reopening setup loads the saved choices
exactly. The Files label shows its root; configure's `--fs-root` changes it on save.

The transparent `neb.ps1` shim locates `dist/neb/cli.js` in the checkout. The
convenience wrapper `.\scripts\start-windows.ps1` selects the Windows backend
and port 2069 and reads the existing sharing policy. With no saved policy the
fresh defaults are all ON; the wrapper does not expand an existing saved selection.
Stop Neb, configure the owner's intended choices, then restart. For example:

```powershell
.\scripts\neb.ps1 configure --share shell
.\scripts\neb.ps1 configure --share 'desktop,shell,files'
.\scripts\neb.ps1 configure --share files --fs-root "$env:USERPROFILE\Shared"
.\scripts\neb.ps1 configure --share none
```

These are alternative asset sets, not cumulative grants. The interactive
`configure` command opens the actual checklist; without a TTY, specify `--share`.
The policy defaults to
`~/.config/nebuchadnezzar/sharing.json`; use `--sharing-file` with both `configure`
and startup for a separate policy. Scripts accept `-SharingFile`. The daemon uses
its startup policy snapshot, so edits require a restart. `--share` is a configure
option, and Neb rejects `--exec`/`--no-exec` in favor of this persistent policy.
Files are independently enabled and default to the owner's home if `--fs-root`
is omitted. Local sharing choices do not issue remote orchestrator grants.

The default listener is `127.0.0.1`. The startup URL authenticates the preview;
the same token works as a Bearer credential for `/api/v1/*` and `/mcp`. The token
is `~/.config/nebuchadnezzar/token` by default, rather than a task argument.
Shell commands run as that Windows account without elevation or user switching.
An unrestricted shell can access the account's files/applications beyond the
file/desktop APIs: these asset categories and the file root are not a sandbox.
Desktop sharing still depends on Windows session/integrity permissions.
Quote comma-separated `--share` values in PowerShell so the shim forwards one value.

To connect this user agent to an existing orchestrator, first enroll it using the
single-use credential issued by that installation:

```powershell
.\scripts\neb.ps1 --backend windows --host 127.0.0.1 --port 2069 --update-url off `
  --orchestrator 'https://ozwell.example.org' `
  --enrollment-token-file "$env:USERPROFILE\neb-enrollment-token" `
  --connector-state-file "$env:USERPROFILE\.config\nebuchadnezzar\connector.json" `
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
.\neb.ps1 configure
.\neb.ps1 --backend windows --host 127.0.0.1 --port 2069 --update-url off
```

The packaged `neb.ps1` and startup script find the installed npm package automatically.
Build/installation policy, signing and managed software distribution can wrap
this archive; the pilot does not supply an MSI or a privileged Windows service.

## Start at this user's login

After verifying a foreground run, stop it and register the per-user task:

```powershell
.\scripts\install-windows-task.ps1 -Port 2069
```

For an extracted archive use `.\install-windows-task.ps1`. Pass the same
`-Orchestrator`, `-ConnectorStateFile` and `-DeviceName` options for an enrolled
agent. Review the sharing checklist before registration; the task reads the same
persisted policy at startup, or all-ON defaults if no policy has been saved. It
does not expand an existing saved subset or `none`. `-SharingFile` selects that policy.
Both scripts accept `-TokenFile` for a separate token and `-EmpFile` for an explicit
local emergency-latch path.
Registration uses an interactive-token task at limited privilege and does
not store a Windows password. It does not start a second agent immediately. Task
names start with **Nebuchadnezzar** and include the user's SID and port; inspect
or remove them in Task Scheduler. Existing **Ozwell Computer** tasks retain their
old identity. Inspect an existing task before changing it; the separate computer
service is not renamed or removed automatically.

Each Windows account has its own token, connector state and process permissions.
Assign a different listening port to each concurrently running account/session;
ports are machine-wide. Give simultaneous logons of one account separate
`-TokenFile`, `-SharingFile` and `-ConnectorStateFile` paths as well. Use separate
token-file directories or explicit `-EmpFile` paths so their default latches do
not collide. A logon task is account-bound
and configured to ignore another launch while it is running; it does not select
or provision multiple simultaneous RDP logons. The default per-user configuration does not
create independent application state or arbitrate a shared microscope.

OpenSSH and Windows services normally run in Session 0. With desktop sharing
enabled, the backend reports that session as inactive for GUI work. Start Nebuchadnezzar in the desktop login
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
admission and schedules a monitor every 100 ms; scheduling is not a guaranteed
deadline when the event loop is blocked. It drops its connections and exits.
The latch survives a restart and blocks startup, including scheduled-task retries.
Actions already delivered and detached shell jobs may continue. After the daemon
is stopped, rearm it locally before starting a new run:

```powershell
.\neb.ps1 --backend windows --rearm
```

Rearming is a local operation while the daemon is stopped; there is no remote
reset. EMP controls Neb only; it does not stop the computer VM/container service
or isolate code already running as the same Windows account. The Windows task name changes the label in Task Scheduler; the Node runtime
can still appear as `node.exe` in process listings.

## Desktop state and shell access

`GET /api/v1/session` reports desktop availability independently of shell and
file sharing. When desktop is not shared, Neb reports that restriction without
starting the native runtime or Win32 session probe. With desktop enabled, session evidence includes the actual Windows SID, session
ID and logon-time generation. This avoids confusing another user's console or
reused session ID with the worker's original login. The response also includes
`shared_assets`, `desktop_available`, `shell_available` and `files_available`;
these describe exported APIs rather than account isolation.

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

The HTTP server, connector and independently owner-enabled shell/file APIs are independent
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

On the Windows target, first configure desktop sharing, then verify
`/api/v1/session`, capabilities, health,
windows, a screenshot and a UIA tree with the screen unlocked. Repeat the session
and refusal checks after locking and disconnecting RDP, while independently
checking a harmless shell command if shell access is enabled. Verify actual text
and click delivery separately in a disposable application document. Do not infer
successful NIS-Elements or microscope control from passing fake-driver tests.
