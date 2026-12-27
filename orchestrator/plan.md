# Device orchestrator implementation plan

## Outcome and status

Implement the product contract and delivery phases below: a self-hosted control
plane for authenticated people and agents, outbound device connections, WebAuthn
approval for individual devices and enforced resource coordination.
The [Orchestrator guide](../docs/orchestrator.md) documents the runnable system;
the [Neb guide](../docs/neb.md) documents actual-device installation and sharing.

Support local testing with SQLite and no external services, and a cluster
installation with PostgreSQL. Both run with or without opensource-server. Preserve
the current managed Linux-computer service throughout the transition. The first
delivery wave is implemented for local testing; the longer-term checklist below remains
the product roadmap rather than a claim that every phase is complete.

## Active delivery waves and independent workstreams

Wave one delivers a testable path from one orchestrator to Linux, macOS and
Windows computer daemons. Wave two adds OIDC-backed MCP authorization for general
harnesses, with compatibility testing for VS Code, Codex and Claude Cowork.
The device-mode browser dashboard already supports sign-in through an OIDC
provider. It uses a local session for the dashboard and the bundled Neb
download. **Add device** offers a Windows `.cmd`, macOS `.dmg`, Linux `.sh`, and curl or npx commands
using a three-minute owner-scoped link. The device shows online after it
registers and connects. MCP and management routes still use the operator credential.

The runtimes are separate products in the same npm package. **ozwell-computer**
is the virtual Linux/X11 desktop service: `ozwell-computer`, `dist/cli.js`,
`ozwell-computer.service`, the existing container/Compose identity and port 8080.
**Nebuchadnezzar** (`neb` / `nebuchadnezzar`, `dist/neb/cli.js`) is the actual-device
agent on port 2069. It uses `NEB_*` configuration and locally persisted owner
choices for desktop, shell and file APIs. Fresh defaults enable all three; the
local setup checklist lets the owner uncheck and persist a subset or none.
The runtimes reuse implementation and protocols; the computer command is not a
Neb alias. Ozwell Orchestrator remains the enrollment/discovery/routing/control
plane for both target types.

| Workstream | Owned implementation | Shared integration contract | Validation gate |
|---|---|---|---|
| Orchestrator agent | `orchestrator/src/`, registry, reverse-channel hub, device MCP/API, orchestrator tests and pilot instructions | `../src/device/protocol.ts` | Authenticated enrollment, key challenge, persistence, two callers contending for a desktop and revocation |
| Windows agent | `../src/windows/`, Windows unit tests and native setup guide | `DesktopBackend`, `DesktopSessionStatus`, existing computer HTTP/MCP | Native build, UIA/input/capture adapters, session lock detection, per-user login startup |
| macOS agent | `../src/macos/`, Mac/Cua unit tests and native smoke guide | Same backend/session interfaces | Active/locked/inactive detection, no cross-user desktop control, verified locked-session refusal |
| Integration owner | Shared protocol, connector, core routes/config/CLI, plan and end-to-end tests | Wire version and existing computer tool catalog | One command path across backends, shell while locked, Linux regression and runnable test handoff |

The shared wire types live in `../src/device/protocol.ts`; session state lives in
`../src/session.ts`. Changes to those contracts are coordinated before changing
either end. Agents work on disjoint files, report test evidence, and leave commits
to the integration owner so this request produces one reviewable commit.

### Wave one: per-user daemons and device transport

- [x] Run the device orchestrator without a provisioning provider, with durable
  SQLite registry state, explicit pilot management credentials and optional
  existing managed-computer mode.
- [x] Enroll outbound connectors with a short-lived, owner-bound single-use token
  and authenticate subsequent connections using an enrolled Ed25519 machine key.
- [x] Reuse the computer daemon's MCP implementations across the reverse channel;
  keep device identity and the local computer API token separate.
- [x] Report each daemon's OS account, session/generation, desktop state
  (`available`, `locked`, `inactive`, `unavailable`, `unknown`) and independent
  shell availability. An OS lock is distinct from an agent's desktop reservation.
- [x] Run each device agent as the OS user who provisions it. Shared shell access uses that
  account without automatic elevation or impersonation of the remote requester.
  Multiple logged-in users run separate daemons, keys, state paths and ports.
- [x] Refuse desktop work for locked/inactive/unknown sessions while allowing
  explicitly enabled shell/files under that daemon's account. A background login
  is not advertised as an independently usable interactive desktop.
- [x] Enforce local desktop leases and fencing, preserve uncertain execution
  through disconnect/restart, and never replay an uncertain mutation automatically.
- [x] Supply Windows/macOS startup and smoke instructions, plus a Linux desktop
  and reverse-channel integration test. Record actual platform evidence separately
  from fake-driver tests and compile checks.

The initial pilot uses explicit trusted management credentials. Browser WebAuthn
approval remains a release gate before the public/shared device-access contract
is enabled. The pilot must not advertise passkey approval or general MCP OAuth
until those flows are implemented and verified.

Wave-one leases coordinate reverse-channel work for one daemon. They do not yet
arbitrate independent daemon identities, direct local API/VNC access, physical
input or shared instruments across OS users. Run one daemon per interactive
session for the pilot. An admitted mutation error conservatively blocks further
desktop work until explicit local reconciliation; shell access remains separate.

### Neb owner sharing, product boundaries and local EMP

