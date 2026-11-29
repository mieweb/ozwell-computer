# Ozwell Orchestrator

Ozwell Orchestrator connects people and agents to their computers, applications
and shared equipment through one authenticated endpoint. Devices connect outward
to a self-hosted server; authorized clients discover their capabilities and run
work through that connection. Resource leases coordinate agents and local users.

The orchestrator connects two distinct products in the shared npm package:

- **ozwell-computer** runs a virtual Linux/X11 desktop in a container or VM on
  port **8080**, using `ozwell-computer` / `dist/cli.js`, its existing service and
  `OZWELL_COMPUTER_*` settings.
- **Nebuchadnezzar** (`neb` or `nebuchadnezzar`) runs on an actual device on port
  **2069**, using `dist/neb/cli.js`, `NEB_*` settings and the owner's persistent
  sharing policy. Fresh defaults enable desktop, shell and files; the owner can
  uncheck categories in local setup and save a subset or none.

The orchestrator handles enrollment, inventory, authorization and routing; each
runtime performs its local operations. The orchestrator keeps its own endpoint
(8090 in the local pilot). Neb and ozwell-computer reuse implementation and wire
protocols; their commands, state and intended machines are separate.

> The reverse-channel pilot below is runnable. The product contract following it
> describes the broader target; [plan.md](plan.md) tracks unfinished work. Existing
> managed-computer deployment instructions remain in [OPERATIONS.md](OPERATIONS.md).

## Runnable reverse-channel pilot

Wave one adds a standalone SQLite registry, single-use device enrollment,
Ed25519-authenticated outbound WebSocket connections, per-user inventory, session
and lock status, and desktop leases enforced by the connector before MCP calls.
It starts without opensource-server, a provisioning provider or a database service.
Existing provider mode remains available; setting `PROVIDER_URI` in device mode
also exposes the managed-computer tools.

This pilot uses an operator-managed bearer token and trusted
`X-Ozwell-User-Id`/`X-Ozwell-Agent-Name` headers. Any holder of that management token
can assert those labels; they are not independently authenticated user or agent
identities. Give the token only to a trusted operator or gateway. WebAuthn approval,
local passkey sign-in, OIDC/MCP OAuth, PostgreSQL, replica routing and instrument
adapters are not implemented by this pilot. There is one desktop lease per
connector, rather than a host-wide arbiter spanning independent daemons or OS
users. It coordinates reverse-channel callers; direct local API/VNC clients and
physical operator input do not participate in that lease. Cross-user instrument
arbitration remains future work.

Use Node.js 24 or newer. From a checkout, build the computer and install the
orchestrator dependencies. The full orchestrator test suite also needs both
dependency installs because its connector integration tests exercise the computer
package:

```bash
npm ci
npm run build
cd orchestrator
npm ci
node -e "require('node:fs').writeFileSync('/tmp/ozwell-orchestrator-token', require('node:crypto').randomBytes(32).toString('base64url'), {mode:0o600})"
ORCHESTRATOR_TOKEN="$(cat /tmp/ozwell-orchestrator-token)" ORCHESTRATOR_DEVICE_MODE=true npm start
```

The default listener is `127.0.0.1:8090`. SQLite is stored in
`ORCHESTRATOR_DATA_DIR/orchestrator.sqlite`, using the platform's user-data
directory by default. `DATABASE_URL=sqlite:///absolute/path/registry.sqlite`
overrides the file. A configured unsupported backend/profile fails startup;
`DEPLOYMENT_MODE=cluster` is not yet implemented. Device mode cannot disable
authentication. For a remote deployment, set a fixed HTTPS
`ORCHESTRATOR_PUBLIC_URL` and use a streaming/WebSocket-capable TLS ingress.

In a second terminal in `orchestrator/`, issue an enrollment credential for the
owner who will use the device. The command writes the credential to a private file:

```bash
node src/device-admin.ts --token-file /tmp/ozwell-orchestrator-token --user alice enroll --out /tmp/ozwell-device-enrollment
```

Configure Neb locally, then run it in the OS user/session to be exposed. For
example, from the repository root on a configured Mac:

