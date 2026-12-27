# Ozwell Orchestrator

Ozwell Orchestrator is a standalone server that routes authenticated clients to
registered devices and, optionally, provisions virtual computers. It can run by
itself with SQLite; Docker, opensource-server and an external database service
are not prerequisites for the registered-device pilot.

This is the canonical setup and operations guide for implemented behavior. The
[implementation plan](../orchestrator/plan.md) contains the future identity,
approval, resource coordination and cluster contract and its remaining gates.
Platform installation and local owner setup belong in the [Neb guide](neb.md).

## Three components, two execution paths

| Component | Role | Default listener and entry point |
|---|---|---|
| **Orchestrator** | Authenticated discovery, enrollment, routing and optional virtual-computer provisioning | Port `8080`, `ozwell-orchestrator` |
| **Nebuchadnezzar** | Executes on an actual Mac, Windows or Linux device under its OS account and local sharing policy | `2069`, `neb` / `nebuchadnezzar`, or `dist/neb/cli.js` |
| **ozwell-computer** | Runs a virtual Linux/X11 desktop in a container or VM | `8080`, `ozwell-computer` or `dist/cli.js` |

Neb and ozwell-computer share the npm package and parts of the implementation
and protocol. They have separate commands, configuration and intended machines.
Neb uses `NEB_*` settings; virtual computers retain `OZWELL_COMPUTER_*`,
`ozwell-computer.service` and the existing container identity. The Orchestrator
runs independently of either execution runtime.

```mermaid
flowchart LR
    clients["People and MCP agents"]
    subgraph actual["Actual devices"]
        mac["Neb on macOS"]
        win["Neb on Windows"]
        linux["Neb on Linux"]
    end
    subgraph server["Orchestrator deployment"]
        edge["nginx · orchestrator.example.com:443"]
        orch["Orchestrator · internal HTTP port 8080"]
        registry[("Device registry")]
        edge -->|"HTTP + WebSocket upgrade"| orch
        orch --- registry
    end
    clients -->|"HTTPS /mcp"| edge
    mac -->|"Outbound WSS"| edge
    win -->|"Outbound WSS"| edge
    linux -->|"Outbound WSS"| edge
    orch -->|"Optional create/list/start/destroy"| provider["Docker or opensource-server API"]
    provider --> vm["ozwell-computer · separate VM or container · 8080"]
    orch -->|"Direct MCP proxy · instance_id"| vm
```

Every Neb must be able to reach the proxy hostname over the internet, a LAN or a
VPN. Neb enrolls over HTTPS, then opens an authenticated WebSocket through the
same proxy. Orchestrator sends tool calls and receives results over that existing
connection. A device can stay behind NAT with its local port 2069 closed to
inbound traffic. For a provider-backed virtual computer, Orchestrator initiates
the connection to the instance URL supplied by the provider.

The device registry stores device identities and ownership (SQLite by default).
Other databases could serve the same role once their storage adapters are implemented.

## Runnable reverse-channel pilot

The current pilot provides a durable SQLite registry, single-use enrollment,
Ed25519-authenticated outbound WebSockets, owner-scoped inventory, session and
sharing status, and a desktop lease enforced by each connector. Set
`ORCHESTRATOR_DEVICE_MODE=true`; omit `PROVIDER_URI` to run without provisioning.
Set both to expose registered-device and managed-computer tools together.

The device dashboard can authenticate people through OpenID Connect (OIDC).
Management and MCP clients use an operator-managed bearer token plus trusted
`X-Ozwell-User-Id` and `X-Ozwell-Agent-Name` headers. Anyone holding that token can
assert those labels. They are not independently authenticated user or agent
principals. Give the token only to a trusted operator or gateway, which must
control the labels.

Local passkey login, device-specific WebAuthn approval, MCP OAuth,
delegated grants, PostgreSQL/replica routing, host-wide arbitration and instrument
adapters remain in the [plan](../orchestrator/plan.md). Their proposed routes and
configuration are not enabled by the commands below.

### Start the standalone Orchestrator

#### Install the Linux system service

Use a Linux host with systemd, npm, `flock` (util-linux) and a system-wide
Node.js 24 or newer under `/usr` or `/opt`. Setup installs runtime dependencies
from the npm registry, including when you supply a tarball. Choose the
HTTPS hostname your devices will use. Once `@mieweb/ozwell-orchestrator` has
its first public npm release, run this command on the server.

```bash
sudo npx --yes @mieweb/ozwell-orchestrator setup --public-url https://orchestrator.example.com
```

To keep the operator CLI on your PATH, install the published package globally and run setup.

```bash
sudo npm install -g @mieweb/ozwell-orchestrator
sudo ozwell-orchestrator setup --public-url https://orchestrator.example.com
```

**Before the first npm release**, download the `ozwell-orchestrator-npm`
artifact from the pull request's successful CI run. Extract
`ozwell-orchestrator.tgz` from the artifact ZIP. GitHub releases built with
this workflow also attach `ozwell-orchestrator.tgz` directly. For a release
that lists this asset, substitute its tag for `vX.Y.Z` in the following command.

```bash
sudo npx --yes --package=https://github.com/mieweb/ozwell-computer/releases/download/vX.Y.Z/ozwell-orchestrator.tgz ozwell-orchestrator setup --public-url https://orchestrator.example.com
```

To build the same package locally instead, run these commands in the repository
root on a development machine. The resulting tarball includes the version in
its filename.

```bash
npm ci --prefix orchestrator
pack_dir="$(mktemp -d)"
npm pack ./orchestrator --pack-destination "$pack_dir"
```

Copy the `.tgz` to the Linux server and pass its absolute path to
`npx`. This example assumes the file is at `/tmp/ozwell-orchestrator.tgz`.

```bash
sudo npx --yes --package=/tmp/ozwell-orchestrator.tgz ozwell-orchestrator setup \
  --public-url https://orchestrator.example.com
```

Setup installs the runtime under `/opt/ozwell-orchestrator`, generates the
management credential and starts `ozwell-computer-orchestrator.service` in
device mode. The service reads its root-only configuration from
`/etc/default/ozwell-computer-orchestrator` and stores its registry in
`/var/lib/ozwell-orchestrator/orchestrator.sqlite`. It continues running after
you log out or clear the npm cache.

To upgrade, rerun setup with the new package and the same public origin. Setup
preserves the existing environment file and device registry. An existing
manually installed unit with the same name must be managed separately.

```bash
systemctl is-active ozwell-computer-orchestrator
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/health
```

Expect `active` and HTTP `204`, respectively. Use
`journalctl -u ozwell-computer-orchestrator` to inspect startup logs.

The setup listener binds to `0.0.0.0:8080` so a reverse proxy outside the guest
can reach it. Configure the proxy upstream as `http://<guest-private-IP>:8080`
and limit access to this port to the proxy and local operators. For a proxy on
the same machine, set `ORCHESTRATOR_HOST=127.0.0.1` in the service environment
file and restart the unit. The public origin stays the same in either topology.

#### Run from a checkout

For a foreground development run, start in the repository root. The first
two commands build Neb for testing on the same machine.