| Runtime | Entry | Default listener | Configuration |
|---|---|---|---|
| Virtual computer | `ozwell-computer` / `dist/cli.js` | 8080 | Existing `OZWELL_COMPUTER_*`, service and container identity |
| Actual-device agent | `neb`, `nebuchadnezzar` / `dist/neb/cli.js` | 2069 | `NEB_*`, owner sharing policy and separate state |

The computer's Compose project/service remain `ozwell-computer`; its VM desktop
and lifecycle are not renamed. Neb attaches to actual Mac/Windows/Linux sessions.
Linux Neb targets an existing `$DISPLAY` and cannot spawn Xvfb. Orchestrator
listens on port 8080 on its own server. Every Neb must be able to reach the HTTPS
origin advertised by `ORCHESTRATOR_PUBLIC_URL` for enrollment and its outbound
WebSocket connection. A same-host debug setup can override Orchestrator's port.
Enrollment, inventory, remote grants and routing belong to the orchestrator;
the chosen runtime performs permitted local operations.

The owner runs local `neb configure` to open an interactive desktop/shell/files
checklist. First setup starts with all boxes checked; Up/Down moves, Space
toggles and Enter saves. Esc/Ctrl+C cancels without writing. Reopening setup loads
the saved selection exactly. Noninteractive provisioning requires `--share desktop,shell,files`, a
subset or `--share none` for diagnostics only. Without a saved policy all three
assets are ON; a saved subset or none is never expanded by these defaults. The default policy is
`~/.config/nebuchadnezzar/sharing.json`, token is `~/.config/nebuchadnezzar/token`,
and `--sharing-file` / `--token-file` select per-agent files. A selected file API
root defaults to the owner's home and can be set using configure's `--fs-root`.
`--share` is not a startup override and `--exec`/`--no-exec` are rejected in Neb.
The daemon reads a policy snapshot at startup: stop, configure and restart to
change it. Configuration cannot issue a remote grant or bypass orchestrator auth.

Desktop, shell and files are independent tool categories. Omitting desktop must
skip native SDK import/start, graphical-session probing and capture. Desktop
sharing additionally requires OS consent and an available user session; an OS
lock can disable desktop while shared shell/files remain available. An unrestricted
shell retains the OS account's file/application authority, so categories and the
file API root are not filesystem or desktop isolation.

EMP applies to Neb only. `neb --emp` creates a persistent latch; its default is
`neb.emp` beside the Neb token, overridable by `--emp-file` / `NEB_EMP_FILE`.
Neb checks request admission and schedules a monitor every 100 ms, severs reverse
and HTTP/MCP/WebSocket access, and exits 70. Startup against the latch exits 78.
The interval is not a deadline when the event loop is blocked. Local `neb --rearm`
requires the owning Neb to be stopped, followed by restart. Independent agents
need separate token directories or explicit EMP paths; different token filenames
within one directory otherwise share the default latch and owner marker.

EMP does not stop the computer VM service, undo actions, establish an acquisition
is idle, clear coordination receipts or guarantee detached jobs have terminated.
It is not a boundary against shell code already running as the same OS account.
Inspect actual state and reconcile uncertain work separately before reopening
Neb access. Host-wide multi-user/instrument arbitration remains in phase 5.

The Neb startup plaque is
`Mark III No. 11 — Nebuchadnezzar — remote access daemon.` Structured log fields
remain available; channel/loss/EMP phrases do not change the computer wire protocol.

Verification required for the distinct-entry/sharing increment:

- [x] Verify separate computer/Neb entries, 8080/2069 defaults, `OZWELL_COMPUTER_*`
  versus `NEB_*`, and unchanged VM service/container/Compose behavior.
- [x] Verify the actual local checklist starts with all three assets checked on
  first setup, supports unchecking/saving, and requires explicit `--share` without
  a TTY. Fresh runtime defaults are all ON; saved none/subsets never gain assets.
- [x] Verify shell-only, files-only and none modes never initialize a desktop SDK
  or graphical-session probe.
- [x] Verify independent asset admission across HTTP/MCP/reverse paths, default
  home file root, explicit root, persisted replacement and restart-only policy changes.
- [ ] Verify desktop owner choice plus OS consent/session checks, and explicitly
  demonstrate that a shared unrestricted shell is not confined by the file root.
- [x] Verify EMP closes Neb's connections and blocks restart until local rearm,
  refuses live rearm, and leaves a separately running computer VM service available.
- [x] Verify local configuration does not issue orchestrator grants, no dedicated
  remote API edits the owner policy, and unshared asset API calls are refused.

Earlier shared-entry prototype validation passed root typecheck and 379 Linux
unit tests across 30 files, orchestrator typecheck and 156 tests across 16 files,
and 34 API/MCP integration tests. Its live EMP exercise closed a VNC socket,
made registry status offline, exited 70, blocked restart with 78 and reconnected
the same enrolled key after local rearm. Those results establish reusable
components, not verification of the new distinct entry and sharing defaults;
the checks above must run against the new product split.

