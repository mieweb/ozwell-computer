# Nebuchadnezzar on macOS

Nebuchadnezzar (`neb` or `nebuchadnezzar`) is an agent on the actual Mac. It has
its own entry point, `node dist/neb/cli.js`, and default port **2069**. The shared
npm package is `@mieweb/ozwell-computer`; the separate `ozwell-computer` command
and `node dist/cli.js` continue to run the virtual Linux/X11 computer service on
8080. Neb uses `NEB_*` configuration and its own state directory.

A fresh Neb enables `desktop`, `shell` and `files` by default. Local `neb configure`
opens a checklist with all three checked for first setup; the owner can uncheck
categories and save a persistent selection. Saved subsets or `none` remain in
effect without automatically adding assets. The policy is read at daemon startup.
Desktop sharing uses the optional `@trycua/cua-driver` SDK pinned to `0.38.0`.
Docker and OrbStack are unnecessary for Neb.

When desktop sharing is enabled, Neb controls the logged-in Mac user session. Multiple servers or
agent connections share applications, files, credentials, focus and the clipboard;
they do not create separate desktops. Use container workspaces for independent Linux
jobs, or separate machines/VMs when Mac session isolation is required.

Run one daemon as each OS user whose session should be exposed. Its token, home,
shell processes and Cua connection belong to that account. A background launch at
user login should use a per-user LaunchAgent in that user's graphical login session;
a system LaunchDaemon or a root process is not a substitute for that session.
The installed Cua SDK connects to the user's Cua daemon (normally below
`~/Library/Caches/cua-driver/`); do not share another account's socket or helper.
The pilot uses the signed `/Applications/CuaDriver.app` helper and does not bundle
or launch a private helper with a different permission owner.

Fast user switching can leave several users logged in, but native desktop access is
available only for the daemon user who owns the active, unlocked console. This does
not provide simultaneous interactive Mac desktops. Switching users or locking the
screen blocks screenshots, input, window inspection, AX and clipboard access for the
unavailable session. The daemon does not unlock, activate or switch to that user.
Owner-enabled shell/PTY and file APIs remain available independently of console
availability. Without desktop sharing, Neb does not import/start the desktop SDK,
probe the graphical session or capture the screen.

`GET /api/v1/session` and MCP `get_session` report `state` (`available`, `locked`,
`inactive`, `unavailable` or `unknown`), `session_id`, `session_generation`, the
daemon user, `shared_assets`, `desktop_available`, `shell_available` and
`files_available`. When desktop is shared, the detector checks the daemon UID's
console ownership, login completion and explicit lock evidence in macOS IORegistry.
Missing, malformed or ambiguous evidence returns `unknown` and blocks desktop calls.
The login UUID identifies a generation when macOS supplies it; otherwise a random
daemon-boot generation is used, rather than inventing a new identity every poll.
The IORegistry fields are OS-specific and need verification on each supported macOS
release. The availability check also reports an unreachable helper as `unavailable`.

Desktop calls check session state before dispatch and again before returning native
results. Observed session changes invalidate earlier screenshots and AX action
handles. A lock or user switch can still race an OS input operation; an error after
dispatch does not establish that no input occurred. Actions are never replayed
automatically after uncertainty, unlock or reconnection.

## Prepare the Mac for desktop sharing

Skip this section for shell/files/status-only operation. Desktop sharing requires
OS consent in addition to the local sharing policy.

