# Nebuchadnezzar

Nebuchadnezzar (`neb` or `nebuchadnezzar`) exposes an actual computer's selected
desktop, shell and file APIs over authenticated HTTP and MCP. It runs as the OS
account that owns those resources, on port **2069** by default. Docker and OrbStack
are unnecessary for Neb.

The `ozwell` npm package runs the actual-device agent. The shared
`@mieweb/ozwell-computer` package from a checkout includes both entry points.

| Command | Entry point | Purpose | Default port |
|---|---|---|---|
| `neb` / `nebuchadnezzar` | `dist/neb/cli.js` | Actual-device agent | 2069 |
| `ozwell-computer` | `dist/cli.js` | Virtual Linux/X11 computer service | 8080 |

The downloadable apps include their runtime and dependencies. The npm and checkout workflows use Node.js 24 or newer. The macOS and Windows desktop backends use the
`@trycua/cua-driver` SDK pinned to `0.38.0`; Linux uses the existing X11 backend.
See [macOS](#macos), [Windows](#windows) or [Linux](#linux) for platform setup.
For remote enrollment, human authentication, agent grants and coordination, use
the [orchestrator guide](orchestrator.md).

## Add a device

1. Sign in to Orchestrator and click **Add device**. This creates a private link that can register one device to your account within three minutes.
2. Download the standalone app for your computer. Choose which desktop, shell, and files to share when Neb opens.

   | Download | How to run it |
   | --- | --- |
   | Windows · `ozwell-neb-windows-x64.exe` or `ozwell-neb-windows-arm64.exe` | Double-click the downloaded file. |
   | macOS · `ozwell-neb-macos.dmg` | Open the disk image and double-click **Connect Neb**. Review the Orchestrator address and choose what to share in the app before connecting. |
   | Linux · `ozwell-neb-linux-x64.sh` or `ozwell-neb-linux-arm64.sh` | Open a terminal in the download folder and run `sh ./` followed by the downloaded filename (for example, `sh ./ozwell-neb-linux-x64.sh`). |

   The Windows launcher is currently unsigned. Windows SmartScreen or an organization’s application policy may flag or block it.

   If you already use Node.js 24+ and npm, the dashboard also offers curl and npx commands.

3. Keep Neb running and click **OK** in the browser to see the device list. **Online** means the device has connected. If the link expires before you finish, click **Add device** again.

## Run with npx

The npm command takes the entire pairing URL, including its key. A pairing-capable release of `ozwell` accepts this form.

```sh
npx ozwell neb 'https://orchestrator.example.com/pair/<one-time-key>'
```

On subsequent starts, run `npx ozwell neb --orchestrator 'https://orchestrator.example.com'` with a compatible CLI. Neb reconnects using the identity saved for your OS user.

For local use, run `npx ozwell neb`. To change the saved sharing selection,
run `npx ozwell neb configure`. These commands also work in PowerShell.
See the platform sections below for desktop permissions and prerequisites.

## Setup and owner policy

Commands written as `neb` below assume its npm binary is on PATH. From a built
checkout, `node dist/neb/cli.js` invokes the same agent without installing a binary
link. Repository commands such as `npm run build` and `node scripts/...` run from
the repository root. Windows checkout and archive commands use the supplied
PowerShell shim, as shown in [Windows](#windows).

Review what the device shares before its first run:

```bash
neb configure
```

The local checklist contains:

| Asset | Exported APIs |
|---|---|
| `desktop` | Screenshots, mouse/keyboard, clipboard, windows and accessibility |
| `shell` | Commands, command output and terminal sessions as this OS account |
| `files` | Dedicated file read/write APIs |

All three boxes are **ON** on a fresh installation. Click the checkboxes in the Mac app. In the terminal checklist, Up/Down moves, Space toggles
and Enter saves. Esc/Ctrl+C cancels without writing. Reopening setup loads the
saved selection exactly, including a subset or `none`; it does not add assets.
The Files label shows its root. `neb configure --fs-root "$HOME/Shared"` opens
the checklist with that root to use on save.

First interactive startup also opens setup if no policy file exists. Without a
saved policy, unattended startup uses all three assets ON. For unattended setup,
provide an explicit selection instead of opening the checklist:

```bash
neb configure --share shell
neb configure --share files --fs-root "$HOME/Shared"
neb configure --share desktop,shell,files
neb configure --share none
```

These are alternative selections: each explicit `--share` replaces the asset
set. Quote comma-separated values in PowerShell, for example
`--share 'desktop,shell,files'`, so the shim forwards one value.

The policy is read at daemon startup. Stop Neb, configure, then restart to change
it. Use the same `--sharing-file` for configuration and startup when selecting a
custom policy. `--share` and `--fs-root` belong to `configure`; Neb rejects runtime
`--exec`/`--no-exec` and runtime `--fs-root` in favor of the saved policy. These
local choices do not issue remote orchestrator grants.

File APIs default to the owner's home when no file root has been selected. The
asset choices control API exposure, not OS isolation. An enabled shell has the
account's authority and can access other files or applications beyond the file
and desktop APIs. It can also launch programs independently of the native
app-launch/open routes, which are unsupported on macOS and Windows.

With desktop unshared, Neb does not import/start the native desktop SDK, connect
to X11, probe the graphical session or capture the screen. Shell and file APIs
remain independently available when shared, including while the desktop is
locked. `none` leaves session/status access without those asset APIs.

## Local access and configuration

The default listener is `127.0.0.1:2069`. Use the access URL printed at startup
for the local status/preview page. The token also works as a Bearer credential
for `http://127.0.0.1:2069/api/v1/*` and `http://127.0.0.1:2069/mcp`. Keep the
endpoint and token private: desktop input operates real applications with their
existing access. Use a different port for each concurrently running daemon;
listening ports are machine-wide.

Browser cookies are shared across ports on the same hostname. When viewing Neb
and the virtual computer service together, use `127.0.0.1` for Neb and `localhost`
for the container, or separate browser profiles, to avoid replacing their login
cookies.

| State | Default path |
|---|---|
| Sharing policy | `~/.config/nebuchadnezzar/sharing.json` |
| Generated local token | `~/.config/nebuchadnezzar/token` |
| Connector identity | `device.json` beside the selected token file |
| Command-job state | `jobs/` beside the selected token file |
| EMP latch | `neb.emp` beside the selected token file |

On Windows, `~` is the daemon account's home, normally `$env:USERPROFILE`.
Separate users have separate home defaults. Simultaneous agents under one account
need separate ports, token files, connector state and, where intended, policy
files. Use separate token-file directories or explicit EMP paths so their latches
do not collide. Separate state files do not create separate desktops or a shared
instrument lock.

Neb uses `NEB_*` configuration, independently of the virtual computer service's
`OZWELL_COMPUTER_*` settings. The main controls are:

| Flag | Environment / behavior |
|---|---|
| `--sharing-file <path>` | `NEB_SHARING_FILE`; use for both `configure` and startup |
| `--backend <macos\|windows\|x11>` | `NEB_BACKEND`; Mac/Windows auto-detected, Linux uses X11 |
| `--host <address>` / `--port <n>` | `NEB_HOST` / `NEB_PORT`; defaults `127.0.0.1` / `2069` |
| `--token-file <path>` / `--token <token>` | `NEB_TOKEN_FILE` / `NEB_TOKEN` |
| `--display <:n>` | `NEB_DISPLAY` or `DISPLAY`; existing Linux X11 desktop |
| `--a11y <auto\|on\|off>` | `NEB_A11Y`; defaults `auto`, applies only to a shared desktop |
| `--orchestrator <url>` | `NEB_ORCHESTRATOR_URL`; see [enrollment](orchestrator.md) |
| `--enrollment-token-file <file>` | `NEB_ENROLLMENT_TOKEN_FILE`; single-use enrollment credential |
| `--connector-state-file <file>` | `NEB_CONNECTOR_STATE_FILE`; retained enrolled-device identity |
| `--device-name <name>` | `NEB_DEVICE_NAME` |
| `--emp-file <path>` | `NEB_EMP_FILE`; explicit local emergency-latch path |
| `--open` | Open the local status/preview page |
| `--log-level <level>` | `NEB_LOG_LEVEL`; default `info` |

Use `neb --help` for the current command reference. Neb's automatic package updater
is disabled; install a new package/build and restart the agent to update it.

## Sessions and coordination

Run a daemon as each OS user whose resources should be exposed. Shell processes,
files, local tokens, native permissions and helper connections belong to that
account. Multiple agents in one user session share applications, credentials,
focus and the clipboard. They do not receive independent desktops. Use separate
machines/VMs when that isolation is required, or container workspaces for
independent Linux jobs.

`GET /api/v1/session` and MCP `get_session` report `state` (`available`, `locked`,
`inactive`, `unavailable` or `unknown`), `session_id`, `session_generation`, the
daemon user, `shared_assets`, `desktop_available`, `shell_available` and
`files_available`. Desktop unshared reports `unavailable` without probing it.
The availability fields describe exported APIs, not account isolation.
Desktop calls fail closed when session evidence cannot establish availability;
Neb does not unlock a screen, switch users or operate a login/secure desktop.

The native input queue serializes individual operations, not a complete
experiment. The reverse-channel broker reserves one daemon's desktop. Different
connector state files create separate ledgers: daemons exposing the same OS
session through different identities do not share a reservation. Direct local
API access is also outside that reverse-channel lease. Host-wide arbitration and
shared instrument leases require further work described in the
[orchestrator roadmap](../orchestrator/plan.md). Establish one instrument
authority before exposing one microscope through multiple sessions.

Session checks are admission checks, not an atomic transaction with OS input.
A lock, user switch or disconnect can race an operation. An error after dispatch
does not establish that no input occurred. Neb does not automatically replay
actions after uncertainty, unlock or reconnection; inspect actual state before
retrying a mutation.

## EMP

Trip the persistent emergency latch from a terminal on the device:

```bash
neb --emp
```

From a Windows checkout use `.\scripts\neb.ps1 --backend windows --emp`; from an
extracted archive use `.\neb.ps1 --backend windows --emp`. Match the daemon's
token settings or pass the same explicit `--emp-file` path. The latch defaults
to `neb.emp` beside the selected token file; `NEB_EMP_FILE` also overrides it.

The daemon checks admission and schedules a monitor every 100 ms. Scheduling is
not a guaranteed deadline when the event loop is blocked. It severs its reverse,
HTTP and WebSocket connections and exits with code 70. The persistent latch
blocks startup with code 78, including scheduled-task retries. Actions already
delivered and detached shell jobs may continue.

After the daemon is stopped, rearm locally, then launch it manually:

```bash
neb --rearm
```

Windows uses the same shim and backend/token/EMP options as the trip command.
Rearming refuses a running daemon; there is no remote reset. EMP controls Neb
only and does not stop the virtual computer VM/container service. It is not a
security boundary against code already running as the same OS account.

## macOS

### Desktop prerequisites

Use macOS 14 or newer. Skip the desktop-helper and consent steps for
shell/files/status-only operation. Desktop sharing requires OS consent in
addition to the owner's policy.

The standalone disk image includes **Connect Neb** and the vendor-signed CuaDriver helper. Open the
disk image, double-click the app and choose what to share. Selecting **Desktop**
starts the helper from that disk image. Keep the image mounted while Neb is running. macOS asks the owner to grant Accessibility and Screen
Recording in System Settings before desktop control is available.

For npm or checkout installations, install the signed `/Applications/CuaDriver.app`
helper matching SDK 0.38.0. Follow the [Cua Driver quickstart](https://cua.ai/docs/cua-driver/quickstart).

Run in the desktop session Neb will operate:

```bash
cua-driver permissions grant
cua-driver permissions status
cua-driver status
cua-driver doctor
```

In System Settings → Privacy & Security, enable **Accessibility** and **Screen &
System Audio Recording** (called **Screen Recording** on some versions) for
**CuaDriver**. Follow any quit/reopen prompt, then check permissions again. Review
`doctor` warnings even if the command exits successfully. Neb does not grant
these permissions itself.

In npm and checkout installations the SDK connects to the system CuaDriver.app, which owns those grants.
Its embedded fallback can attribute permissions to Node or its launching
application. For this pilot, leave `CUA_DRIVER_EMBEDDED` unset; see the
[SDK guide](https://cua.ai/docs/cua-driver/guides/use-the-sdk) for those modes.
The user's Cua connection normally lives below `~/Library/Caches/cua-driver/`;
do not share another account's socket or helper.

The standalone runtime also enforces time limits on background shell jobs.

### Run from a checkout

From the repository root in the intended user's graphical login session:

```bash
npm ci
npm run build
npm link
neb configure
neb --backend macos --host 127.0.0.1 --port 2069 --update-url off
```

`npm link` makes this checkout's `neb` and `nebuchadnezzar` binaries available on
your npm binary path. `node dist/neb/cli.js` works without it. A background launch
at login should use a per-user LaunchAgent in that user's graphical session;
a system LaunchDaemon or root process is not a substitute.

Fast user switching can leave several users logged in, but native desktop access
is available only for the daemon user who owns the active, unlocked console.
This does not provide simultaneous interactive Mac desktops. Locking or switching
users blocks screenshots, input, window inspection, AX and clipboard for the
unavailable session. Independently shared shell/PTY and file APIs remain
available while the daemon lives.

The session detector checks the daemon UID's console ownership, login completion
and explicit lock evidence in IORegistry. Missing, malformed or ambiguous
evidence returns `unknown`. The login UUID identifies a generation when supplied;
otherwise Neb uses a random daemon-boot generation, not a new identity every
poll. The IORegistry fields need verification on each supported macOS release.
An unreachable helper is reported as `unavailable`. Desktop calls check session
state before dispatch and before returning native results; observed session
changes invalidate earlier screenshots and AX action handles.

### Read-only smoke test

With Neb running in one terminal, run this from the repository root in another:

```bash
node scripts/smoke-macos.mjs \
  --url http://127.0.0.1:2069 \
  --token-file "$HOME/.config/nebuchadnezzar/token" \
  --session-only
```

This works while the user's console is locked or inactive and reports desktop
state and shell availability without capturing images, inspecting applications
or executing shell commands. With desktop unshared, status reports that
restriction without a graphical-session probe.

Full desktop verification requires desktop sharing, OS consent and an already
active, unlocked session:

```bash
node scripts/smoke-macos.mjs \
  --url http://127.0.0.1:2069 \
  --token-file "$HOME/.config/nebuchadnezzar/token" \
  --require-a11y \
  --out /tmp/neb-native-desktop.png
```

It checks native capabilities, health, the primary display, window enumeration,
PNG dimensions and coordinate metadata, accessibility snapshots, and MCP window
and screenshot tools. It prints counts and dimensions. A screenshot is saved
only with `--out`. Omit `--require-a11y` to report unavailable accessibility as a
skipped check. `--window <id>` restricts screenshots and the accessibility snapshot
to an ID from `GET /api/v1/windows`.

The script does not send input, change focus, launch apps or access the clipboard.
A passing run establishes read-only connectivity, not clicking, typing or AX
actions. Verify those separately in a disposable test document, take a fresh
screenshot after each action and confirm the intended change before retrying an
uncertain action.

### Native limits

| Surface | macOS behavior |
|---|---|
| Screenshots | Primary display, optionally cropped to a window entirely on that display; PNG/JPEG/WebP. Cursor capture and OCR unsupported. |
| Coordinates | Screen/window coordinates use logical points; screenshot image dimensions are pixels. `screenshot_id` maps Retina/downscaled image pixels to desktop coordinates. |
| Input | Foreground click, move, line scroll, type, press and hotkey. Drag, held buttons/keys, paste mode, pointer modifiers and motion duration are unsupported and return structured errors. |
| Windows | Enumeration, IDs, titles and bounds. Activation, resize, minimize, maximize, restore and close unsupported. Focused/maximized fields are `null`. |
| Accessibility | AX snapshots, normalized roles, logical-point bounds, search and token-based background `press` without a foreground retry. App coverage varies; only enabled/selected states are exposed. Hidden traversal, generic `set_value`, `focus` and other actions are unsupported. Take a fresh snapshot after stale-token errors. |
| Clipboard | Plain text in the user's real clipboard. Images unsupported; generation tracks daemon writes, not external changes. |
| Viewer | Screenshot preview at `/`; native VNC/noVNC controls unavailable (`vnc.available=false`). |

Check `GET /api/v1/capabilities` for the `macos` backend's current limitations.
The pilot targets one primary display. Multi-monitor arrangements, display
changes, protected content and application-specific AX gaps need evaluation.
Permission changes may require relaunching CuaDriver and restarting Neb. Input
uses `focus_changed: null` when a focus change cannot be established. Xvfb and
X11 display flags apply only to the X11 backend.

## Windows

### Requirements and checkout launch

The standalone Windows executable includes its runtime. For a checkout or npm installation, use Windows 10/11 and Node.js 24 or newer with matching x64 or ARM64 packages.
Install dependencies on Windows with optional dependencies enabled; do not copy
a Mac's `node_modules`. The SDK runs in-process, ships its Windows runtime and
does not require a separate Visual C++ Redistributable. A separate Cua daemon,
Docker and an X server are unnecessary; see the
[Cua SDK guide](https://cua.ai/docs/cua-driver/guides/use-the-sdk). Windows Server
and simultaneous RDP desktop compatibility need separate validation on the
intended edition and deployment.

From PowerShell at the repository root in the intended user's interactive
desktop session:

```powershell
npm.cmd ci --include=optional
npm.cmd run build
.\scripts\neb.ps1 configure
.\scripts\neb.ps1 --backend windows --host 127.0.0.1 --port 2069 --update-url off
```

The transparent `neb.ps1` shim finds `dist/neb/cli.js` in the checkout. The
convenience wrapper `.\scripts\start-windows.ps1` selects the Windows backend,
loopback listener and port 2069. It reads the owner's policy rather than adding
assets to a saved set. For example, a file-only policy can be saved with:

```powershell
.\scripts\neb.ps1 configure --share files --fs-root "$env:USERPROFILE\Shared"
```

Use `--sharing-file` with both shim commands for a custom policy; the startup
and task scripts take `-SharingFile`. Shell commands run as this Windows account
without elevation or user switching. Desktop access still depends on Windows
session and integrity permissions.

### Package a managed Node installation

For a stock Windows PC, download the standalone executable from **Add device**. Administrators who already manage Node.js on their PCs can also package the following PowerShell deployment.

On a build machine with PowerShell, the checkout and dependencies installed,
run from the repository root:

```powershell
.\scripts\package-windows.ps1 -OutputDirectory C:\NebuchadnezzarRelease
```

`nebuchadnezzar-windows.zip` contains the npm tarball `ozwell-computer.tgz`,
`neb.ps1`, startup/logon scripts and the Neb/orchestrator guides. It does not
contain the build machine's `node_modules`. Extract it on the target Windows
machine to a stable location writable only by the account or administrator
responsible for the agent, then install dependencies for that machine:

```powershell
Expand-Archive C:\Downloads\nebuchadnezzar-windows.zip -DestinationPath "$env:USERPROFILE\Nebuchadnezzar"
Set-Location "$env:USERPROFILE\Nebuchadnezzar"
npm.cmd install --include=optional --no-audit .\ozwell-computer.tgz
.\neb.ps1 configure
.\neb.ps1 --backend windows --host 127.0.0.1 --port 2069 --update-url off
```

The packaged shim and startup script find the installed npm package
automatically. Managed software distribution, installation policy and signing
can wrap this archive; the pilot supplies neither an MSI nor a privileged
Windows service.

### Start at this user's login

After verifying a foreground run, stop it. From the repository root, register
the per-user task:

```powershell
.\scripts\install-windows-task.ps1 -Port 2069
```

From an extracted archive use `.\install-windows-task.ps1`. The task reads the
same persistent policy at startup; review the checklist before registration.
Both startup and task scripts accept `-Root`, `-Port`, `-SharingFile`, `-TokenFile`,
`-EmpFile`, `-Orchestrator`, `-ConnectorStateFile` and `-DeviceName`. The foreground
startup script additionally accepts `-HostAddress` and `-EnrollmentTokenFile`.
After foreground enrollment, retain and reuse connector state for the task;
see the [orchestrator guide](orchestrator.md) for issuing and retiring the
single-use enrollment credential. The old `-Shell` switch is rejected; choose
assets with `configure`.

Registration uses an interactive-token task at limited privilege, stores no
Windows password and does not start a second agent immediately. Task names begin
**Nebuchadnezzar** and include the user's SID and port. Inspect or remove them in
Task Scheduler. Existing **Ozwell Computer** tasks retain their old identity;
inspect them before changing anything. The separate computer service is not
renamed or removed automatically. The Node runtime can still appear as
`node.exe` in process listings.

The task is account-bound and ignores another launch while running. It does not
select or provision simultaneous RDP logons. Give concurrent accounts distinct
ports, and concurrent logons under one account distinct token/policy/connector
state paths and EMP paths as described in [configuration](#local-access-and-configuration).
The default per-user setup does not create independent application state or
arbitrate a shared microscope.

### Desktop availability

OpenSSH and services normally run in Session 0, which reports `inactive` for GUI
work. Start Neb in the intended desktop login session. Cua's separate
[named-pipe proxy mode](https://cua.ai/docs/cua-driver/guides/vms-and-remote#windows-over-ssh)
is not enabled implicitly by this backend.

With desktop shared, session evidence includes the actual SID, session ID and
logon-time generation, rather than the identity of whichever user happens to
own the physical console. A read-only PowerShell helper queries WTSInfoEx and the
input desktop and stops with Neb. Windows PowerShell, `Add-Type` and those Win32
APIs must be permitted by machine application-control policy; probe failure
reports `unknown`.

| Desktop state | Windows meaning |
|---|---|
| `available` | This process's session is active, unlocked and exposes the default input desktop. |
| `locked` | Windows reports this logon session as locked. |
| `inactive` | Session 0 or a session that is no longer actively connected, including disconnected RDP. |
| `unavailable` | A secure/non-default input desktop, an unshared desktop or the Windows backend selected on another OS. |
| `unknown` | The probe cannot establish identity, logon generation, lock or input-desktop state. |

Screenshots, UIA, windows, native input and clipboard fail closed unless the
session is available. Neb does not accept UAC prompts. The HTTP server, reverse
connector and independently shared shell/file APIs can remain available while
the screen is locked, but depend on the agent process staying alive. Logging off
terminates an interactive agent. A system service that provisions or impersonates
users is outside this pilot. Checks also run when queued input begins; an
in-flight operation may nevertheless complete during a lock or disconnect.

### Native limits and target verification

| Surface | Windows behavior |
|---|---|
| Screenshots | Primary-display PNG/JPEG/WebP, optional region/window crop. Crops use desktop pixels and can include an occluding app. Cursor capture, OCR and protected/secure-desktop capture unsupported. |
| Coordinates | Physical pixels for screen/window/cursor/UIA bounds. DPI scale is informational and is not applied again to input. `screenshot_id` maps downscaled image pixels. |
| Input | Foreground click, move, line scroll, text, key and hotkey. Drag, held input, pointer modifiers, extra buttons, paste mode and pixel scrolling refuse explicitly. Windows integrity/application limits apply. |
| Windows | Enumeration uses opaque hexadecimal HWNDs preserving all 64 bits. Bounds only; focused/maximized fields are `null`, and window mutations are unsupported. |
| UI Automation | Normalized tree/search and exact-token `press` where exposed by the app. Tokens bind PID, HWND, native snapshot and observed session generation. No coordinate/foreground retry after refusal. Generic `set_value`, focus and hidden traversal unsupported. |
| Clipboard | Plain text in the real clipboard; generation tracks daemon writes, not external changes. |
| Viewer | Screenshot preview; native VNC streaming unavailable. |

On the Windows target, share desktop, then check `/api/v1/session`, capabilities,
health, windows, a screenshot and a UIA tree while unlocked. Repeat the session
and refusal checks after locking and disconnecting RDP. Independently check a
harmless shell command if shell is shared. Verify actual text and click delivery
in a disposable application document. NIS-Elements and custom-canvas/UIA behavior
require validation on the actual Windows machine; passing fake-driver tests does
not establish microscope control.

## Linux

Neb on Linux attaches to an existing X11 desktop rather than creating the virtual
computer service. From a checkout at the repository root, install/build and link
the CLI, then start it as the owner of that desktop:

```bash
npm ci
npm run build
npm link
neb configure
neb --backend x11 --display "$DISPLAY" --host 127.0.0.1 --port 2069 --update-url off
```

The process needs access to that X server and its authentication, plus the native
dependencies for whichever X11/accessibility/terminal features it uses. This is
not a Wayland backend. Neb rejects `--spawn-xvfb`, disabled authentication and
external VNC proxy configuration. Use `ozwell-computer` for the separate virtual
desktop workflow. Installing the repository's system package also installs the
virtual computer's service/account; the source/npm workflow above keeps Neb setup
explicit.

For a shared actual desktop, Neb queries `loginctl show-session` for
`XDG_SESSION_ID` (or `self`), active state, explicit unlocked state and the login
timestamp. Missing or ambiguous evidence returns `unknown` and blocks desktop
calls, including when Neb itself runs in a container. A container's X connection
alone does not establish that the host desktop is unlocked. Linux hosts without
usable logind session evidence need further integration before desktop control
can be admitted. Shell/files-only policies avoid the X connection and graphical
session probe.

Neb's `/` page is a screenshot preview on Linux too. The X11 backend also exposes
an authenticated built-in `/websockify` endpoint for compatible RFB clients when
desktop is shared; inspect `/api/v1/capabilities` for support. Its connection
upgrade is session-gated, but established RFB sessions do not recheck lock state
for each message. They are also outside the reverse-channel desktop lease.
Do not rely on that endpoint for continuous lock revocation. A shared X11
connection and multiple MCP clients still address the same OS session; they do
not create separate workspaces or an instrument reservation. Verify status,
lock refusal and application behavior on the target Linux system.

## Verification status and known gaps

Native unit tests use fake drivers and fake session evidence. They check
dispatch, geometry, stale handles, lock-state admission, queued input, reconnects
and HTTP/MCP adapters without touching a desktop. Passing Linux/container tests
or building on macOS does not establish Windows runtime, PowerShell startup,
signed Mac-helper permissions or application compatibility. Windows startup and
packaging instructions still need execution on the intended Windows target.

Known native correctness gaps remain: window screenshots are not yet bound to a
window's lifetime identity, Windows JSON screenshot metadata can expose an
internal surrogate window ID, and HTTP native bounds can truncate fractional
coordinates. `screenshot_id` provides geometry mapping, not complete protection
against a replaced window. Use IDs from current window enumeration, inspect
fresh state and validate the intended target before input. These issues and
further native readiness work are tracked in the
[orchestrator roadmap](../orchestrator/plan.md).