The product-split increment passed root typecheck/build/catalog generation, all
385 Linux unit tests in 31 files, orchestrator typecheck and all 159 tests in 16
files, and 34 live virtual-computer API/MCP integration tests. A real terminal
checklist showed three checked assets and saved a shell-only selection with mode
0600. A real Mac Neb shell-only process served commands while refusing desktop
and file APIs without starting a desktop helper. A saved opt-out applied only
after restart. Its EMP exited 70, refused a latched restart with 78, and rearmed
locally while the separately running Linux computer stayed healthy. Final image
build and installed binary/service/port checks passed. Standard systemd desktop
startup remains blocked by this OrbStack host; native Windows and unlocked-Mac
GUI validation remain separate gates.

**Open PR review findings remain unimplemented:**

- [ ] Bind screenshot references to native window identity/generation and reject
  replacement windows on Mac and Windows; preserve the public Windows HWND in
  screenshot metadata rather than returning an internal surrogate.
- [ ] Preserve fractional native coordinates in HTTP schemas and keep HTTP/MCP
  geometry consistent.
- [ ] Add bounded/coalesced native readiness refresh and coherent capability
  responses after helper, permission or session changes.
- [ ] Make native asset unit tests independent of a prior viewer build. CI now
  builds first, but a clean standalone unit run still depends on generated assets.

- [ ] Consume Mac AX snapshot authority before action dispatch, including SDK
  cache entries, so an uncertain completion cannot be retried with the same handle.
- [ ] Propagate native transport/session failures immediately from whole-desktop
  AX/UIA traversal instead of treating them as a vanished window. Mac currently
  returns truncated success; Windows reconnects then masks the error with a late
  stale-session refusal.

### Wave two: OIDC and MCP harness interoperability

- [x] Implement OIDC authorization code login with PKCE for the browser dashboard
  and private Neb download. Bind the verified issuer and subject to a persistent
  owner ID, with an explicit local operator command to link existing owners.
- [ ] Test a real provider login from the public ingress. Confirm the returning
  user sees their existing devices after the owner link and that a second
  account sees only its own inventory. Complete the deployment checks below.
- [ ] Integrate local/passkey, OIDC and trusted-proxy principal resolution with
  the device-specific WebAuthn approval and grant model below.
- [ ] Implement standard MCP resource/authorization discovery, OAuth flows with
  applicable PKCE, audience checks, revocation and bounded delegated grants.
- [ ] Test an actual client matrix (VS Code, Codex, Claude Cowork and another
  standard MCP client); document client-specific feature limits rather than
  relying on a workspace shared secret or custom identity headers.
- [ ] Verify sign-in, fresh device approval, concurrent agents, grant expiry,
  revocation and reconnect across independent installations.

## Wave-one verification and remaining test gates

| Area | Evidence |
|---|---|
| Linux | All 378 unit tests across 30 files and typecheck passed on ARM64 Linux. All 34 API/MCP integration tests passed against an owned XFCE/X11 desktop. A real reverse-channel lease, screenshot, typed dialog and saved result were verified through the orchestrator. |
| macOS | A real locked session appeared in orchestrator inventory, refused desktop reservation/capture, and ran shell commands as the daemon user. Native active-session input is covered by fake-driver tests; live unlocked desktop interaction remains a tester gate. |
| Windows | Native adapter, Win32 session probe, per-user startup/task scripts and archive recipe are implemented. 22 targeted fake-driver/session tests pass; no Windows machine was available for native execution or PowerShell-script validation. |
| Orchestrator | Typecheck and 156 tests across 16 files pass, including real connector-to-computer MCP tests, ownership, contention and revocation. Image build, standalone startup/enrollment and SQLite persistence across container restart passed. |
| Packaging | Root typecheck/build and MCP catalog generation pass. Standard amd64/systemd desktop startup on this OrbStack host still fails in journald/logind, so the full release integration environment remains unverified; the live desktop checks used an owned ARM64 Supervisor image. |

- [ ] Validate the Windows archive on an actual Windows login, including lock,
  unlock, disconnect, user switch, shell and logon-task restart.
- [ ] Validate live unlocked Mac input in a disposable test document and a second
  logged-in account, without assuming inactive GUI sessions remain available.
- [ ] Run the full release suite on the standard Linux/systemd environment.
- [ ] Implement host-wide arbitration before treating independent daemons or
  multiple OS users as coordinated controllers of the same physical resource.

## Baseline before wave one

| Area | Previous implementation | Required extension |
|---|---|---|
| Identity | Workspace PSK plus trusted `X-Ozwell-User-*` headers | nginx identity adapter, explicit principals and agent authorization |
| Ownership | Single owner per provisioned computer | Device/session/resource grants and shared access |
| Transport | Direct HTTP to `Computer.internalUrl` | Outbound authenticated reverse channels and replica routing |
| State | Provider metadata plus local caches/MCP sessions | Durable enrollment, WebAuthn, grants, revocation, runs and receipts |
| Lifecycle | Docker/opensource-server create/start/destroy | Separate register/connect/disconnect/revoke device lifecycle |
| Startup | `PROVIDER_URI` is required | Registered-device mode works with provisioning disabled |
| Desktop | Linux/X11 and opt-in macOS pilot | Native Windows worker and capability negotiation |
| Coordination | Individual input-operation queues | Workflow leases, local fencing and operator takeover |

Current code anchors: [`src/server.ts`](src/server.ts),
[`src/mcp.ts`](src/mcp.ts), [`src/instance-client.ts`](src/instance-client.ts),
[`src/providers/types.ts`](src/providers/types.ts),
[`../src/backend.ts`](../src/backend.ts). Runnable deployment instructions are in
[the Orchestrator guide](../docs/orchestrator.md).