```bash
npm ci
npm run build
cd orchestrator
npm ci
node -e "require('node:fs').writeFileSync('/tmp/ozwell-orchestrator-token', require('node:crypto').randomBytes(32).toString('base64url'), {mode:0o600})"
ORCHESTRATOR_TOKEN="$(cat /tmp/ozwell-orchestrator-token)" \
  ORCHESTRATOR_DEVICE_MODE=true npm start
```

These are POSIX shell examples; platform-specific device startup commands are in
[neb.md](neb.md). Keep the token file private. `npm start` loads
`orchestrator/.env` when present; environment variables take precedence. Ensure
an existing `.env` has no `PROVIDER_URI` if this run should disable provisioning.
The foreground listener defaults to `127.0.0.1:8080`. Device mode requires authentication.
For a same-host debug run with ozwell-computer already on 8080, add
`ORCHESTRATOR_PORT=8090` to the start command. For direct loopback access, use
`http://127.0.0.1:8090` for Neb's `--orchestrator`, the admin CLI's `--url`
and the MCP client's origin.

SQLite defaults to `orchestrator.sqlite` in the platform's user-data directory:

| Platform | Default directory |
|---|---|
| macOS | `~/Library/Application Support/ozwell-orchestrator` |
| Linux | `$XDG_DATA_HOME/ozwell-orchestrator`, otherwise `~/.local/share/ozwell-orchestrator` |
| Windows | `%LOCALAPPDATA%\ozwell-orchestrator` |
| Linux system service or Orchestrator container | `/var/lib/ozwell-orchestrator` |

Set `ORCHESTRATOR_DATA_DIR` to an absolute directory, or select a file with
`DATABASE_URL=sqlite:///absolute/path/registry.sqlite`. Unsupported database URLs
and `DEPLOYMENT_MODE=cluster` fail startup; the implemented profile is `local`.
Use one process/replica for device mode. Independent SQLite files and a shared
network-mounted WAL file do not provide cluster coordination.

For remote devices, set `ORCHESTRATOR_PUBLIC_URL=https://orchestrator.example.com`
in the server environment before starting Orchestrator. The systemd setup command
records this value for you. Configure nginx to terminate TLS on 443 and forward
requests to the Orchestrator listener on port 8080. Forward WebSocket
upgrades at `/device/v1/connect` and allow streaming MCP responses at `/mcp`.
Neb's `--orchestrator` must match that HTTPS origin. For local debugging, HTTP
is supported on loopback. Machine enrollment and connector routes authenticate
with their own credentials and must be reachable without a browser-login redirect.
If the hosting platform applies browser sign-in to an entire HTTP service, use
a dedicated device endpoint for `POST /device/v1/enroll` and the WebSocket
upgrade at `GET /device/v1/connect`. Set the public origin to that endpoint's
hostname, and keep management and MCP traffic on the trusted operator route.
Where the proxy also forwards `GET /health`, request
`https://orchestrator.example.com/health` from a device's network to verify DNS,
TLS and proxy routing.

When upgrading an existing proxied server from 8090, point nginx at the new
upstream port and keep the external HTTPS origin. Enrolled devices continue to
use that origin. If devices were enrolled directly against
`http://127.0.0.1:8090`, keep the old port explicitly or enroll them with fresh
connector state at the new origin.

### Browser sign-in with OpenID Connect

In device mode, Orchestrator signs a person into the dashboard at `/` and the
bundled Neb download at `/downloads/neb.tgz`. The identity provider authenticates
the person and applies its access and MFA policies. Orchestrator verifies the
result and lists devices for that owner. Management and MCP clients continue to
use the operator credential. Neb uses its enrollment credential and device key.

1. Register a web application with your OIDC provider. Enable the authorization
   code flow with PKCE (S256), signed ID tokens, the `openid` scope and optionally
   `profile`. Register one exact redirect URI, such as
   `https://orchestrator.example.com/auth/callback`. Assign access to the people
   who should be able to sign in.
2. Copy the exact HTTPS `issuer` from the provider's OpenID configuration,
   including any trailing slash. Orchestrator discovers the provider's endpoints
   and public signing keys using that issuer. The server needs outbound HTTPS
   access to discovery, token and signing-key endpoints.
3. Set the public HTTPS origin, issuer and client credentials on the device
   service. For the systemd installation, edit the root-only
   `/etc/default/ozwell-computer-orchestrator`.

```sh
ORCHESTRATOR_PUBLIC_URL=https://orchestrator.example.com
ORCHESTRATOR_OIDC_ISSUER=https://identity.example.com/application/o/ozwell/
ORCHESTRATOR_OIDC_CLIENT_ID=ozwell
ORCHESTRATOR_OIDC_CLIENT_SECRET=replace-with-the-registered-client-secret
ORCHESTRATOR_OIDC_TOKEN_ENDPOINT_AUTH_METHOD=client_secret_basic
```

A confidential client defaults to `client_secret_basic`. Set
`ORCHESTRATOR_OIDC_TOKEN_ENDPOINT_AUTH_METHOD=client_secret_post` if the client
registration requires credentials in the token request body. To supply the
secret from a file, use `ORCHESTRATOR_OIDC_CLIENT_SECRET_FILE` in place of
`ORCHESTRATOR_OIDC_CLIENT_SECRET` and give the service account read access to
the file. For a registered public PKCE client, omit both secret settings and use
`none` (the default without a secret). The default ID token signing algorithm
is `RS256`. If the client registration uses another supported asymmetric
algorithm, set `ORCHESTRATOR_OIDC_ID_TOKEN_SIGNED_RESPONSE_ALG` to its exact
name, for example `ES256`.