```bash
node dist/neb/cli.js configure
node dist/neb/cli.js --backend macos --update-url off \
  --orchestrator http://127.0.0.1:8090 \
  --enrollment-token-file /tmp/ozwell-device-enrollment \
  --connector-state-file "$HOME/.config/nebuchadnezzar/mac-device.json" \
  --device-name "My Mac session"
```

Use `--backend windows` in an interactive Windows login or `--backend x11` with
the appropriate display on Linux. Follow the platform's native driver setup
first. An installed package runs the same command as `neb`; the checkout command
above uses `node dist/neb/cli.js`. Neb listens on 2069 by default; use `--port 2070`
or another explicit port for a second daemon on the same host. Use a distinct
persistent connector state file for each daemon/user.
It contains the private device key; keep it local. Once enrolled, subsequent
starts use that identity and need no enrollment credential. The enrollment
credential expires after five minutes and can be used once; remove its file
after successful registration. The local policy defaults to `~/.config/nebuchadnezzar/sharing.json`; the token
is `~/.config/nebuchadnezzar/token`. `--sharing-file` and `--token-file` select
per-agent state. Supply the same sharing path to `configure` and startup.

`neb configure` opens the local desktop/shell/files checklist. First setup starts
with all three checked. Up/Down moves, Space toggles and Enter saves;
Esc/Ctrl+C cancels without writing. Reopening setup restores the saved selection
exactly. For noninteractive provisioning, provide an explicit alternative set:

```bash
neb configure --share desktop,shell,files
neb configure --share shell
neb configure --share files --fs-root /path/to/shared/files
neb configure --share none
```

These examples replace the asset set; they are alternative choices. Without a
saved policy, desktop, shell and files are all ON. Saved subsets and `none` are
respected and never unioned with the fresh defaults. Neb snapshots policy at
startup, so stop, configure and restart to change it. `--share` is a configure option, and `--exec`/`--no-exec`
are rejected by Neb. When desktop is omitted, Neb starts without a desktop SDK,
session probe or capture; shell-only service use does not require a graphical
login. File APIs are independently enabled and default to the owner's home.
Sharing categories and the file root do not sandbox an unrestricted shell, which
retains the OS account's authority over other files and applications. Local
sharing does not create a remote grant or replace orchestrator authentication.

From `orchestrator/`, inspect inventory and call the session tool without taking
a desktop lease:

```bash
node src/device-admin.ts --token-file /tmp/ozwell-orchestrator-token --user alice list
node src/device-admin.ts --token-file /tmp/ozwell-orchestrator-token --user alice status <device_id>
node src/device-admin.ts --token-file /tmp/ozwell-orchestrator-token --user alice --agent agent-one call <device_id> get_session
```

Desktop operations, including screenshots, require owner-enabled desktop sharing,
an available OS session and the caller's lease. Acquire, use and release it with the same owner/agent label:

```bash
node src/device-admin.ts --token-file /tmp/ozwell-orchestrator-token --user alice --agent agent-one acquire <device_id> --lease-file /tmp/ozwell-desktop-lease.json
node src/device-admin.ts --token-file /tmp/ozwell-orchestrator-token --user alice --agent agent-one call <device_id> list_windows --lease-file /tmp/ozwell-desktop-lease.json
node src/device-admin.ts --token-file /tmp/ozwell-orchestrator-token --user alice --agent agent-one renew <device_id> --lease-file /tmp/ozwell-desktop-lease.json
node src/device-admin.ts --token-file /tmp/ozwell-orchestrator-token --user alice --agent agent-one release <device_id> --lease-file /tmp/ozwell-desktop-lease.json
```

`call` accepts `--args-file <json-file>` for tool arguments. A competing agent is
refused while the desktop is reserved. OS lock/inactive/unavailable state is
independent from the lease: desktop control is refused when the session is not
available, while independently owner-enabled shell/file tools remain usable without a
desktop lease. Shell permission grants the daemon account's capabilities and can
bypass application restrictions; it is for trusted callers in this pilot.