## Deployment profiles and integration boundaries

The following tables describe the target profiles. The runnable wave-one pilot
uses SQLite, browser OIDC or the legacy proxy login, and trusted operator
credentials for management and MCP. Local passkey identity and cluster mode
are still roadmap work.

| Setting | Local testing profile | Cluster profile |
|---|---|---|
| `DEPLOYMENT_MODE` | `local` by default | Explicitly `cluster` |
| Control-state database | SQLite at an administrator-selected local path | PostgreSQL through explicit `DATABASE_URL` |
| Identity | Built-in passkey identity and protected first-admin setup | Built-in passkeys or configured OIDC/trusted-proxy identity |
| Listener | Loopback/local IPC by default | HTTPS ingress plus authenticated internal routing |
| Provisioning | Disabled by default; optional Docker/opensource-server | Optional Docker/opensource-server |
| Required external services | None | PostgreSQL and HTTPS ingress; external IdP optional |

Identity, provisioning and storage are independent configuration boundaries.
Choosing opensource-server must not switch database, replace identity or enroll
users implicitly. Cluster mode initially requires the PostgreSQL adapter and
shared connection routing; it never infers configuration or migrates data merely
because multiple processes or an opensource-server installation are detected.

| Authoritative system | Records it owns |
|---|---|
| Orchestrator database | Local users/identity bindings, enrolled devices, WebAuthn credentials, grants/revocations, leases/runs/receipts and provider references |
| Provisioning provider | Container allocations, infrastructure owner, site/node placement and provisioning jobs |
| Device broker | Actual session availability, final local resource fencing and execution state |

Use the opensource-server manager API to create/list/start/destroy computers and
read their allocation state. Its production PostgreSQL allocation database stays
behind that API. The orchestrator must not query manager tables, duplicate its
placement scheduler or treat its own records as authoritative for provider
resources. Sharing a PostgreSQL service is optional and uses separate application
databases and credentials. Cache and reconcile provider references after outages
or out-of-band changes.

## Design decisions

- Provide local passkey identity without an external service or password database.
  Generic OIDC and trusted-proxy integrations can reuse existing identity systems.
  Keep fresh WebAuthn device approval in every mode; local passkey login plus
  another passkey assertion is not automatically two independent factors.
- Identify a person by configured issuer plus stable subject. Emails, labels and
  agent names are metadata. Each installation is a separate trust domain.
- Give connectors their own machine keys. WebAuthn authenticates the approving
  person; it does not prove the identity of the controlled computer.
- Issue bounded grants and use a separate local resource lease. Neither login nor
  a grant automatically owns a desktop or instrument.
- Preserve direct managed-computer transport and lifecycle. Add registered-device
  targets without making physical machines implement destructive provider APIs.
- Make provisioning optional. Default standalone startup requires neither
  `PROVIDER_URI`, opensource-server credentials nor a Docker socket. Expose
  provisioning tools only when their provider is enabled and authorized.
- Put durable security and operation state behind a generic database layer with
  SQLite as the local testing default and PostgreSQL for cluster mode.
  Administrators explicitly select the profile and storage location; no database
  service is required for local testing. Cluster startup rejects missing
  PostgreSQL configuration or a SQLite URL. Moving profiles requires explicit
  data migration, preserving issuer/RP compatibility or renewed approvals where
  those identities change.
- Reuse maintained WebAuthn/OAuth implementations and native desktop drivers.
  Compare Cua with open-computer-use before taking on a long-lived fork.
- Default to separate RP IDs, origin allowlists, enrollments, credentials and
  signing keys per hostname. Federation and Related Origin Requests are out of
  the initial scope.

## Phase 1 — Contracts, storage and trusted identity

- [ ] Define installation, principal, client/agent, device, device-key generation,
  OS session generation, capability, grant, resource, lease, run and operation IDs.
- [ ] Introduce migrations and repositories for devices/keys, WebAuthn credentials,
  approvals, grants/revocations, operations, runs and audit. Specify retention and
  access to sensitive artifacts separately from metadata.
- [ ] Define a backend-neutral repository/transaction interface and select a
  maintained SQL abstraction with SQLite support and an adapter path for other
  engines. Keep dialect-specific queries, errors and migration details inside
  adapters. No ORM or particular database service is a domain-layer dependency.
- [ ] Implement SQLite first. With no `DATABASE_URL`, create `orchestrator.sqlite`
  in `ORCHESTRATOR_DATA_DIR`: the container uses `/var/lib/ozwell-orchestrator`,
  while native macOS/Linux/Windows processes use their platform user-data
  directory. Support an administrator-selected directory or database URL,
  correct creation/ownership and persistent directory volumes. Native local testing
  startup must work without root. Reject inaccessible storage; never silently
  fall back to memory or a temporary database.
- [ ] Define adapter conformance tests for transactions that atomically consume
  approvals and issue grants, uniqueness, revocation, conditional generation updates,
  rollback and bounded write contention. Enable foreign-key enforcement, choose
  durable SQLite transaction settings and document WAL/checkpoint handling.
- [ ] Version migrations and distinguish explicit initialization from opening an
  existing installation. Provide consistent backup/restore and an explicit
  cross-backend data-transfer procedure; changing the connection URL alone must
  not be described as moving existing data.
