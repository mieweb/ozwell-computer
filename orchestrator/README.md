# Ozwell Orchestrator

Ozwell Orchestrator connects people and agents to their computers, applications
and shared equipment through one authenticated endpoint. Devices connect outward
to a self-hosted server; authorized clients discover their capabilities and run
work through that connection. Resource leases coordinate agents and local users.

> This README is the target product contract, written as if the system exists.
> [plan.md](plan.md) identifies the implementation work. For the currently runnable
> container orchestrator, use [OPERATIONS.md](OPERATIONS.md).

## Self-hosted installations

An installation runs behind an authenticating reverse proxy on a server with a
public HTTPS address. It uses the operator's existing identity management for
sign-in and adds device enrollment, WebAuthn approval, delegated permissions and
coordination. The public origin and identity integration are deployment settings.
For example, `https://ozwell.example.org` uses the WebAuthn relying-party ID
`ozwell.example.org`.

Each installation has its own issuer, database, signing keys, enrolled devices,
WebAuthn credentials and grants. DNS names are normalized to lowercase. Matching
email addresses do not merge accounts or confer access across installations.
Federation and cross-origin passkey sharing are off by default.

## Connect and work

1. Open the installation's console and sign in through its existing identity
   provider. Register a passkey or security key for device-access approval.
2. Choose **Add device**. A local connector creates its machine key, then presents
   a short-lived pairing request. Confirm the device and key fingerprint in the
   console and approve enrollment with WebAuthn. The connector proves possession
   of that key before registration completes.
3. The connector maintains an outbound encrypted connection. Its inventory lists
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
    edge["Reverse proxy: TLS and route-specific authentication"] --> orch
    orch["Orchestrator: identity, grants, discovery, routing, runs"] --> db
    db[("Database layer: SQLite by default; optional backend adapters")]
    connector["Device connector: machine identity and local policy"] -->|"Outbound authenticated channel"| edge
    connector --> workers["Workers in authorized OS sessions"]
    workers --> desktop["Desktop backend: X11, Cua or open-computer-use"]
    workers --> adapters["Application and equipment adapters"]
    desktop --> resources["Local applications and shared resources"]
    adapters --> resources
```

The channel carries requests, results and events in both directions. Devices need
no public inbound control port. A connector authenticates its installation as well
as proving its own identity. It supervises session workers and enforces grants
and leases immediately before execution.

The orchestrator also manages provisioned Linux computers through the existing
Docker and opensource-server providers. Registered physical devices and managed
computers have separate lifecycles: disconnecting a laptop does not delete it,
and registering a microscope PC does not make it eligible for container teardown.

## Identity integration

The orchestrator accepts identity from a configured trusted proxy. Each
integration defines its verified subject, issuer, group mapping and route policy.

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

| Route | Authentication |
|---|---|
| Console, `/api/v1/console/*`, `/api/v1/webauthn/*`, `/api/v1/approvals/*`, `/oauth/authorize` | Configured proxy login; browser mutations also require CSRF protection |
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

The existing proxy supports WebSocket upgrades and unbuffered streaming, with a
60-second idle timeout. Connectors send heartbeats below that timeout or use an
explicit timeout override. Proxy authentication caching and an authenticated
WebSocket handshake do not establish continuing grant validity: the application
checks revocation and authorization throughout the channel's lifetime.

## WebAuthn approval for individual devices

Existing server login establishes the person. A fresh WebAuthn ceremony approves
enrollment or a specific device-access grant. This step-up remains required even
when the identity provider already performs MFA. Its relationship to an
independent first factor is an installation policy; the WebAuthn user-verification
flag alone does not describe the upstream login's authentication factors.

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
HTTPS origin, relying-party ID, user presence and required user verification.
Challenge consumption and grant creation are atomic. Changing any approved field
requires a new approval. The authenticator's standard prompt is not treated as a
trusted display of the application-specific request details.

Relying-party IDs use each installation's exact hostname. Independent
installations maintain separate registrations and reject each other's assertions.
Adding a credential, replacing a device key and recovery are explicit audited
procedures. Recovery does not silently remove step-up or expand access.

## Grants and agent access

Remote MCP clients use the MCP HTTP OAuth flow, with resource discovery and PKCE
for applicable clients. Browser authorization passes through proxy sign-in and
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

The device broker is the final local lease authority. Leases identify the owner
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

The orchestrator uses a database layer with SQLite as the default backend. A local
installation runs in one application container with a persistent data directory;
it requires no separate database service. Administrators choose the database
location or a supported alternative backend through `DATABASE_URL`.

| Configuration | Database location |
|---|---|
| Default | `sqlite:///var/lib/ozwell-orchestrator/orchestrator.sqlite` |
| Custom SQLite directory | `sqlite:///data/ozwell/orchestrator.sqlite` |
| Optional PostgreSQL adapter | `postgresql://<user>:<password>@<host>:5432/<database>` |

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
devices. Multi-replica deployments use a supported shared backend, such as the
PostgreSQL adapter, together with shared connection routing. Independent SQLite
files and a network-mounted SQLite/WAL file are not a replication strategy.
Backups use an adapter-supported consistent snapshot; copying only a live SQLite
database file can omit journaled state. See [SQLite's deployment guidance](https://www.sqlite.org/whentouse.html),
[WAL constraints](https://www.sqlite.org/wal.html) and [backup support](https://www.sqlite.org/backup.html).

## Deployment and operations

Each installation configures a fixed public origin, identity issuer, trusted
proxy boundary, exact WebAuthn RP ID/origins, persistent database, signing keys
and connector trust policy. Public origin and RP settings are not inferred from
untrusted Host or forwarded headers. Nonbrowser routes have no reusable secrets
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
- [WebAuthn: assertion verification](https://www.w3.org/TR/webauthn-3/#sctn-verifying-assertion).
- [MCP HTTP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization).
- [Cua: Windows session proxying](https://cua.ai/docs/cua-driver/guides/vms-and-remote).
- [open-computer-use: Windows architecture](https://github.com/iFurySt/open-computer-use/blob/0da1c69712a64048136419c51aa80b0f68c59104/docs/ARCHITECTURE.md#L130-L147).
- [Apple: app actions through App Intents](https://developer.apple.com/documentation/appintents), [iOS/iPadOS sandboxing](https://support.apple.com/en-ie/guide/security-pdf/sec15bfe098e/1/web/1).