**Authentik.** In the admin interface, open **Applications → Applications → New
Application** and choose an **OAuth2/OpenID Provider**. Select the per-provider
issuer mode, a strict redirect URI, an asymmetric signing key and the default
`openid` and `profile` scope mappings. Choose an authorization flow and bind the
intended users or groups. With application slug `ozwell`, the issuer has the
form shown above. [Authentik application setup](https://docs.goauthentik.io/add-secure-apps/applications/manage_apps)
and [OAuth2 provider settings](https://docs.goauthentik.io/add-secure-apps/providers/oauth2/).

**Other providers.** Use the provider's registered client ID, client
authentication method and published issuer with the same callback. For example,
a Keycloak realm can publish `https://identity.example.com/realms/research`
as its issuer. [Keycloak OIDC endpoints](https://www.keycloak.org/securing-apps/oidc-layers).

Point the HTTPS reverse proxy at Orchestrator and forward the login and callback
paths. Configure proxy access logs to omit the query string on `/auth/callback`,
which carries a one-time authorization code. Native OIDC takes precedence when a legacy proxy cookie is also
configured. With native login configured, the proxy can forward the request
without a separate browser sign-in challenge.

For the systemd install, run `sudo systemctl restart ozwell-computer-orchestrator`,
then open `/` in a private window. The public page explains Orchestrator.
Choose **Log in** to start sign-in at `/auth/login`. After sign-in, the browser
returns through `/auth/callback` to the dashboard or the Neb download it
originally requested. Orchestrator gives the browser an opaque, HTTP-only session
cookie. The server keeps sessions in memory for up to eight hours or the ID
token's expiry, whichever comes first. Run one device-mode Orchestrator instance.
A restart ends browser sessions and pending sign-ins. **Sign out** ends the
local session. The provider manages its own single sign-on session.

#### Device ownership after sign-in

Orchestrator uses the verified issuer and subject (`iss` and `sub`) to look
up a persistent local owner ID. A new identity receives an owner ID on first
use. The dashboard issues each enrollment key for that owner.
Display names and email addresses can change independently of
device ownership.

To keep devices previously enrolled under a proxy or operator-assigned owner,
verify the exact existing owner ID and independently verify the subject issued
for this OIDC client. A provider can issue different subjects to different
clients for the same person. On the Orchestrator host, run the following as a
local account with write access to the existing registry. On Linux and macOS
the registry file must be private to its owner (mode `0600`).

```bash
ozwell-orchestrator device-admin link-oidc \
  --database /var/lib/ozwell-orchestrator/orchestrator.sqlite \
  --user '<existing owner ID>' \
  --issuer 'https://identity.example.com/application/o/ozwell/' \
  --subject '<verified subject for this client>'
```

Use the installed binary at
`/opt/ozwell-orchestrator/current/node_modules/.bin/ozwell-orchestrator` for
the systemd setup. Each owner can be linked to one OIDC identity. Link before
first sign-in when possible. A later link requires that the automatically
assigned owner has no devices or live enrollment credentials. After linking,
refresh the dashboard to verify the existing inventory.

### Browser sign-in behind oauth2-proxy

For an installation using the legacy browser integration, leave the
`ORCHESTRATOR_OIDC_*` settings unset, enable authentication on
the proxy route and set these values in the device service environment. For a
systemd installation, edit `/etc/default/ozwell-computer-orchestrator` and
restart `ozwell-computer-orchestrator`.

```sh
ORCHESTRATOR_PUBLIC_URL=https://orchestrator.example.com
ORCHESTRATOR_BROWSER_SESSION_COOKIE=__Host-oauth2_proxy
```

Use the session cookie name configured by your proxy. The HTTPS origin must
serve oauth2-proxy's `/oauth2/userinfo`. Orchestrator sends the session cookie
there to verify each page request. It uses the returned `user` field as the
device owner and `preferredUsername` as the display name. The dashboard verifies
the same session before generating a pairing key. Management and MCP clients use
the Orchestrator bearer credential.

A proxy that challenges every path will also challenge visitors to the public
page and redirect Neb's enrollment requests. Native OIDC allows the HTTPS proxy
to forward traffic while Orchestrator authenticates each protected route.

### Standalone device downloads

Linux service setup retrieves the release-pinned device installers and verifies their sizes and SHA-256 digests before activation. It stores them under `/opt/ozwell-orchestrator/installers/<release-tag>/`. The remote device needs only the download for its own operating system and CPU.

The repository’s Orchestrator Docker image also stages these files at build time. For a foreground service or a custom container image, run `ozwell-orchestrator installers /path/to/installers` once and set `ORCHESTRATOR_NEB_INSTALLER_DIR` to the versioned directory the command prints. Mount that directory read-only for the service. Orchestrator offers the platform builds present there. The server adds the authenticated owner’s short-lived invitation while streaming each file. Platform templates contain no device credentials.

### Enroll and connect a device

1. Sign in and click **Add device**. The dashboard creates a single-use link for your account, valid for three minutes.
2. Download the launcher on the target device. On Windows, double-click the `.exe`. On macOS, open the `.dmg`, then **Connect Neb**. Confirm your Orchestrator address and sharing choices in the app. On Linux, run the downloaded `.sh` with `sh`. The downloads include the runtime and the dependencies for that platform. Choose what to share and keep Neb running. The same page offers optional curl and npx commands for computers that already have Node.js 24+ and npm.
3. Click **OK** to return to your devices. The device shows **Online** once it has connected. To connect another device or replace an expired link, click **Add device** again.

Treat the setup link and its downloads as private. Anyone with an unused link can enroll one device to its owner. The link stays valid when you download a launcher. Neb redeems it when it registers the device. Configure reverse proxies and request logging to omit the full path for `/pair/*`.

By default, the dashboard uses the CLI bundled with this Orchestrator for its npx command. If your npm registry serves an `ozwell` release with positional pairing links, set `ORCHESTRATOR_NEB_NPM_PAIRING_AVAILABLE=true` to show `npx ozwell neb '<pairing-url>'`.

#### Operator-issued enrollment files

Choose the admin command for your installation. For the Linux service, run
this shell function on the server. The CLI reads the management credential
directly from the root-only service environment.

```bash
device_admin() {
  sudo /opt/ozwell-orchestrator/current/node_modules/.bin/ozwell-orchestrator device-admin \
    --env-file /etc/default/ozwell-computer-orchestrator "$@"
}
```

For a foreground checkout, open a second terminal in `orchestrator/` and use
the token file from the startup example.

```bash
device_admin() { node src/device-admin.ts --token-file /tmp/ozwell-orchestrator-token "$@"; }
```

Then issue a credential for the intended owner.

```bash
device_admin --user alice enroll --out /tmp/ozwell-device-enrollment
```

The credential is owner-bound, single-use and expires after five minutes by
default. The CLI writes it to a private file. Securely transfer that file to the
target device if it runs elsewhere; the management token stays with the
operator. For a remote Orchestrator, add `--url https://orchestrator.example.com`
to administrative commands.

On the target, install Neb and its backend, then review local sharing using the
instructions in [neb.md](neb.md). Run the connector under the target OS account.

```bash
neb configure
neb --update-url off \
  --orchestrator https://orchestrator.example.com \
  --enrollment-token-file /tmp/ozwell-device-enrollment \
  --connector-state-file "$HOME/.config/nebuchadnezzar/device.json" \
  --device-name "My device session"
```

Use your proxy's hostname in the command above. When Neb and Orchestrator are
both on your development machine, use `--orchestrator http://127.0.0.1:8080`
with the default listener. Installed `neb` is equivalent to `node dist/neb/cli.js`.
Automatic backend selection uses macOS, Windows or Linux/X11. A Linux host attaches to an existing
`$DISPLAY`; Neb does not create an Xvfb desktop. For Windows shell quoting,
login-task setup and OS permissions, use the platform instructions in the Neb
guide rather than copying the POSIX command verbatim.

The local checklist exports desktop, shell and file APIs. Fresh defaults are all
checked; the owner can save a subset or `none`. First startup in an interactive
terminal opens that checklist if no policy exists, before driver or network
startup. Unattended startup with no policy uses all three defaults, so configure
explicitly before deployment. Existing saved choices are preserved. Configuration
changes take effect after restarting Neb. A policy that omits desktop avoids
native desktop-driver startup and session probing entirely.

These choices control exported API categories, not OS isolation. A shared shell
runs as the daemon's OS account and can access its files, processes or GUI
indirectly; the file API root does not sandbox that shell. Desktop use also needs
the OS permissions and an available, unlocked interactive session.

The connector state contains a private device key. Protect and persist it; after
enrollment, reconnect with the same state and omit the consumed enrollment-file
option. Each OS user/daemon needs its own connector identity, port and local state.
Use separate token-file parent directories or explicit EMP paths, too. Running a
daemon per login does not make every login simultaneously eligible for desktop
input. Locked/inactive/unknown desktop states fail closed; shell availability is
reported separately and can remain available under that OS account.

### Discover targets and coordinate agents

Run these commands in the shell where you defined `device_admin`. Replace
`<device_id>` with the ID returned by inventory:

```bash
device_admin --user alice list
device_admin --user alice status <device_id>
device_admin --user alice \
  --agent agent-one call <device_id> get_session
```

Inventory includes offline registrations, advertised tool names, OS session
state, shared assets and coordination status. Offline inventory is historical.
Check `desktop_available`, `shell_available` and `files_available` independently;
an authenticated connection alone does not mean the desktop is usable.

Acquire a lease before desktop calls, including screenshot, window discovery and
accessibility reads. Keep the same user and agent label for its lifetime:

```bash
device_admin --user alice \
  --agent agent-one acquire <device_id> --lease-file /tmp/ozwell-desktop-lease.json
device_admin --user alice \
  --agent agent-one call <device_id> list_windows --lease-file /tmp/ozwell-desktop-lease.json
device_admin --user alice \
  --agent agent-one renew <device_id> --lease-file /tmp/ozwell-desktop-lease.json
device_admin --user alice \
  --agent agent-one release <device_id> --lease-file /tmp/ozwell-desktop-lease.json
```

Use `--args-file <json-file>` for tool arguments. A competing caller is refused
while the desktop is reserved. The default lease is 60 seconds; `--ttl-ms` accepts
1,000 through 300,000 ms. Renew before expiry; stale lease IDs or fences cannot
admit new desktop work. Release does not cancel already admitted work, and is
refused while desktop work is in flight. Shell and file calls require their
locally enabled categories but do not require the desktop lease.

There is one desktop lease **per connector**, not one broker spanning all users
and daemons on a host. Direct local API/viewer/VNC clients and physical operator
input are outside this lease. An instrument shared across login sessions, such
as a microscope, needs the future host-wide resource arbiter and an appropriate
adapter or interlock before these leases can be treated as instrument ownership.

### Use MCP: device and virtual-computer catalogs

Point a Streamable HTTP MCP client at `https://orchestrator.example.com/mcp`
through your proxy, or `http://127.0.0.1:8080/mcp` locally. Supply these headers.

```text
Authorization: Bearer <ORCHESTRATOR_TOKEN>
X-Ozwell-User-Id: alice
X-Ozwell-Agent-Name: agent-one
```

`X-Ozwell-User-Email` and `X-Ozwell-User-Name` are optional metadata. A missing or
wrong bearer token returns 401; a missing user ID returns 400. The Orchestrator
handles each MCP POST with a fresh server; clients do not need a persistent
Orchestrator MCP session.

| Path | Tools and target selection | Coordination boundary |
|---|---|---|
| Registered devices | `list_devices`, `device_status`, `acquire_device`, `renew_device`, `release_device`, `device_call` | One connector desktop lease; shell and file APIs are independent |
| Optional managed virtual computers | `list_computers`, `create_computer`, `get_computer`, `start_computer`, `destroy_computer`, plus generated computer tools with `instance_id` | Existing per-operation input queue; no registered-device lease broker |

For devices, discover each target's advertised tool names first. Inventory does
not contain per-device argument schemas: use the [MCP tool catalog](mcp-tools.json)
and backend documentation for argument shapes. `device_call.arguments` is a
generic object. Call `device_call`
with `device_id`, the advertised tool `name`, and its `arguments`. Desktop calls
also carry `lease_id` and `fence`, obtained from `acquire_device`; renew and release
use those fields too. Tools and capabilities differ by OS backend, saved sharing
policy and session availability. The device catalog is not a promise that every
computer tool works on every native target. Administrative enrollment/revocation
use `device-admin.ts` or the management HTTP API, not additional public MCP tools.
The device's local API token is not forwarded to the client.

In provider mode, the generated [computer catalog](mcp-tools.json) supplies the
usual tool schemas. For example, `screenshot` takes `instance_id`; the proxy
removes that routing argument before calling the virtual computer. It does not
use the registered-device lease fields. Enabling both modes adds both catalogs
at the same endpoint without changing these target-selection rules.

Ownership and local policy serve different purposes: the Orchestrator scopes
registrations and managed computers to the asserted owner ID; Neb chooses which
local APIs it exports, checks current OS session availability and enforces the
reverse-channel desktop lease. The current pilot has no device-specific WebAuthn
approval or bounded delegated grant. Enabling a local asset is not a remote grant,
and acquiring a lease does not broaden the owner's saved policy.

### One agent across devices and a virtual computer

With both modes enabled, keep the same trusted caller headers. Each JSON block
below is an MCP `tools/call` **`params` object**, not a raw HTTP request or a
complete JSON-RPC envelope. Replace target IDs and lease values with real responses.

First discover the registered devices and inspect each target's availability:

```json
{"name":"list_devices","arguments":{}}
```

```json
{"name":"device_status","arguments":{"device_id":"<desktop-device-id>"}}
```

```json
{"name":"device_status","arguments":{"device_id":"<shell-device-id>"}}
```

For a Neb device exporting an available desktop, acquire its lease, then use the
returned `id` as `lease_id` and the returned `fence` (7 is illustrative):

```json
{"name":"acquire_device","arguments":{"device_id":"<desktop-device-id>"}}
```

```json
{"name":"device_call","arguments":{"device_id":"<desktop-device-id>","name":"screenshot","arguments":{},"lease_id":"<lease.id>","fence":7}}
```

```json
{"name":"release_device","arguments":{"device_id":"<desktop-device-id>","lease_id":"<lease.id>","fence":7}}
```

A second Neb device exporting shell can report its OS account without a desktop
lease, including when its desktop is unavailable:

```json
{"name":"device_call","arguments":{"device_id":"<shell-device-id>","name":"run_command","arguments":{"command":"whoami"}}}
```

For a virtual computer, list existing allocations; create only if one is needed.
Use the selected/created `instance_id` once it is ready:

```json
{"name":"list_computers","arguments":{}}
```

```json
{"name":"create_computer","arguments":{"display_name":"Analysis workspace"}}
```

```json
{"name":"run_command","arguments":{"instance_id":"<virtual-computer-id>","command":"whoami"}}
```

Keep screenshot, window/snapshot and job IDs bound to their originating target.
Coordinates and leases do not transfer between targets. This workflow has no
atomic/global reservation; provider VMs have no registered-device lease.

### Revoke, disconnect and reconcile uncertain work

In the same administrative shell, revoke a registration with:

```bash
device_admin --user alice revoke <device_id>
```

Revocation is durable and closes its live reverse channel. A revoked connector
needs a new key/state and fresh enrollment to return; ordinary offline
registrations remain in inventory. Disconnects and reconnects invalidate old
lease generations. They do not automatically replay mutations.

A dispatched call that loses its result may have completed. Treat
`completion_unknown` as an operator reconciliation task, never a reason to repeat
a mutation. The local broker persists fencing and unfinished desktop work; status
can report `coordination.completion_unknown` even with no current lease. After a
restart, new desktop work remains blocked until uncertain occupancy is resolved.

After stopping the daemon and verifying that the actual work has ended and the
desktop is idle, run this locally from the repository root:

```bash
node dist/device/reconcile.js \
  --state-file "$HOME/.config/nebuchadnezzar/device.json" --confirm-idle
```

This takes the same connector identity lock, advances fencing and clears the
uncertain ledger. It cannot stop or undo work. Do not discard the identity or
ledger to bypass uncertainty; remove a stale `.lock` only after verifying that
its owner is no longer running. Windows power-loss durability remains a native
verification gate in the plan.

Neb also has a **local** emergency cut-off: `neb --emp` persists a latch, severs
reverse and local HTTP/WebSocket access and exits the daemon with code 70. A
latched restart exits 78. `neb --rearm` refuses while the owning daemon is
running; stop it, rearm locally, then restart manually. There is no remote EMP or
rearm API. The default latch is `neb.emp` beside the local token file; select the
same state paths as the daemon, or pass `--emp-file` explicitly. Independent
daemons need distinct token parent directories or explicit EMP files.

The monitor runs at a scheduled interval of about 100 ms plus request admission
checks; an event-loop stall can delay it. EMP does not roll back prior effects or
guarantee cancellation of detached commands or acquisitions, and is not a
security boundary against code already running as the same OS account. Rearming
does not reconcile uncertain desktop work. EMP applies to Neb, not a managed
ozwell-computer VM/container; use provider lifecycle controls for those.

### Standalone container and state recovery

From `orchestrator/`, with `ORCHESTRATOR_TOKEN` set in `.env` or the environment:

```bash
docker compose -f compose.device.yml up -d --build
```

[compose.device.yml](../orchestrator/compose.device.yml) runs one device-mode
Orchestrator, publishes `127.0.0.1:8080` by default and persists the whole SQLite
directory in `device-state`. For remote devices, set `ORCHESTRATOR_PUBLIC_URL`
to the HTTPS proxy origin in `.env`. For a same-host debug run, set
`ORCHESTRATOR_PUBLISH_PORT=8090` to publish on an alternate loopback port.
Compose uses the published port for its default local enrollment origin. The
provider/observability Compose stack below is a different profile.

For browser login, put the public HTTPS origin and the OIDC client settings in
the environment or the Compose project's protected `.env` file.
[Browser sign-in settings](#browser-sign-in-with-openid-connect)

To supply the client secret as a file, set
`ORCHESTRATOR_OIDC_CLIENT_SECRET_FILE=/run/secrets/oidc_client_secret` and
mount the file at that path in the container. For example, save this override
as `compose.oidc-secret.yml` beside `compose.device.yml`. Use a source file
readable by the container's `node` user.

```yaml
services:
  orchestrator:
    secrets:
      - oidc_client_secret
secrets:
  oidc_client_secret:
    file: /etc/ozwell/oidc-client-secret
```

```bash
docker compose -f compose.device.yml -f compose.oidc-secret.yml up -d --build
```

Mount the SQLite parent directory, not just the database file. Make it writable
by the runtime account and retain journal/WAL files. Stop the process for a cold
backup, or use SQLite's consistent backup mechanism; copying only a live database
file can omit committed journal state. Restore the registry and protected
connector state deliberately, then inspect inventory and uncertain operations
before admitting desktop work. Unsupported storage must fail rather than fall
back to a fresh ephemeral registry. Keep independent installations' databases,
credentials and enrollment separate; matching owner labels do not federate them.

## Optional managed virtual computers

Set `PROVIDER_URI` to enable provisioning through Docker or opensource-server.
Without device mode, this is the existing provider-only Orchestrator; with device
mode, these tools coexist with registered devices. The provider is authoritative
for allocations, URLs, access tokens and owner metadata; the managed path does
not require an Orchestrator registry. Infrastructure attribution such as
`owner=email` is separate from the owner-ID checks made on every MCP request.

The management tools are:

- `list_computers`: returns the caller's computers and provider status without a
  readiness probe.
- `create_computer`: optionally accepts `display_name`; allocates and starts a
  virtual computer.
- `get_computer`: checks status/readiness for an `instance_id`.
- `start_computer`: starts a stopped computer. Calls on stopped computers return
  `computer_stopped`; use this tool before retrying.
- `destroy_computer`: deletes the computer **and its storage**.

Create, get and start poll provider state and `GET /health` for about 40 seconds,
returning `ready: false` if startup needs longer. Call `get_computer` again rather
than allocating a duplicate. Health is 204 once the X display is connected.
Results include `instance_id`, status, readiness and a token-bearing `viewer_url`
for the user to watch or take over. Treat that URL as a credential.

`ORCHESTRATOR_MAX_INSTANCES` limits each owner's allocations, including stopped
ones. A `quota_exceeded` response lists existing computers: reuse one, or destroy
one only after the user explicitly agrees. Ownership mismatches are reported as
`target_unavailable`. On a refused connection or proxy 503, the Orchestrator
checks provider state and reports `computer_stopped` when appropriate.

For a proxied tool, the Orchestrator resolves the owned computer, authenticates
to its `/mcp` using the instance token and returns its `CallToolResult`. It caches
sessions by computer, user and agent label, reinitializes a lost MCP session once
on HTTP 400/404, and closes sessions idle for five minutes. The viewer roster uses
`X-Ozwell-Agent-Name`, falling back to `agent`. Keep agent labels distinct when
coordinating multiple clients; these labels still come from the trusted caller.

Each proxied call has an 11-minute HTTP timeout. `run_command` waits at most 50
seconds (`wait_ms`, default 25 seconds), then returns a running job for
`command_output` polling. Command lifetime is separate: `timeout_ms` defaults to
one hour and permits up to 24 hours. Follow job/output receipts rather than
resubmitting the command after a wait response or uncertain result.

## Managed deployment and configuration

Unless stated otherwise, commands in the remaining sections run from
`orchestrator/` at the repository root. For a fresh shell, start with
`cd orchestrator`. These deployment commands describe provider-backed computers;
they do not enable device mode or its SQLite registry automatically.

```bash
npm ci
cp .env.example .env   # then edit
npm start
```

`npm start` reads `orchestrator/.env` if it exists (git-ignored). Variables already set in
the environment take precedence.

| Variable | Default | |
|---|---|---|
| `PROVIDER_URI` | required in provider-only mode; optional in device mode | provider and its settings; the scheme selects the provider |
| `ORCHESTRATOR_TOKEN` | (required) | pre-shared key; Ozwell sends `Authorization: Bearer <psk>` |
| `ORCHESTRATOR_AUTH_DISABLED` | `false` | provider-only development escape hatch; no PSK, so any caller can claim any user. Rejected in device mode |
| `ORCHESTRATOR_HOST` / `ORCHESTRATOR_PORT` | `127.0.0.1` / `8080` | listen address |
| `TOOL_CATALOG` | bundled MCP tool catalog | optional path to the proxied tool definitions |
| `ORCHESTRATOR_MAX_INSTANCES` | unlimited | computers each user may have |
| `COMPUTER_FRAME_ANCESTORS` | none | origins (e.g. `https://app.example.com`) allowed to embed the viewer in an iframe; passed to computers when they are created as `OZWELL_COMPUTER_FRAME_ANCESTORS`, so existing computers keep their value |
| `LOG_LEVEL` | `info` | |
| `ORCHESTRATOR_INTERNAL_HOST` / `ORCHESTRATOR_INTERNAL_PORT` | `127.0.0.1` / off | internal listener for vmagent: `/metrics`, `/sd`, `/instances/:id/metrics`. Never public |
| `ORCHESTRATOR_INTERNAL_TOKEN` | none | bearer token the internal listener requires; required unless it's on loopback |
| `ORCHESTRATOR_SD_ADDRESS` | the internal host:port | address vmagent uses to reach the internal listener |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `_LOGS_ENDPOINT` | off | OTLP (HTTP, protobuf) export of traces and the orchestrator's logs |
| `ORCHESTRATOR_LOG_SHIP_URL` | off | VictoriaLogs `…/insert/journald/upload`: pull every computer's journal there |
| `ORCHESTRATOR_TRACE_SHIP_URL` | `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | VictoriaTraces `…/insert/opentelemetry/v1/traces`: pull every computer's spans (`GET /api/v1/traces`) there, tagged `ozwell.instance_id`; `off` disables it |
| `ORCHESTRATOR_LOG_POLL_MS` / `ORCHESTRATOR_OP_TIMEOUT_MS` | `5000` / `600000` | log pull interval; operation timing timeout |

Configure the workspace MCP server as `http(s)://<orchestrator>/mcp`
(Streamable HTTP) with `Authorization: Bearer <psk>` and trusted
`X-Ozwell-User-Id` / `X-Ozwell-Agent-Name` headers as described above. Put TLS in
front of remote access. This custom-header pilot is not the planned OIDC/MCP
OAuth integration for general clients.

### With Docker Compose (orchestrator + metrics, logs, traces, Grafana, grafana-mcp)

Rollout on the orchestrator host:

1. `sudo install -m 600 -o "$USER" /etc/default/ozwell-computer-orchestrator .env`
   (or `cp .env.example .env` on a new host).
2. Add to `.env` (generate each with `openssl rand -base64 32`):
   `ORCHESTRATOR_INTERNAL_TOKEN=…`, `GF_SECURITY_ADMIN_PASSWORD=…` and
   `MCP_GRAFANA_SERVER_TOKEN=…`.
3. `sudo systemctl disable --now ozwell-computer-orchestrator`
4. `docker compose up -d --build`, then `deploy/smoke.sh`.
5. Point the reverse proxy at `127.0.0.1:8080`, or the port set in `ORCHESTRATOR_PUBLISH_PORT`. Add Grafana at
   `127.0.0.1:3000` and set `GF_SERVER_ROOT_URL` in `.env` to its public URL. If
   grafana-mcp should be reachable from other machines, add it at `127.0.0.1:8000` and set
   `GRAFANA_MCP_ALLOWED_HOSTS` to its public hostname (see "LLM access for root-cause
   analysis").

Rollback: `docker compose down && sudo systemctl enable --now ozwell-computer-orchestrator`.

An existing stack needs `MCP_GRAFANA_SERVER_TOKEN` in `.env` before its next `git pull`
and `docker compose up` (or `docker rollout`): compose refuses to start without it.

#### Alerts

Grafana Alerting evaluates the rules in `deploy/grafana/provisioning/alerting/` and
emails them: `rules.yml` (the rules, with `severity` `critical` or `warning`),
`contact-points.yml` (email), `policies.yml` (one email per alert name and provider, not
one per computer) and `templates.yml` (the email, with a link to the Instance
drill-down dashboard). They are read-only in the UI; change them in the repo. Emails
carry computer ids, never owner emails or tool arguments.

What each alert means, its threshold and what to check first:
[alerts.md](alerts.md). Update it with `rules.yml` (a test checks every rule
is listed).

Set in `.env` (nothing secret is committed):

| Variable | |
|---|---|
| `ALERT_EMAIL_TO` | recipients, `;`-separated |
| `GF_SMTP_ENABLED` | `true` to send email |
| `GF_SMTP_HOST` | `host:port`, e.g. `smtp.example.com:587` |
| `GF_SMTP_USER` / `GF_SMTP_PASSWORD` | SMTP login, if any |
| `GF_SMTP_FROM_ADDRESS` / `GF_SMTP_FROM_NAME` | sender |
| `GF_SMTP_STARTTLS_POLICY` | `OpportunisticStartTLS` (default), `MandatoryStartTLS` or `NoStartTLS` |
| `GF_SERVER_ROOT_URL` | Grafana's public URL: the links in emails use it |

Unlike dashboards, alerting files are only read when Grafana starts: after changing them
or these variables, run `docker compose up -d grafana` (`.env` changes) or
`docker compose restart grafana` (file changes). Alert state survives restarts (it is in
the `grafana` volume). To check the email settings, use **Test** on the `ozwell-email`
contact point (Alerting → Contact points).

Not covered: if Grafana or the host stops, alerts stop silently, and nothing checks the
orchestrator's public URL from outside.

#### LLM access for root-cause analysis

`grafana-mcp` ([grafana/mcp-grafana](https://github.com/grafana/mcp-grafana), pinned)
gives an MCP client (Claude Code, OpenCode, VS Code, ...) read-only access to the
metrics, logs and traces through Grafana, to investigate incidents.

- **Endpoint:** `http://127.0.0.1:8000/mcp` (Streamable HTTP). Like Grafana, it
  publishes its own port (`GRAFANA_MCP_BIND`, `GRAFANA_MCP_PORT`), and is never on the
  computers network. From another machine, tunnel it (`ssh -L 8000:127.0.0.1:8000
  <host>`) or route a hostname to it in the external reverse proxy, with TLS.
- **Host check:** grafana-mcp answers only requests whose `Host` is
  `localhost`/`127.0.0.1`/`[::1]` with the published port, or one of
  `GRAFANA_MCP_ALLOWED_HOSTS` (comma-separated; set it to the reverse proxy's hostname,
  e.g. `grafana-mcp.example.com`). Anything else gets 403 `host not allowed`. A tunnel
  must use the same local port.
- **Caller token:** clients send `Authorization: Bearer <MCP_GRAFANA_SERVER_TOKEN>` (from
  `.env`). It only opens grafana-mcp; it is not a Grafana credential.
- **Grafana credential:** one Viewer service account, `mcp`, shared by every caller. The
  one-shot `grafana-mcp-token` service (`deploy/grafana-mcp/bootstrap-token.ts`) runs on
  every `docker compose up`: it creates the account or resets its role to Viewer, writes
  a new token to the `grafana-mcp-token` volume, which grafana-mcp re-reads on every
  request, then revokes the older tokens. Nothing is set by hand. If it fails (see
  `docker compose logs grafana-mcp-token`), grafana-mcp doesn't start. Grafana applies
  `GF_SECURITY_ADMIN_PASSWORD` only on its first start: after changing it, also run
  `docker compose exec grafana grafana cli admin reset-admin-password '<new>'`.
- **Read-only:** `--disable-write` (no create, update or delete tools), `--disable-api`
  (no raw Grafana API passthrough), only the tool categories RCA needs, and a Viewer
  token, so Grafana refuses writes anyway. Choosing another Grafana (`X-Grafana-URL`) is
  off; a caller can still send its own `X-Grafana-Service-Account-Token`, which only
  gives it what that token already allows.
- **Data:** metrics through VictoriaMetrics, logs through VictoriaLogs (LogsQL, with the
  Loki tools), traces through `VictoriaTraces (Tempo)`, a Tempo datasource on
  VictoriaTraces' Tempo-compatible API (experimental there; the dashboards keep the
  Jaeger one).
- **RCA instructions:** [RCA guide](../orchestrator/deploy/grafana-mcp/rca-guide.md)
  explains our data (metric names, log fields, span names, a recipe and pitfalls). Every
  client gets it in the server instructions (`--instructions-append`); it can also be
  loaded as a prompt or skill. Restart grafana-mcp after changing it
  (`docker compose up -d --force-recreate grafana-mcp`).
- **Privacy:** whatever the tools read goes to the LLM provider behind the client: full
  tool arguments, user emails, computers' journals. Only use models covered by an
  appropriate agreement (or self-hosted). grafana-mcp logs at `info`; don't raise it to
  `debug`, which logs Grafana responses.

Connect a client, e.g. Claude Code. The token is read from the running container, so it
is exactly what Compose resolved from `.env` (quotes and all):

```bash
token=$(docker compose exec -T grafana-mcp printenv MCP_GRAFANA_SERVER_TOKEN)
claude mcp add --transport http ozwell-grafana http://127.0.0.1:8000/mcp \
  --header "Authorization: Bearer $token"
```

or any client's JSON configuration:

```json
{ "mcpServers": { "ozwell-grafana": { "type": "http", "url": "http://127.0.0.1:8000/mcp",
  "headers": { "Authorization": "Bearer <MCP_GRAFANA_SERVER_TOKEN>" } } } }
```

Then ask, e.g., "why did create_computer fail for ozc-abc123 around 14:00 UTC?".

#### Updating provider-only deployments without dropping calls

This rollout procedure applies to the stateless provider-only mode. Do not run
multiple replicas of the SQLite registered-device pilot: shared device-channel
routing and cluster storage are not implemented.

Install [docker-rollout](https://github.com/wowu/docker-rollout) once:

```bash
mkdir -p ~/.docker/cli-plugins
curl -fsSL https://raw.githubusercontent.com/wowu/docker-rollout/main/docker-rollout -o ~/.docker/cli-plugins/docker-rollout
chmod +x ~/.docker/cli-plugins/docker-rollout
```

Then update with:

```bash
git pull
docker rollout orchestrator   # builds, starts the new one, then drains and removes the old one
docker compose up -d          # the other services (the orchestrator is already current)
```

With the docker:// provider, pass both files to both commands (otherwise the new
orchestrator starts without the Docker socket and the computers network):

```bash
docker rollout -f compose.yml -f compose.docker.yml orchestrator
docker compose -f compose.yml -f compose.docker.yml up -d
```

`proxy` (Caddy) publishes host port 8080 by default and sends calls to whichever orchestrators are running.
A stopping orchestrator finishes its in-flight calls (up to 11 min) and refuses new ones,
which Caddy retries on the new one. Plain `docker compose up -d` still updates the
orchestrator, but by stopping it first: calls wait up to 30 s in Caddy for the new one.

Computer log/trace collection requires a compatible runtime exposing those routes;
check the deployed version when only metrics appear. The provider puller does not
automatically collect telemetry from registered Neb devices.

docker:// provider: also set `DOCKER_GID` (`stat -c %g /var/run/docker.sock`) and add
`-f compose.yml -f compose.docker.yml` to the `docker compose` and `deploy/smoke.sh`
commands.

## Admin CLI

`ozwell-orchestrator admin` (or `bin/admin` in the checkout) manages computers for every user with the orchestrator's own configuration
(`PROVIDER_URI` and the provider's secrets). It talks to the provider and to the computers
directly, not to a running orchestrator. Being able to run it (shell on the host or in the
container) is the admin check: there is no network API or extra token.

```bash
# Docker Compose (the container already has the configuration)
docker compose exec -e OZWELL_ADMIN_OPERATOR=$USER orchestrator bin/admin list

# Linux system service with a provider configured
sudo node --env-file=/etc/default/ozwell-computer-orchestrator \
  /opt/ozwell-orchestrator/current/node_modules/.bin/ozwell-orchestrator admin list

# development, from orchestrator/ (also `npm run -s admin -- list`)
bin/admin list
```

`bin/admin` works from any directory. It loads `orchestrator/.env` when there is one
(variables already set win; no notice when there isn't), then preloads `src/telemetry.ts`
so its audit lines and traces are exported like the orchestrator's.

```
admin list   [--user <id|email>] [--json]
admin create --user <id> [--email <email>] [--name <display name>] [--id <id>] [--wait] [--timeout <duration>] [--json]
admin delete (--id <id>… | --user <id|email> | --all) [--yes] [--json]
admin update (--id <id>… | --user <id|email> | --all) [--parallel <n>] [--timeout <duration>] [--force] [--json]
```

- **`--user`** matches the owner id, or the owner email (case-insensitive). `--id` can be repeated.
- **`list`** shows id, owner, name, status, stopped and created, plus for running computers
  their version and who is connected now (blank when a computer doesn't answer within 5 s).
- **`create`** requires `--user`; `--email` too with `opensource-server` `owner=email` (it
  picks the account). `--id` sets the id (a DNS label; an existing id is an error).
  `ORCHESTRATOR_MAX_INSTANCES` is not enforced, only warned about. `--wait` waits for it to
  be ready (default 5 min), like `create_computer`.
- **`delete`** shows the targets (with who's connected) first. `--all` and `--user` need
  `--yes`, or typing `delete <n>` on a terminal; `--id` doesn't ask.
- **`update`** uses each computer's own update (`/api/v1/update`, the same as the viewer's),
  not a system upgrade. It skips computers that are stopped (it won't start them), have
  updates switched off, or have someone connected (an update restarts the server, dropping
  viewers and MCP sessions; `--force` updates anyway). Current computers are reported as
  such. It waits for each upgrade, through the restart, up to `--timeout` (default `15m`),
  `--parallel` at a time (default 4), and prints the end of the upgrade log on failure.
- **Output:** a table, or with `--json` one JSON object per computer (stdout; messages and
  the summary go to stderr). Tokens are never printed.
- **Exit codes:** `0` all succeeded, `1` some failed or were skipped, `2` usage or
  configuration error.
- **Audit:** every create, delete and update is a structured log line on stderr
  (`component: admin`, with an `operator`). With the OTLP endpoints set (they are in
  `compose.yml`), the lines and the CLI's traces also go to VictoriaLogs and VictoriaTraces,
  under the service name `ozwell-computer-admin` (unless `OTEL_SERVICE_NAME` is set);
  output from `docker compose exec` otherwise isn't kept.
- **Operator:** `--operator <name>` (with any command), else `OZWELL_ADMIN_OPERATOR`, else
  `$SUDO_USER`, `$USER`, the OS account name, the uid. `docker compose exec` has no
  `$USER` and runs as `node`, so pass `-e OZWELL_ADMIN_OPERATOR=$USER` (as above) or
  `--operator` to record the real person.

Known gaps: the CLI is a separate process, so its operations don't appear in the running
orchestrator's operation metrics; and a computer it deletes stays in the running
orchestrator's lookup cache until its next tool call fails and is looked up again (then
reported as not found).

## Providers

`PROVIDER_URI`'s scheme selects a provider (`src/providers/index.ts`). The rest of the
URI, and the environment, are passed to it. A provider implements `list(owner)`, `listAll()`,
`get(id)`, `create({ owner, displayName })`, `start(id)` and `destroy(id)`. Each computer reports:
- `id`: provider-generated and DNS-compatible;
- `owner` and metadata;
- `status`, and `stopped` when it must be started before use;
- `internalUrl` (orchestrator → instance) and `externalUrl` (given to users);
- `token`.

### `docker` (reference)

```
docker:///var/run/docker.sock                  local daemon
docker://host:2375                             remote daemon (plain TCP)
  ?image=ghcr.io/mieweb/ozwell-computer:latest image (pulled if missing)
  &network=<name>                              network to attach to
  &publish=1&publish_host=<host>               publish 8080 on a random host port and use
                                               http://<publish_host>:<port>; otherwise the
                                               container's IP is used for both URLs
```

Containers are named `ozc-<random>` and labelled `org.mieweb.ozwell-computer.*` (owner,
display name, email, user name, created). The token is in the container's environment.
It's a reference implementation: it uses the same systemd settings as `compose.yml`,
applies no resource limits, and anyone with the Docker socket can read every token.

```mermaid
sequenceDiagram
    participant O as Orchestrator
    participant D as Docker Engine API
    participant K as Container ozc-xxxx
    Note over O,D: create(owner, displayName)
    O->>D: POST /containers/create?name=ozc-xxxx<br/>labels org.mieweb.ozwell-computer.*, env OZWELL_COMPUTER_TOKEN
    opt HTTP 404: image not present
        O->>D: POST /images/create?fromImage=...
        O->>D: POST /containers/create (retry)
    end
    O->>D: POST /containers/ozc-xxxx/start
    D->>K: start: systemd boots Xvfb, the session and the server
    O->>D: GET /containers/ozc-xxxx/json
    D-->>O: labels, token, container IP or published port
    Note over O,D: list(owner)
    O->>D: GET /containers/json?all=1, filtered on the managed and owner labels
    O->>D: GET /containers/{id}/json for each (token and network)
    Note over O,D: get(id)
    O->>D: GET /containers/{id}/json
    D-->>O: null unless it has the managed label
    Note over O,D: destroy(id)
    O->>D: GET /containers/{id}/json (must be managed)
    O->>D: DELETE /containers/{id}?force=1&v=1
    D->>K: kill, remove it and its anonymous volumes
```

`status` is Docker's container state (`created`, `running`, `exited`, ...). Both URLs
are `http://<container IP>:8080`, or `http://<publish_host>:<host port>` with `publish=1`.

### `opensource-server`

```
opensource-server://manager.example.com?site=<id>&domain=<external domain id>
  &template=ghcr.io/mieweb/ozwell-computer:latest
  &owner=tag|email
  &default_owner=<username>                     (owner=email only)
  &internal=external|ip
  &tls=0                                        (http, development only)
```

The API key comes from `OPENSOURCE_SERVER_API_KEY`.
- **Container:** each computer is an opensource-server container named `ozc-<random>`,
  with an `http` service on port 8080 published as `https://ozc-<random>.<domain>`.
  `authRequired` is off for the provider proxy, because the computer authenticates
  requests with its own token. This does not make the computer API anonymous.
- **Ownership:** it is always enforced by the Ozwell user id, kept in environment-variable
  tags (`OZWELL_ORCHESTRATOR_*`) next to `OZWELL_COMPUTER_TOKEN`. That is the only
  free-form metadata the API has.
  - `owner=tag` (default): containers belong to the API key's account.
  - `owner=email`: each container is also attributed to the opensource-server user whose
    email matches `X-Ozwell-User-Email`, so it appears in their dashboard. This needs an
    admin key, and creation fails for users without an opensource-server account,
    unless `default_owner=<username>` is set: then containers of users whose email is
    missing or matches no account are attributed to that opensource-server user instead.
- **Internal URL:** `internal=external` (default) reaches computers through their public
  URL. `internal=ip` uses `http://<ipv4>:8080`, for an orchestrator running on the
  site's network.
- **Starting:** the API has no start route. `start` asks for a restart job
  (`PUT /sites/<id>/containers/<id>` with `restart: true`), which starts an `offline`
  container. Only `offline` containers are restarted, concurrent starts share one
  request, and the request is stamped in `OZWELL_ORCHESTRATOR_START_REQUESTED`: for
  3 minutes no orchestrator enqueues another job, so a late job can't restart a
  computer that just came up.
- **Note:** an admin key lists every container on the site; non-orchestrator containers
  are ignored.

The paths below are relative to the API base `/api/v1`, e.g. `GET /users` is
`GET /api/v1/users`.

```mermaid
sequenceDiagram
    participant O as Orchestrator
    participant S as opensource-server API
    participant K as Container ozc-xxxx
    Note over O,S: create(owner, displayName)
    opt owner=email
        O->>S: GET /users
        S-->>O: the uid whose mail is X-Ozwell-User-Email (else default_owner, or creation fails)
    end
    O->>S: POST /sites/{site}/containers<br/>hostname ozc-xxxx, template, username (owner=email),<br/>env OZWELL_ORCHESTRATOR_* and OZWELL_COMPUTER_TOKEN,<br/>http service 8080 as ozc-xxxx.{domain}, authRequired false
    S->>K: create and start from the template image
    O->>S: GET /sites/{site}/containers?hostname=ozc-xxxx
    S-->>O: status, ipv4Address, externalUrl (may be empty while starting)
    Note over O,S: list(owner)
    O->>S: GET /sites/{site}/containers
    S-->>O: all containers, kept if MANAGED and OWNER tags match
    Note over O,S: get(id)
    O->>S: GET /sites/{site}/containers?hostname={id}
    Note over O,S: destroy(id)
    O->>S: GET /sites/{site}/containers?hostname={id}
    S-->>O: numeric container id
    O->>S: DELETE /sites/{site}/containers/{numeric id}
    S->>K: delete
```

`status` is opensource-server's. The orchestrator polls `/health` on the internal URL
(`https://ozc-xxxx.<domain>` or `http://<ipv4>:8080`) until the computer answers.