- [ ] Add explicit `local` (local testing) and `cluster` profiles. Local testing
  starts one process or application container plus its SQLite directory, with no
  external service.
  Cluster mode validates its PostgreSQL URL, public origin, identity and internal
  routing configuration and fails rather than falling back to SQLite.
- [ ] Implement protected first-run local setup with a single-use operator-held
  bootstrap credential, fixed loopback origin, local administrator/passkey
  registration and authenticated browser sessions. Consume bootstrap authority
  once; keep it out of URLs/logs and never expose an open first-user-wins endpoint.
- [ ] Add explicit authentication modes: local passkey identity, generic OIDC,
  legacy workspace PSK, trusted nginx browser identity, verified agent credentials
  and enrolled connector identity.
  Bind each route to its allowed mode; reject ambiguous mixed credentials.
- [ ] Map `X-User`, `X-Preferred-Username`, `X-Email` and `X-Groups` to a configured
  issuer. Require a stable upstream subject and explicit group-to-role policies.
  Do not automatically consume `X-Access-Token` or equate manager API keys with
  device access.
- [ ] Bind the local testing profile to loopback and protect all control routes.
  In proxy mode restrict the backend to the trusted proxy/internal path. Validate
  origin, forwarded-header trust, CSRF and WebSocket origin per mode; ignore proxy identity
  headers in local/OIDC mode and overwrite them at trusted ingress.
- [ ] Make provider dependencies optional in startup, MCP discovery and readiness.
  A missing/disabled provider leaves enrollment, grants, reverse channels and
  registered-device tools available. Preserve legacy provider tool semantics.
- [ ] Define deny-by-default permission/resource manifests and immutable approval
  request schemas. Classify observation by actual side effects, not tool names.
- [ ] Scope current statelessness claims and caches to managed-computer mode;
  do not cache grant or ownership changes without a revocation strategy.

**Acceptance:** spoofed identity and a direct backend bypass cannot authenticate;
the same subject under different issuers remains distinct; user A cannot list or
operate user B's ungranted targets; legacy provider tests continue passing. A
single container starts with SQLite, local identity and provisioning disabled,
without opensource-server, Docker, an IdP or a database service. An administrator's
chosen volume/path retains enrollment and revocation across container replacement;
concurrent challenge redemption creates at most one grant. Unsupported or
inaccessible storage fails explicitly. Every added adapter passes the same
security-state transaction tests.

## Phase 2 — Reference integration: opensource-server and nginx

This is an optional integration workstream. It does not block the standalone
profile or require installation of opensource-server for the core phases.

The manager API can supply optional allocation without hosting orchestrator
ingress. Only deployments serving ingress through opensource-server's generated
nginx need the proxy changes below. Other proxy integrations must satisfy the
same identity and route-authentication contract.
The reference source was inspected at commit
`9356491825733fe118c67e0294b78eb289c44f53`; recheck deployed versions during rollout.

### Allocation API setup

- [ ] Add a setup wizard/CLI accepting manager URL and credentials, then discover
  accessible sites, domains and templates. Validate version/capabilities and
  actual account permissions; do not assume API keys offer granular scopes.
  Keep credentials in the configured secret store and redact diagnostic output.
- [ ] Preview required configuration and apply only approved integration-owned
  resources idempotently. Offer targeted repair steps for missing proxy features
  or permissions; never silently modify global identity policy or unrelated nginx
  routes. Repeated setup must not duplicate services, domains or allocations.
- [ ] Default to a dedicated integration account and `owner=tag`, avoiding per-user
  manager provisioning. Make `owner=email` an explicit optional attribution mode,
  requiring applicable admin permission and existing matching accounts or an
  explicit `default_owner`. Attribution never replaces Ozwell access checks.
- [ ] Keep the manager API authoritative for allocations and provisioning jobs.
  Persist only provider references and orchestrator-specific authority locally.
  Reconcile missing/changed resources and ambiguous create responses without
  blindly allocating another computer or importing unrelated containers.
- [ ] Supply a diagnostics command for storage, provider connectivity, claims,
  permissions, route errors, WebSocket/SSE and enrollment. Report readiness per
  capability, with specific repair instructions. Run disposable create/control/
  cleanup checks only when the operator explicitly selects that diagnostic.

### Hosting through the generated nginx proxy

- [ ] For native browser OIDC, register a dedicated web client and deploy the
  issuer, client settings and exact callback on each server. Verify
  Orchestrator's sign-in routes before removing the ingress login challenge
  for this service. Keep nginx TLS forwarding and WebSocket upgrades in place.
  Installations that retain the legacy oauth2-proxy adapter require a trusted
  proxy path and an independently verified, stable owner mapping.
- [ ] Add supported path-specific auth policies or a separate machine-channel
  service hostname. `/mcp`, OAuth token endpoints, enrollment redemption and
  connector upgrades use their own orchestrator authentication and protocol
  errors. Do not disable authentication for the entire application.
- [ ] Remove browser 302 handling from machine routes; preserve OAuth challenges,
  error status codes and discovery metadata. Test that bearer tokens survive the
  proxy without being mistaken for the proxy's browser identity.
- [ ] Retain TLS, WebSocket upgrades and disabled stream buffering. Set a bounded
  heartbeat below the current 60-second idle timeout or configure route-specific
  timeouts. Validate SSE, cancellation, uploads and reconnect behavior end to end.