Use macOS 14 or newer and Node.js 24 or newer. Install the signed CuaDriver helper
following the [Cua Driver quickstart](https://cua.ai/docs/cua-driver/quickstart).
Installing this repository's npm dependencies alone does not install that helper.
Keep the helper compatible with the pinned SDK; report the versions when debugging
native ABI or daemon errors.

Run in the desktop session Nebuchadnezzar will operate:

```bash
cua-driver permissions grant
cua-driver permissions status
cua-driver status
cua-driver doctor
```

In System Settings → Privacy & Security, enable **Accessibility** and **Screen &
System Audio Recording** (called **Screen Recording** on some versions) for
**CuaDriver**. Follow any quit/reopen prompt, then check permissions again. Review
`doctor` warnings even if the command exits successfully. Nebuchadnezzar does not grant these
permissions itself.

The SDK normally connects to or starts CuaDriver.app, which owns those grants. Its
embedded fallback can attribute permissions to Node or its launching application.
For this pilot, install the signed helper and leave `CUA_DRIVER_EMBEDDED` unset.
See the [SDK guide](https://cua.ai/docs/cua-driver/guides/use-the-sdk) for those modes.

## Launch the ship

```bash
npm ci
npm run build
npm link
neb configure
neb --backend macos --host 127.0.0.1 --port 2069 --update-url off
```

The terminal checklist uses Up/Down to move, Space to toggle and Enter to save.
Esc/Ctrl+C cancels without writing; reopening setup loads the saved set exactly.
The Files label shows its root; `neb configure --fs-root "$HOME/Shared"` opens
that menu with a file root to use on save.

`npm link` makes the checkout's `neb` and `nebuchadnezzar` commands available on
your npm binary path. Both names select `dist/neb/cli.js`; neither is an alias
for the virtual computer service. From the checkout, `node dist/neb/cli.js` works
without `npm link`.
Choose a different `--port` if another daemon or container already uses 2069.
Bind to loopback while evaluating it. Use the access URL printed at
startup for the screenshot preview, or send the token as a Bearer credential to
`http://127.0.0.1:2069/api/v1/*` and `http://127.0.0.1:2069/mcp`. Keep the endpoint and
token private: input operates real Mac apps with their existing access.

Browser cookies are shared across ports on the same hostname. When viewing both
instances, use `127.0.0.1` for native Nebuchadnezzar and `localhost` for the container, or use
separate browser profiles, to avoid their login cookies replacing each other.

The generated token is `~/.config/nebuchadnezzar/token`; `--token-file` selects a
different file. Neb's policy is `~/.config/nebuchadnezzar/sharing.json`. Use the
same `--sharing-file` with configuration and startup when running separate agents.
The running daemon retains its startup policy; stop, configure and restart to
change it. Use `neb configure` for the interactive checklist. In a noninteractive
terminal, provide an explicit `--share` selection. Examples of alternative choices
are:

```bash
neb configure --share shell
neb configure --share files --fs-root "$HOME/Shared"
neb configure --share desktop,shell,files
neb configure --share none
```

Each explicit `--share` command replaces the selected asset set. With no saved
policy, all three assets are ON; saving `none` or a subset is respected on startup. Shell-only and status-only modes
start without a desktop SDK or graphical-session probe. File sharing defaults to
the owner's home when no `--fs-root` is selected. `--exec`/`--no-exec` are rejected
for Neb; use `configure` rather than startup `--share`. These local choices do not
create remote orchestrator grants.

Shell commands run with the Mac account's authority. The sharing categories and
file root do not sandbox a shell: it can access that account's other files and
applications beyond the dedicated APIs. Native app-launch/open APIs remain
unsupported; an enabled shell can launch programs independently.
Background commands on macOS require GNU coreutils: `brew install coreutils` and
make `gtimeout` or GNU `timeout` available on Neb's PATH.

## Local EMP control

Trip the persistent local emergency latch from a terminal on the Mac:

```bash
neb --backend macos --emp
```

The latch defaults to `neb.emp` beside the selected token file; `--emp-file` or
`NEB_EMP_FILE` overrides it. Match the daemon's backend/token settings or explicit
latch path. The running daemon checks it on admission and schedules a monitor every 100 ms;
that interval is not a deadline when the event loop is blocked. It
drops its connections and exits. The latch survives a restart and blocks startup.
Actions already delivered and detached shell jobs may continue.
After the daemon is stopped, rearm it locally before the next launch:

```bash
neb --backend macos --rearm
```

Rearming is allowed only while the daemon is stopped. There is no remote reset.
EMP belongs to Neb and does not stop the virtual computer service. It is not a
security boundary against code already running as the same OS account.

## Verify the connection

With Nebuchadnezzar running in one terminal, run this in another:

```bash
node scripts/smoke-macos.mjs \
  --url http://127.0.0.1:2069 \
  --token-file "$HOME/.config/nebuchadnezzar/token" \
  --session-only
```

This works while the user's console is locked or inactive and reports desktop and
shell availability without capturing images, inspecting apps or executing shell
commands. If desktop is unshared, status reports that restriction without probing
the graphical session. Full desktop verification requires local desktop sharing,
OS consent and an already active, unlocked session:

```bash
node scripts/smoke-macos.mjs \
  --url http://127.0.0.1:2069 \
  --token-file "$HOME/.config/nebuchadnezzar/token" \
  --require-a11y \
  --out /tmp/neb-native-desktop.png
```

This checks native capabilities, health, the primary display, window enumeration,
PNG dimensions and coordinate metadata, accessibility snapshots, and MCP window and
screenshot tools. It prints counts and dimensions. The screenshot is saved only
when `--out` is supplied. Omit `--require-a11y` to report unavailable accessibility
as a skipped check. `--window <id>` restricts screenshots and the accessibility
snapshot to an ID returned by `GET /api/v1/windows`.

The smoke test does not send input, change focus, launch apps or access the
clipboard. A successful run establishes read-only connectivity; it does not verify
clicking, typing or accessibility actions. Verify those separately in a disposable
test document, take a fresh screenshot after each action, and confirm the intended
change before retrying an uncertain action.

## Pilot behavior and limits

| Surface | Native behavior |
|---|---|
| Screenshots | Primary display capture, optionally cropped to a window entirely on that display; PNG, JPEG and WebP responses. Cursor capture and OCR are unsupported. |
| Coordinates | Screen and window coordinates use macOS logical points. Screenshot image dimensions are pixels. Pass `screenshot_id` when acting on a screenshot so Nebuchadnezzar maps Retina/downscaled images correctly. |
| Input | Foreground click, move, line scroll, type, press and hotkey can affect the user's current session. Drag, held buttons/keys, paste mode, pointer modifiers and motion duration are unsupported. Unsupported options return a structured error. |
| Windows | Enumeration, stable IDs within the session, titles and bounds. Activation, resize, minimize, maximize, restore and close are unsupported. Focused/maximized fields are `null` because the SDK does not report them. |
| Accessibility | Native AX snapshots, normalized roles, logical-point bounds, element search and token-based background `press` without a foreground retry. Coverage depends on the app; only enabled/selected states are exposed. Hidden-node traversal, generic `set_value`, `focus` and other actions are unsupported. Use a fresh snapshot after stale-token errors. |
| Clipboard | Plain text through the existing APIs. It is the user's actual clipboard. Image clipboard content is unsupported; generation tracks daemon writes and does not observe external changes. |
| Shell | Enabled only by local `configure --share shell` (or a set containing shell); commands and PTYs run as the daemon user independently of desktop lock. |
| Files | Independently enabled by local file sharing; the file API root defaults to the owner's home. The root does not restrict shell commands. |
| Viewer | `/` provides a screenshot preview. Native VNC and its interactive noVNC controls are unavailable; capabilities report `vnc.available=false`. |
| Capabilities | `GET /api/v1/capabilities` reports `backend: "macos"` and feature limitations. Check it rather than assuming X11 parity. |

The pilot targets one primary display. Multi-monitor arrangements, display changes,
locked/login screens, protected content and application-specific accessibility gaps
need further evaluation. Permission changes may require relaunching CuaDriver and
restarting Nebuchadnezzar. Xvfb and X11 display flags apply to the X11 backend only.
Input results also use `focus_changed: null` when a focus change cannot be established.

Unit tests use a fake native driver/backend so Linux CI can check dispatch, geometry,
errors and the HTTP/MCP boundary without a Mac desktop. They do not establish that
the signed helper or macOS permissions work on a particular machine. Run the smoke
test above to record that separately; do not infer native verification from a passing
Linux/container test suite.