MCP clients can connect to `http://127.0.0.1:8090/mcp` using Streamable HTTP and
the same bearer/user/agent headers. Tools are `list_devices`, `device_status`,
`acquire_device`, `renew_device`, `release_device` and `device_call`. `device_call`
takes `device_id`, `name`, `arguments`, and for desktop work `lease_id`/`fence`.
The device's advertised tools and session state appear in inventory. The daemon's
local API token is never forwarded to the orchestrator.

These enrollment, inventory, lease and device-call routes belong to the
orchestrator. Neb’s local `:2069` viewer, `/api/v1/*` and `/mcp` are execution
surfaces with their own token; they are not the orchestrator’s control-plane API.
The reverse channel lets the orchestrator reach Neb without publishing that
local listener to the network.

### Local EMP

EMP is Neb-only; it does not control the virtual computer service.
`neb --emp` persistently latches an emergency stop on that device agent. It severs
Neb’s reverse connection and HTTP/MCP/WebSocket access and blocks new remote
work, including direct local API access. This is separate from releasing a
desktop lease or revoking a registration in the orchestrator. Restarting Neb
does not clear the latch.

The operator must inspect the machine, stop Neb or its service, and run
`neb --rearm` locally with the same Neb token/EMP-file configuration before
restarting it. The default latch is `neb.emp` beside the token file. `--emp-file`
or `NEB_EMP_FILE` selects an explicit per-daemon path, which must be shared by
that daemon and its local EMP/rearm commands and survive service/container
restarts. There is no remote EMP-reset route or MCP tool.
Different token filenames under one parent directory share the default latch;
use separate token-file directories or distinct explicit EMP paths for independent
daemons. Neb rejects a second daemon attempting to own the same EMP path.
See [the local recovery procedure](../README.md#local-emergency-stop-emp).

Neb checks the latch at request admission and schedules a monitor every 100 ms;
this is not a guaranteed deadline when the event loop is blocked. A tripped
running daemon exits 70; a startup blocked by the latch exits 78. Its startup
plaque reads `Mark III No. 11 — Nebuchadnezzar — remote access daemon.`; channel
readiness/loss and EMP messages retain the normal structured log fields.

EMP does not undo completed work or guarantee termination of detached commands
or instrument acquisitions. Their state still needs inspection and, where
applicable, the separate coordination-ledger reconciliation below. The
orchestrator reports the disconnected target as unavailable; it cannot rearm it.
The local CLI is not a security boundary against code already running with shell
authority as Neb’s OS account.

Revocation is `device-admin.ts ... revoke <device_id>`: the registry persists it
and closes the channel. Enrolling again after revocation requires a new connector
key/state file and a fresh enrollment credential. Offline registrations stay
visible with historical inventory. Connection loss/timeouts report `completion_unknown` for dispatched
work; do not replay mutations automatically. The broker persists fencing and
unfinished desktop work. `status.coordination.completion_unknown` reports an
uncertain desktop operation even when no lease is held. Automated reconciliation
is unfinished: stop the daemon, verify locally that old operations have ended and
the desktop is idle, then run this local-only command from the repository root
with the same connector identity path used to start the daemon:

```bash
node dist/device/reconcile.js \
  --state-file "$HOME/.config/nebuchadnezzar/mac-device.json" --confirm-idle
```

The command records the operator's idle-state assertion, advances fencing and
clears the unresolved ledger. It cannot stop or undo an operation. It requires
the daemon to be stopped and acquires its identity lock; if a crash left a stale
`.lock` file, verify that no owning daemon/process remains before removing only
that stale lock. Do not discard the identity or ledger to bypass an unresolved
operation. Windows power-loss recovery and directory-fsync behavior remain
unverified.

For one local-testing container, set `ORCHESTRATOR_TOKEN` and run
`docker compose -f compose.device.yml up --build` in this directory. It binds
only host loopback and persists the whole SQLite directory in `device-state`.
The existing `compose.yml` retains the managed-computer/observability deployment.

## Target product contract

The remaining sections specify capabilities beyond the runnable pilot above.

## Self-hosted installations

The same orchestrator supports local testing or runs as a shared cluster service.
`DEPLOYMENT_MODE` selects an explicit profile; it does not infer topology from a
hostname, installed software or the presence of opensource-server.

| Profile | Storage | Runtime services |
|---|---|---|
| `local` (default; local testing) | SQLite in a persistent directory | One process/container; built-in local sign-in; no external services |
| `cluster` | PostgreSQL configured by `DATABASE_URL` | Shared database and authenticated replica routing; built-in or existing identity |

Local testing mode binds to loopback. First-run setup creates the first
administrator through a single-use bootstrap credential available only to the
operator, then registers a passkey. It requires no external identity provider,
allocation service, Docker daemon or opensource-server. Optional providers add
computer provisioning; registered-device enrollment and control work without them.

Cluster mode uses a public HTTPS origin and can reuse an existing identity
provider or authenticating reverse proxy. For example,
`https://ozwell.example.org` uses the WebAuthn relying-party ID `ozwell.example.org`.
Local testing mode uses a fixed localhost origin/RP supported by the browser's
secure-context rules. Remote access requires a configured HTTPS endpoint; local
testing mode does not expose an unauthenticated LAN listener.

Each installation has its own issuer, database, signing keys, enrolled devices,
WebAuthn credentials and grants. DNS names are normalized to lowercase. Matching
email addresses do not merge accounts or confer access across installations.
Federation and cross-origin passkey sharing are off by default.

## Connect and work

1. Open the installation's console. Complete local setup or sign in through the
   configured identity integration. Register a passkey or security key for
   device-access approval.
2. Choose **Add device**. A local connector creates its machine key, then presents
   a short-lived pairing request. Confirm the device and key fingerprint in the
   console and approve enrollment with WebAuthn. The connector proves possession
   of that key before registration completes.
3. The connector maintains an authenticated channel, using TLS for remote
   connections or private IPC/loopback for the local connector. Its inventory lists
   authorized OS sessions, applications, resources and supported operations.
   An offline device remains registered and is shown as unavailable.
4. Connect an MCP client or agent. Review its requested device, session,
   capabilities and duration, then approve the grant with WebAuthn.
5. Reserve the resources needed for a task and start work. Watch progress, take
   over locally, cancel a run or revoke its grant from the console.

Approval authorizes a bounded period of work; it does not prompt for a passkey
on every click or heartbeat. Reconnection authenticates the connector's machine
key and rechecks existing authority. It cannot extend a grant or restore a
revoked enrollment.

## Architecture

```mermaid
flowchart TB
    human["People: console and approvals"] --> edge
    agents["Agents and MCP clients"] --> edge
    edge["Local listener or reverse proxy: route authentication"] --> orch
    orch["Orchestrator: identity, grants, discovery, routing, runs"] --> db
    db[("Database layer: SQLite local / PostgreSQL cluster")]
    connector["Neb: connector identity and local execution policy"] -->|"Outbound authenticated channel"| edge
    connector --> workers["Workers in authorized OS sessions"]
    workers --> desktop["Desktop backend: X11, Cua or open-computer-use"]
    workers --> adapters["Application and equipment adapters"]
    desktop --> resources["Local applications and shared resources"]
    adapters --> resources
```

The channel carries requests, results and events in both directions. Remote
channels use TLS; local-only traffic uses authenticated IPC/loopback. Devices need
no public inbound control port. A connector authenticates its installation as well
as proving its own identity. It supervises session workers and enforces grants
and leases immediately before execution.

The orchestrator optionally manages provisioned Linux computers through the
Docker and opensource-server providers. Registered physical devices and managed
computers have separate lifecycles: disconnecting a device does not delete it,
and registering a microscope PC does not make it eligible for container teardown.

## Optional computer provisioning

Identity, database storage and computer provisioning are independent settings.
With provisioning disabled, the orchestrator manages enrolled devices and exposes
their permitted tools. Enabling Docker or opensource-server adds computer
creation and lifecycle tools. Startup does not require `PROVIDER_URI` unless a
provisioning provider is enabled.

The opensource-server integration uses its manager API for allocation and
provisioning. That manager's database remains authoritative for container owners,
site/node placement and provisioning jobs. The orchestrator's own SQLite or
PostgreSQL database stores enrolled devices, grants, approvals, runs and provider
references. It does not query the manager's SQL tables or maintain a competing
allocation registry. The two applications can use one PostgreSQL service with
separate databases and credentials; no shared schema is required.

Setup connects to a manager, discovers accessible sites/domains and existing
configuration, validates effective account permissions, previews required changes
and applies only approved integration-owned resources. Repeating setup is
idempotent. Built-in diagnostics check identity claims, machine routes, streaming,
storage and provider connectivity before reporting the integration ready.

The default integration uses `owner=tag`: a dedicated integration account owns
the infrastructure containers while Ozwell user IDs control orchestrator access.
Individual users need no manager account. Optional `owner=email` attributes
containers to existing matching accounts and requires the manager's applicable
administrative permission; an explicit fallback can handle unmatched users.
Setup never silently provisions users or changes global identity/proxy policy.

## Identity integration

The orchestrator supports built-in local passkey identities, generic OIDC and
trusted-proxy identity. Each mode establishes a verified subject and issuer, with
explicit group mapping and route policy where applicable. Built-in passkey mode
ignores forwarded identity headers. Selecting an allocation provider does not select an
identity provider or grant its users access automatically.

### Reference integration: opensource-server and nginx

The opensource-server integration authenticates protected HTTP services with nginx
`auth_request` and oauth2-proxy. The service's **Require auth** setting and the
external domain's oauth2-proxy URL establish the browser sign-in boundary. In this
integration, the orchestrator consumes the documented backend headers:

| Header | Orchestrator use |
|---|---|
| `X-User` | Opaque subject, namespaced by the configured identity issuer |
| `X-Preferred-Username` | Display name |
| `X-Email` | Display/contact metadata |
| `X-Groups` | Group membership mapped through explicit installation policies |
| `X-Access-Token` | Optional upstream credential; unnecessary for basic identity |

The proxy overwrites identity headers after successful authentication. Its
upstream connection is private and restricted to the trusted proxy; clients
cannot reach the application port directly. The orchestrator ignores
client-supplied `X-Ozwell-User-*` headers in this mode. Identity is keyed by
configured issuer plus subject, never by email or a display name. The deployed
oauth2-proxy user-claim configuration must supply the documented stable subject.

The browser obtains display information through the console API. Browser-provided
userinfo is not an authorization assertion. Upstream access tokens are neither
logged nor forwarded to device connectors.

### Browser, agent and device routes

This table specifies authentication on the **orchestrator’s** ingress. It does
not describe Neb’s local listener (standalone default 2069) or move local
execution routes into nginx.

| Route | Authentication |
|---|---|
| Console, `/api/v1/console/*`, `/api/v1/webauthn/*`, `/api/v1/approvals/*`, `/oauth/authorize` | Configured local/OIDC/proxy login; browser mutations also require CSRF protection |
| `/mcp` | Installation-issued, audience-checked agent credential plus applicable device grant |
| `/oauth/token`, `/oauth/revoke` | OAuth protocol credentials and validation; no browser-login redirect |
| `/device/v1/enroll` | Single-use enrollment credential and connector key proof |
| `/device/v1/connect` | Enrolled connector key proof and current registration status |
| `/.well-known/*`, `/health` | Public protocol metadata or minimal health only |
| Internal metrics, administration and replica routing | Private authenticated service access |

Machine routes have their own authentication at the orchestrator and return
protocol errors instead of HTML sign-in redirects. Exempting them from browser
login does not make them anonymous. They do not accept forged proxy identity
headers or a manager API key as an implicit device grant.

**Upstream integration boundary:** the current opensource-server template applies
authentication service-wide and redirects unauthenticated requests to sign-in.
Its existing Require-auth checkbox alone cannot implement the route table above.
Path-specific nginx rules or a separately authenticated machine-channel hostname
are part of the deployment work in [plan.md](plan.md).
These ingress changes apply when hosting through that generated proxy; using the
manager's allocation API alone does not require them.

The existing proxy supports WebSocket upgrades and unbuffered streaming, with a
60-second idle timeout. Connectors send heartbeats below that timeout or use an
explicit timeout override. Proxy authentication caching and an authenticated
WebSocket handshake do not establish continuing grant validity: the application
checks revocation and authorization throughout the channel's lifetime.

## WebAuthn approval for individual devices

The configured login mode establishes the person. A fresh WebAuthn ceremony approves
enrollment or a specific device-access grant. This step-up remains required even
when the identity provider already performs MFA. Its relationship to an
independent first factor is an installation policy; the WebAuthn user-verification
flag alone does not describe the login's authentication factors. Local passkey
login followed by fresh passkey approval is not presented as two independent
authentication factors.

Three credentials have separate jobs:

- The person's WebAuthn credential approves access.
- The connector's machine key identifies the controlled device.
- The agent's credential identifies the caller and carries delegated authority.

A synced passkey can be used from another authenticator. It does not establish
that the authenticator is the computer being controlled. Device names, IP
addresses and hostnames are also insufficient substitutes for machine identity.

The approval page displays the target, key fingerprint, session, agent, operations
and duration. Before creating a challenge and again before issuing authority,
the server checks the approver's existing enrollment or target/session/resource
permissions and any parent grant. WebAuthn cannot authorize access beyond those
permissions. A fresh random challenge is bound server-side to an immutable
approval record containing:

- Installation and approving principal.
- Device ID and enrolled machine-key fingerprint.
- Target OS session and session generation, or an explicit permitted session set.
- Requesting client/agent identity and its key binding where supported.
- Allowed capabilities, application/resource restrictions and expiration.
- Approval purpose and a single-use nonce.

Verification checks credential ownership, signature, expected challenge, exact
configured origin, relying-party ID, user presence and required user verification.
Challenge consumption and grant creation are atomic. Changing any approved field
requires a new approval. The authenticator's standard prompt is not treated as a
trusted display of the application-specific request details.

Relying-party IDs use each installation's exact hostname. Independent
installations maintain separate registrations and reject each other's assertions.
Adding a credential, replacing a device key and recovery are explicit audited
procedures. Recovery does not silently remove step-up or expand access.

## Grants and agent access

Remote MCP clients use the MCP HTTP OAuth flow, with resource discovery and PKCE
for applicable clients. Browser authorization passes through configured sign-in and
WebAuthn approval. The agent receives a scoped credential, never the person's
passkey or the connector's machine key. Device authorization flow is optional for
clients that support it; it is not assumed for all MCP clients.

Permissions distinguish inventory, verified side-effect-free observation,
application control, desktop input, file transfer, execution and adapter-specific
operations. Tool manifests declare permission and resource requirements.
Undeclared operations are denied. Execution and general filesystem access require
explicit grants; a shell can otherwise bypass application-level restrictions.

Grants are limited by installation, principal, client, target/session, capability,
resources and time. Delegation can only narrow them. Every call is checked even
when its tool was previously discoverable. Device or credential revocation blocks
new work, invalidates dependent grants and closes affected channels. In-flight
operations are cancelled where possible and otherwise remain tracked until their
actual state is established. Revocation does not claim to undo completed actions.

## Sessions and resource coordination

A device contains zero or more authorized OS sessions. An OS login session, an MCP
transport session and an agent run have distinct identities. On Windows, workers
run inside the appropriate interactive session; a service handles transport and
supervision. Session generations prevent reuse of an old session identifier after
logoff, reboot or another user signing in.

| Resource | Exclusive claim covers |
|---|---|
| `desktop:<device>:<session>` | Global input, focus and clipboard operations |
| `app:<device>:<session>:<app>` | Mutations of that application's state |
| `instrument:<id>` or another named resource | Physical equipment shared across sessions and adapters |

Adapters declare conflicts: an application action that uses global input also
claims the desktop; an application controlling an instrument also claims that
instrument. A desktop claim conflicts with application actions whose isolation
cannot be established. Multiple required claims are acquired together or in a
fixed order. Independent verified background operations can proceed concurrently.

The device broker intersects remote grants with the owner's locally enabled
assets before execution. Local sharing configuration is never a remote grant,
and the remote control API exposes no sharing-configuration operation. Calls to
unshared asset APIs are refused; a granted shell retains the separate OS-account
authority described above. The broker is the
final local lease authority. Leases identify the owner
and run, have bounded renewal, and carry a monotonically advancing fencing
generation. Execution rejects stale generations. All enabled MCP, HTTP, viewer,
accessibility, execution and adapter entry points pass through the same policy.
A device enrolled with more than one installation still uses one local arbiter.

Lease expiry stops new commands from the former holder. An acquisition, file
write or other operation already in progress retains its own state. A disconnect
or timeout can produce `completion_unknown`; the system reconciles receipts and
actual state before handing over conflicting resources. It never automatically
replays a mutation whose completion is uncertain.

Local operator takeover pauses agent control, revokes affected claims and releases
held input where possible. A software lease coordinates participating controllers;
hardware interlocks and physical-user activity require their own integration.

## Runs, discovery and model coordination

An agent sees permission-filtered inventory and fetches a selected target's
capability manifest. Tools are reusable across targets rather than duplicated for
every machine. Targets report platform limits explicitly; unsupported operations
do not silently fall back to broader foreground or execution access.

Runs record a plan, agent identities, delegated grants, jobs, dependencies,
artifacts, budgets, cancellation and results. A coordinating agent assigns work;
local agents perform application interactions. Deterministic code enforces
permissions, resource ownership and execution receipts. Models cannot approve
their own grants or enlarge them through tool arguments.

Images and large files travel through authorized streams or short-lived artifact
references. The coordinator consumes bounded summaries and retrieves detailed
state when needed. Transfer between devices is an explicit permission-checked
operation. Screen content and tool output remain untrusted input to the model.

## Platforms and backends

Linux/X11 computers retain the existing HTTP/MCP backend. macOS and Windows use
native session workers, with Cua and open-computer-use evaluated behind a backend
interface. Application APIs and scripting adapters expose structured operations
where available; GUI control remains available within each backend's limits.

iPhone and iPad can act as console, viewing and approval clients. Controlled
capabilities depend on supported app integrations and platform restrictions.
Registration does not imply unrestricted background control of other iOS apps.

## Database storage

The orchestrator uses a generic database layer. Local testing defaults to SQLite
and requires no separate database service. Cluster mode requires an explicitly
configured PostgreSQL connection. Administrators choose the storage location
through `DATABASE_URL`; additional engines require a supported adapter.

| Configuration | Database location |
|---|---|
| Native local testing default | `orchestrator.sqlite` in the platform's user-data directory |
| Container local testing default | `sqlite:///var/lib/ozwell-orchestrator/orchestrator.sqlite` |
| Custom SQLite directory | `sqlite:///data/ozwell/orchestrator.sqlite` |
| Cluster PostgreSQL | `postgresql://<user>:<password>@<host>:5432/<database>` |

When `DATABASE_URL` is unset in local testing mode, SQLite uses
`<ORCHESTRATOR_DATA_DIR>/orchestrator.sqlite`. The container sets that directory to
`/var/lib/ozwell-orchestrator`; a native process defaults to its user's application
data directory: `~/Library/Application Support/ozwell-orchestrator` on macOS,
`$XDG_DATA_HOME/ozwell-orchestrator` (or `~/.local/share/ozwell-orchestrator`) on
Linux, and `%LOCALAPPDATA%\ozwell-orchestrator` on Windows. Administrators can
override the directory or supply a database URL. Native local testing requires no
root-owned system directory.

Cluster startup rejects SQLite or a missing PostgreSQL configuration. Storage
never changes automatically when the service moves to another machine. Moving a
local testing installation to a cluster requires explicit data migration and
connection configuration; it does not silently create a fresh database or move
credentials.
Changing the origin or identity issuer also requires explicit identity mapping,
passkey registration and renewed grants where the old bindings are incompatible.

For SQLite, mount the database's parent directory as a persistent volume or bind
mount writable by the service account. This keeps the database and its journal/WAL
files together across container replacement. The same configuration accepts an
administrator-selected absolute path for a non-container installation. An
unwritable or unavailable location fails startup rather than falling back to
ephemeral storage.

Repositories, transactions and migrations sit behind the database interface.
Authentication, grants, coordination and run tracking use that interface rather
than database-specific queries. Additional engines require a supported adapter
and the same transaction/concurrency contract tests; a different URL alone does
not make an arbitrary database compatible. Changing backends uses an explicit
data migration, preserving identities, revocations and operation history.

SQLite mode supports one orchestrator replica serving multiple users, agents and
devices. Cluster replicas share PostgreSQL authority and connection routing.
Independent SQLite files and a network-mounted SQLite/WAL file are not a
replication strategy.
Backups use an adapter-supported consistent snapshot; copying only a live SQLite
database file can omit journaled state. See [SQLite's deployment guidance](https://www.sqlite.org/whentouse.html),
[WAL constraints](https://www.sqlite.org/wal.html) and [backup support](https://www.sqlite.org/backup.html).

## Deployment and operations

Each installation configures its local testing or cluster profile, fixed origin,
identity issuer, exact WebAuthn RP ID/origins, persistent database, signing keys and
connector trust policy. Proxy integrations also configure the trusted proxy
boundary. Origin and RP settings are not inferred from untrusted Host or
forwarded headers. Nonbrowser routes have no reusable secrets
in URLs. Internal listeners are inaccessible from the public internet.

Durable state includes enrollment and key history, WebAuthn public credentials,
approval challenges, grants/revocations, runs, operations and audit events. Device
private keys remain local. Short-lived channel presence and routing identify the
process holding each connection. In supported multi-replica deployments, replicas
share durable authority and route work to that process. A reconnect advances the
connection generation and drains or reconciles outstanding work.

Channels use bounded queues, backpressure, request IDs, deadlines, cancellation,
heartbeats and explicit execution receipts. Authorization is rechecked before
queued work starts. Revocation reaches connected brokers; a broker that cannot
establish fresh authority fails closed for new controlled work. Restart recovery
does not reset fencing or declare uncertain resources idle.

The audit records who requested and approved access, which device/session/key was
used, the grant and lease generations, and each operation's outcome. Secrets,
tokens and credential assertions are excluded; screenshots, files and arbitrary
tool arguments have separate access and retention controls. Backup and restore
preserve revocations and monotonic authority, with recovery drills before service.

Existing provider deployment, Compose, admin CLI, alerts and Grafana instructions
remain in [OPERATIONS.md](OPERATIONS.md). Legacy shared-secret clients and
tokenized computer viewers remain an explicitly configured managed-computer mode;
they do not bypass WebAuthn grants for registered devices. Device viewers use the
authenticated gateway without distributing a device-wide control secret.

## References

- [opensource-server: consuming nginx authentication](https://github.com/mieweb/opensource-server/blob/9356491825733fe118c67e0294b78eb289c44f53/mie-opensource-landing/docs/users/consuming-auth.md).
- [opensource-server: generated nginx auth, headers and streaming](https://github.com/mieweb/opensource-server/blob/9356491825733fe118c67e0294b78eb289c44f53/agent/templates/nginx.conf.ejs#L275).
- [opensource-server: manager allocation and storage](https://github.com/mieweb/opensource-server/blob/9356491825733fe118c67e0294b78eb289c44f53/create-a-container/README.md).
- [WebAuthn: assertion verification](https://www.w3.org/TR/webauthn-3/#sctn-verifying-assertion).
- [Secure contexts and localhost](https://www.w3.org/TR/secure-contexts/#is-origin-trustworthy).
- [MCP HTTP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization).
- [Cua: Windows session proxying](https://cua.ai/docs/cua-driver/guides/vms-and-remote).
- [open-computer-use: Windows architecture](https://github.com/iFurySt/open-computer-use/blob/0da1c69712a64048136419c51aa80b0f68c59104/docs/ARCHITECTURE.md#L130-L147).
- [Apple: app actions through App Intents](https://developer.apple.com/documentation/appintents), [iOS/iPadOS sandboxing](https://support.apple.com/en-ie/guide/security-pdf/sec15bfe098e/1/web/1).