- [ ] Account for the current auth cache (success 5 minutes, 401 30 seconds) and
  handshake-only upgrade authentication. Add application-controlled revocation
  and a documented identity-session freshness/disable policy; do not promise
  instantaneous upstream account disablement from cached headers.
- [ ] Verify the auth-unavailable path remains fail-closed and machine routes
  cannot supply browser identities through headers.

**Acceptance:** standalone remains usable with the integration disabled. A fresh
integration discovers settings, previews changes and succeeds on a repeated run
without duplicates. A new Ozwell user can allocate in tag mode without a manager
account. Provider outage does not disable unrelated enrolled devices. Using only
the allocation API succeeds without changing provider-side nginx or identity
settings. When using the generated nginx proxy, a real test deployment redirects
a signed-out visitor to the public page with a login button, returns protocol errors to an unsigned agent/device, accepts valid
credentials on the intended route only, and keeps an active reverse channel
healthy past the proxy's idle interval. Changes to generated nginx configuration
are reproducible and covered by upstream template tests.

## Phase 3 — WebAuthn and device-bound access approval

- [ ] Configure fixed HTTPS origins and exact-host RP IDs for remote installations,
  and a supported localhost origin/RP for the local testing profile. Verify the
  browser's secure-context requirements; loopback exceptions never extend to
  arbitrary LAN HTTP. Changing hostname/RP or identity issuer requires explicit migration and
  re-registration/reapproval where necessary.
  Maintain separate credential stores and opaque user handles; reject a credential
  or assertion from another realm.
- [ ] Implement registration with recent local or upstream reauthentication,
  single-use challenges and required user verification. Support a backup
  authenticator; document registration, deletion and lost-credential recovery. Recovery revokes
  dependent authority and never silently turns off step-up.
- [ ] Implement assertion verification with a maintained library: expected
  challenge, signature, credential ownership, exact origin/RP, user presence and
  UV. Handle signature counters according to credential type; do not assume
  synced passkeys always have a useful monotonic counter.
- [ ] Bind each challenge to an immutable enrollment or access request containing
  installation, principal, device/key fingerprint, OS session generation, client/
  agent, scopes/resources, expiry and purpose. Display those details before the
  ceremony and atomically consume the challenge when issuing authority.
- [ ] Check the approver's existing enrollment policy or target/session/resource
  permissions and parent grant before challenge creation and again at issuance.
  A valid WebAuthn assertion cannot create access beyond those entitlements.
- [ ] Require renewed approval for expanded scopes, changed target keys/sessions
  or renewed expired access. Record approving credential and authentication time
  without retaining biometric information or credential assertions in logs.
- [ ] Define configurable maximum grant durations and fresh-step-up requirements
  for sensitive access. State how upstream MFA and this additional approval
  satisfy the installation's factor policy.

**Acceptance:** replay, wrong user/origin/RP, missing UV, expired challenge,
cross-installation assertion and any changed approved field fail. Concurrent
redemption creates at most one grant. A normal assertion never enrolls or replaces
a connector key outside its exact approved request. A valid assertion from an
authenticated user still cannot grant an unauthorized target or broader scope.

## Phase 4 — Connector enrollment and single-host reverse transport

- [ ] Define a versioned channel protocol and transport interface beside direct
  HTTP. Include request IDs, target/session IDs, connection generation, deadlines,
  cancellation, capability negotiation and execution receipts.
- [ ] Generate connector machine keys locally with OS-protected storage where
  available. Implement short-lived single-use enrollment, local fingerprint
  confirmation, browser WebAuthn approval and key proof before activation.
- [ ] Select and document one connector handshake: a machine-key challenge over
  TLS or mTLS, including installation/audience binding and replay prevention.
  Never treat a public key supplied by a request as already enrolled authority.
- [ ] Authenticate installation identity and use scoped connector certificates or
  credentials. Specify rotation, trust-key rollover, re-enrollment, expiry and
  revocation without a global shared device secret.
- [ ] Implement outbound connection, heartbeat, backoff/jitter, bounded buffering,
  backpressure and duplicate-connection policy. A replacement connection advances
  its generation and rejects late responses/commands from the previous channel.
- [ ] Keep offline devices in inventory; do not queue unattended mutations for
  later reconnection by default. Recheck grant, session and lease before dispatch.
- [ ] Add operation state/receipts: accepted, running, succeeded, failed,
  cancelled and completion-unknown. A duplicate request ID yields its receipt;
  uncertain mutations are reconciled rather than automatically resent.
- [ ] Add explicit disconnect, revoke and key-replacement workflows. Existing
  grants pin the approved key generation and cannot authorize its replacement.

**Acceptance:** one Linux target behind NAT connects without an inbound device
port; key spoofing, stale channels, enrollment replay and revoked devices fail.
Dropping the connection during a mutation cannot cause automatic duplicate work.

## Phase 5 — Local policy, leases and interactive sessions

- [ ] Add one host-local broker shared by all workers and entry points, including
  multiple installation enrollments. Restrict IPC using verified OS identities.
- [ ] Register permitted OS users and sessions. Bind Windows workers to SID,
  session ID and logon generation; run GUI operations in that interactive session
  rather than a Session 0 service. Start workers at login for the first pilot.
- [ ] Implement capability and resource checks before every mutation. Cover MCP,
  HTTP, viewers/VNC, accessibility, clipboard, file/execution and app adapters.
  Disable unmanaged bypass listeners in registered-device mode.
- [ ] Define hierarchical conflicts between desktop, application and shared
  equipment claims. Acquire multi-resource requests atomically or in a canonical
  order; add bounded waiting, cancellation and a documented fairness policy.
- [ ] Persist fencing generations and uncertain resource occupancy through broker
  restart. Implement lease acquire/renew/release, expiry and stale-holder rejection.
- [ ] Separate operation completion from lease lifetime. Retain conflicting
  resources while an operation is running/unknown; reconcile before reassignment.
- [ ] Add local pause/takeover controls, held-input release and audit of forced
  handoff. Define interaction with physical users and hardware interlocks.
- [ ] Compare Cua and open-computer-use on representative Windows apps using the
  same cases: capture, UIA, text input, focus, custom controls, permissions, hung
  apps and ambiguous completion. Pin the selected driver and package its runtime.

**Acceptance:** two agents cannot mutate one exclusive resource concurrently;
handoff/reconnect/restart rejects stale generations; two installations cannot
claim the same device resource independently; Windows logoff invalidates session
grants; takeover prevents subsequent stale agent input. Document remaining
application-specific limits without claiming desktop parity.

## Phase 6 — MCP authorization, console and coordinated runs

- [ ] Add MCP OAuth protected-resource metadata, authorization-server discovery,
  audience validation, applicable PKCE and token/revocation endpoints using a
  maintained implementation or compatible authorization service. Resolve the
  configured local/OIDC/proxy identity in browser authorization before WebAuthn
  approval.
- [ ] Issue short-lived delegated agent grants; support sender-constrained tokens
  only through a negotiated standard such as DPoP. Keep the agent key distinct
  from the target device key. Device flow is optional and client-capability gated.
- [ ] Implement call-time grant validation and revocation checks at gateway and
  local execution. Bound offline authority; prohibit new controlled work if
  freshness cannot be established. Define cancellation versus already admitted
  in-flight work explicitly.
- [ ] Build console views for devices, sessions, capabilities, approvals, grants,
  reservations, jobs and revocation. Require fresh approval for ownership changes
  or elevated grants; expose recovery procedures and clear unavailable states.
- [ ] Provide permission-filtered discovery and reusable target-specific tool
  schemas. Keep existing managed-computer MCP names and `instance_id` semantics
  compatible; require explicit negotiation for device/session tools.
- [ ] Record runs, child agents, bounded delegated grants, dependencies, budgets,
  cancellation, results and audit links. Store durable progress outside the model
  context. Tool output cannot change authority or approve a request.
- [ ] Authorize file/artifact transfers explicitly; use bounded summaries and
  expiring artifact references. Device viewers never expose a machine-wide token.
- [ ] Treat iPhone/iPad console and approval use separately from controlled mobile
  capabilities. Validate supported app integrations before advertising tools.

**Acceptance:** an agent completes browser authorization and WebAuthn, sees only
granted targets, and performs a two-device workflow under bounded delegated
authority. A second agent waits for a conflicting resource. Expired/revoked access
blocks new work; refresh or reconnection cannot enlarge it.

## Phase 7 — Replication, recovery and deployment

- [ ] Add and validate the cluster PostgreSQL adapter through the database
  interface, including migrations, rollback behavior and adapter conformance
  tests. Document connection configuration, explicit data migration from SQLite
  and a tested backup/restore procedure for each supported backend.
- [ ] Keep SQLite mode single-replica and reject unsupported replica topology.
  Require PostgreSQL in the initial cluster profile and gate multiple replicas on
  shared authority and live-channel routing. Do not use independent SQLite files
  or network-mounted WAL as a substitute for that shared authority.
- [ ] Add shared connection ownership/routing with expiring replica presence and
  generation checks. Route calls to the replica owning the channel and support
  rolling drain/reconnect without replaying uncertain actions.
- [ ] Make challenge consumption, grant issuance and central coordination atomic
  across replicas. Implement prompt revocation fan-out with bounded freshness;
  local brokers remain the final resource arbiters during partitions.
- [ ] Secure service-to-service routing; test network partition, process death,
  disk full, stale caches and time skew. Use monotonic local deadlines and a
  defined strategy for restoring fencing after backup rollback.
- [ ] Add security audit metadata, channel/grant/lease/job metrics and alerts.
  Redact credentials and control access/retention for arbitrary tool content;
  existing observability can contain full arguments and needs an explicit policy.
- [ ] Package migrations, secrets, backups, trust-key rotation and restore drills.
  Provide a minimal single-container profile with SQLite and a persistent data
  directory. Cluster mode uses PostgreSQL; observability services remain optional.
  Verify volume ownership and include SQLite journal/WAL files in consistent
  backup handling. Document drain, upgrade, rollback compatibility and incident
  revocation for each supported storage mode.
- [ ] Deploy a staging installation, then a limited pilot on an operator-selected
  production origin. Test another installation separately, including cross-origin
  assertion/token rejection. Audit the selected ingress and, when applicable,
  actual nginx configuration before widening access.
- [ ] Keep legacy PSK/provider mode isolated and opt-in during migration. Reuse
  existing Compose/admin/observability flows where compatible; do not perform a
  fleet-wide credential or viewer migration implicitly.

**Acceptance:** the default SQLite profile needs no database service and retains
security state after restart/restore. Unsupported SQLite replication is rejected.
Cluster mode rejects missing PostgreSQL configuration and never changes storage
implicitly. With a validated shared backend, a connected device remains usable
through a replica rollout; revocation reaches all live routes within the documented
bound;
restart or restore cannot resurrect revoked authority or stale fencing; independent
installations cannot use each other's credentials. Operators can restore the
registry and reconcile jobs before accepting new control work.

Test a localhost-to-HTTPS move with explicit principal mapping, new passkey
registration and replacement of incompatible grants/tokens. Matching email alone
must never link identities or preserve cross-realm authority.

## First pilot and review gates

The first usable pilot contains one installation and replica, SQLite on a
persistent volume, built-in local identity, provisioning disabled, WebAuthn
enrollment/access approval, one outbound Linux connector, a scoped agent, one
desktop lease and durable operation receipts. It uses test accounts and a
disposable desktop. Public device control waits for all of those gates, including
the selected profile's authentication and route checks. No opensource-server,
external IdP, Docker daemon, PostgreSQL or separate message broker is required for
this local testing pilot.

Repeat the same enrollment, agent approval, lease and operation workflow in a
cluster profile using PostgreSQL, first without and then with opensource-server.
For the integration path, add an API-backed allocation and prove provider failure
does not disable an independently enrolled device. Startup tests must not reach
unconfigured services. Then add a second agent to demonstrate contention, a
Windows device session and another installation. Application/equipment adapters,
mobile automation and model workflow sophistication follow the same contracts
rather than expanding the initial transport milestone.

### Example pilot deployments

These operator-specific examples exercise the deployment contract. Their domains
and identity providers are deployment choices; the library's configuration and
acceptance criteria apply to any installation.

| Example | Public origin | WebAuthn relying-party ID |
|---|---|---|
| MIE | `https://ozwell.os.mieweb.org` | `ozwell.os.mieweb.org` |
| BioNanomics | `https://ozwell.os.bionanomics.org` | `ozwell.os.bionanomics.org` |

Run the pilots independently with separate issuers, keys, credentials and grants.
Use them to validate the nginx reference integration and cross-installation
isolation, without making either domain a default or prerequisite.

For the MIE pilot, the Authentik administrator can register an application
with slug `ozwell`, exact callback `https://ozwell.os.mieweb.org/auth/callback`,
and per-provider issuer `https://auth.os.mieweb.org/application/o/ozwell/`.
Select an asymmetric signing key and assign the intended users or groups.
Record the client ID and place its secret in the Orchestrator service's protected
configuration if using a confidential client.

Verify public discovery for the new issuer, then configure native OIDC on
Orchestrator. For returning owners, confirm the old owner ID and the subject
issued specifically to the new client and link them locally. After removing
the edge's interactive challenge on the Orchestrator hostname, verify that an
anonymous request to `/` shows the public page, **Log in** reaches the provider,
and a signed-in user can pair Neb with a single-use key from the dashboard.
Confirm direct downloads require a session and that **Sign out**
ends the local session. Check for HTTP 401 on an unsigned MCP request and test
a Neb enrollment and connection through the same ingress. If a deployment
needs to return to legacy login, restore its oauth2-proxy route and cookie
adapter and remove the OIDC settings together.
[Browser setup and owner linking](../docs/orchestrator.md#browser-sign-in-with-openid-connect)

### Repository checks

The repository checks remain required for implementation prompts:

```bash
# Repository root
npm run typecheck
npm run test:unit

# orchestrator/
npm run typecheck
npm test
```

Run relevant integration files against the owned Compose environment when changing
covered behavior. Regenerate the catalog when changing computer MCP tools. Full
desktop integration is reserved for release or cross-cutting runtime changes as
specified in `../AGENTS.md`. Add protocol, authorization and recovery tests at
their respective phase rather than relying on documentation-only acceptance.

## References and deployment checks

- [Existing server auth consumption guide](https://github.com/mieweb/opensource-server/blob/9356491825733fe118c67e0294b78eb289c44f53/mie-opensource-landing/docs/users/consuming-auth.md).
- [Existing nginx template: auth, caching, redirects, headers and upgrades](https://github.com/mieweb/opensource-server/blob/9356491825733fe118c67e0294b78eb289c44f53/agent/templates/nginx.conf.ejs#L275).
- [Existing authentik identity/MFA deployment](https://github.com/mieweb/opensource-server/blob/9356491825733fe118c67e0294b78eb289c44f53/authentik/README.md).
- [Manager allocation database and deployment](https://github.com/mieweb/opensource-server/blob/9356491825733fe118c67e0294b78eb289c44f53/create-a-container/README.md).
- [WebAuthn assertion verification](https://www.w3.org/TR/webauthn-3/#sctn-verifying-assertion).
- [Secure contexts and localhost](https://www.w3.org/TR/secure-contexts/#is-origin-trustworthy).
- [MCP HTTP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization).
- [OAuth device authorization, when supported](https://www.rfc-editor.org/rfc/rfc8628.html), [DPoP](https://www.rfc-editor.org/rfc/rfc9449.html).

Repository documentation establishes the intended upstream contract. Live domain
configuration, identity claims, MFA behavior, proxy trust and device permissions
must be verified during deployment; no live changes are authorized by this plan.
