# Device orchestrator implementation plan

## Outcome and status

Implement the product contract in [README.md](README.md): a self-hosted control
plane for authenticated people and agents, outbound device connections, WebAuthn
approval for individual devices and enforced resource coordination.

Support independent installations on operator-selected servers with public HTTPS
addresses and existing identity management. Preserve the current managed
Linux-computer service throughout the transition. This change supplies
documentation only; unchecked items below are not implemented by this commit.

## Starting point

| Area | Implemented today | Required extension |
|---|---|---|
| Identity | Workspace PSK plus trusted `X-Ozwell-User-*` headers | nginx identity adapter, explicit principals and agent authorization |
| Ownership | Single owner per provisioned computer | Device/session/resource grants and shared access |
| Transport | Direct HTTP to `Computer.internalUrl` | Outbound authenticated reverse channels and replica routing |
| State | Provider metadata plus local caches/MCP sessions | Durable enrollment, WebAuthn, grants, revocation, runs and receipts |
| Lifecycle | Docker/opensource-server create/start/destroy | Separate register/connect/disconnect/revoke device lifecycle |
| Desktop | Linux/X11 and opt-in macOS pilot | Native Windows worker and capability negotiation |
| Coordination | Individual input-operation queues | Workflow leases, local fencing and operator takeover |

Current code anchors: [`src/server.ts`](src/server.ts),
[`src/mcp.ts`](src/mcp.ts), [`src/instance-client.ts`](src/instance-client.ts),
[`src/providers/types.ts`](src/providers/types.ts),
[`../src/backend.ts`](../src/backend.ts). Runnable deployment instructions are in
[OPERATIONS.md](OPERATIONS.md).

## Design decisions

- Keep identity-provider login in the existing server infrastructure. The
  orchestrator owns device policy and WebAuthn step-up, not another password DB.
- Identify a person by configured issuer plus stable subject. Emails, labels and
  agent names are metadata. Each installation is a separate trust domain.
- Give connectors their own machine keys. WebAuthn authenticates the approving
  person; it does not prove the identity of the controlled computer.
- Issue bounded grants and use a separate local resource lease. Neither login nor
  a grant automatically owns a desktop or instrument.
- Preserve direct managed-computer transport and lifecycle. Add registered-device
  targets without making physical machines implement destructive provider APIs.
- Put durable security and operation state behind a generic database layer with
  SQLite as the default. Administrators select a persistent local path or a
  supported backend through `DATABASE_URL`; no database service is required for
  the default single-container deployment. Add PostgreSQL as an optional adapter
  for shared storage. Keep one replica by default; a supported shared database
  and channel routing are prerequisites for multiple replicas.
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
- [ ] Implement SQLite first. Default `DATABASE_URL` to
  `sqlite:///var/lib/ozwell-orchestrator/orchestrator.sqlite`; support an
  administrator-selected absolute file path, directory creation/ownership and
  a persistent directory volume. Reject inaccessible storage; never silently
  fall back to memory or a temporary database.
- [ ] Define adapter conformance tests for transactions that atomically consume
  approvals and issue grants, uniqueness, revocation, conditional generation updates,
  rollback and bounded write contention. Enable foreign-key enforcement, choose
  durable SQLite transaction settings and document WAL/checkpoint handling.
- [ ] Version migrations and distinguish explicit initialization from opening an
  existing installation. Provide consistent backup/restore and an explicit
  cross-backend data-transfer procedure; changing the connection URL alone must
  not be described as moving existing data.
- [ ] Add explicit authentication modes: legacy workspace PSK, trusted nginx
  browser identity, verified agent credentials and enrolled connector identity.
  Bind each route to its allowed mode; reject ambiguous mixed credentials.
- [ ] Map `X-User`, `X-Preferred-Username`, `X-Email` and `X-Groups` to a configured
  issuer. Require a stable upstream subject and explicit group-to-role policies.
  Do not automatically consume `X-Access-Token` or equate manager API keys with
  device access.
- [ ] Restrict the backend to the trusted proxy/internal service path. Validate
  canonical origin and forwarded-header trust, browser CSRF and WebSocket origin.
  Strip or overwrite incoming identity headers on every public route.
- [ ] Define deny-by-default permission/resource manifests and immutable approval
  request schemas. Classify observation by actual side effects, not tool names.
- [ ] Scope current statelessness claims and caches to managed-computer mode;
  do not cache grant or ownership changes without a revocation strategy.

**Acceptance:** spoofed identity and a direct backend bypass cannot authenticate;
the same subject under different issuers remains distinct; user A cannot list or
operate user B's ungranted targets; legacy provider tests continue passing. A
single container starts with SQLite and no database service. An administrator's
chosen volume/path retains enrollment and revocation across container replacement;
concurrent challenge redemption creates at most one grant. Unsupported or
inaccessible storage fails explicitly. Every added adapter passes the same
security-state transaction tests.

## Phase 2 — Reference integration: opensource-server and nginx

For deployments using opensource-server, coordinate the following integration
changes in `mieweb/opensource-server` before enabling device mode. Other proxy
integrations must satisfy the same identity and route-authentication contract.
The reference source was inspected at commit
`9356491825733fe118c67e0294b78eb289c44f53`; recheck deployed versions during rollout.

- [ ] Keep browser console/approval routes behind existing oauth2-proxy login.
  Confirm configured user-claim mapping, identity issuer and trusted proxy path
  independently on each server.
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

**Acceptance:** a real test deployment redirects a signed-out browser to login,
returns protocol authentication errors to an unsigned agent/device, accepts valid
credentials on the intended route only, and keeps an active reverse channel
healthy past the proxy's idle interval. Changes to generated nginx configuration
are reproducible and covered by upstream template tests.

## Phase 3 — WebAuthn and device-bound access approval

- [ ] Configure fixed HTTPS origins and exact-host RP IDs per installation.
  Maintain separate credential stores and opaque user handles; reject a credential
  or assertion from another realm.
- [ ] Implement registration with recent upstream reauthentication, single-use
  challenges and required user verification. Support a backup authenticator;
  document registration, deletion and lost-credential recovery. Recovery revokes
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
  existing SSO identity in browser authorization before WebAuthn approval.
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

- [ ] Add and validate the optional PostgreSQL adapter through the database
  interface, including migrations, rollback behavior and adapter conformance
  tests. Document connection configuration, explicit data migration from SQLite
  and a tested backup/restore procedure for each supported backend.
- [ ] Keep SQLite mode single-replica and reject unsupported replica topology.
  Gate multi-replica mode on a supported shared-authority backend and live-channel
  routing. Do not use independent SQLite files or network-mounted WAL as a
  substitute for that shared authority.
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
  directory; external database and observability services remain optional.
  Verify volume ownership and include SQLite journal/WAL files in consistent
  backup handling. Document drain, upgrade, rollback compatibility and incident
  revocation for each supported storage mode.
- [ ] Deploy a staging installation, then a limited pilot on an operator-selected
  production origin. Test another installation separately, including cross-origin
  assertion/token rejection. Audit actual nginx configuration before widening access.
- [ ] Keep legacy PSK/provider mode isolated and opt-in during migration. Reuse
  existing Compose/admin/observability flows where compatible; do not perform a
  fleet-wide credential or viewer migration implicitly.

**Acceptance:** the default SQLite profile needs no database service and retains
security state after restart/restore. Unsupported SQLite replication is rejected.
With a validated shared backend, a connected device remains usable through a
replica rollout; revocation reaches all live routes within the documented bound;
restart or restore cannot resurrect revoked authority or stale fencing; independent
installations cannot use each other's credentials. Operators can restore the
registry and reconcile jobs before accepting new control work.

## First pilot and review gates

The first usable pilot contains one installation and replica, SQLite on a
persistent volume with no database service, nginx browser identity, WebAuthn
enrollment/access approval, one outbound Linux connector, a scoped agent, one
desktop lease and durable operation receipts. It uses test accounts and a
disposable desktop. Public device control waits for all of those gates, including
machine-route nginx integration.

Add a second agent to demonstrate contention, then a laptop/Windows session and a
second installation. Application/equipment adapters, mobile automation and model
workflow sophistication follow the same contracts rather than expanding the
initial transport milestone.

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
- [WebAuthn assertion verification](https://www.w3.org/TR/webauthn-3/#sctn-verifying-assertion).
- [MCP HTTP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization).
- [OAuth device authorization, when supported](https://www.rfc-editor.org/rfc/rfc8628.html), [DPoP](https://www.rfc-editor.org/rfc/rfc9449.html).

Repository documentation establishes the intended upstream contract. Live domain
configuration, identity claims, MFA behavior, proxy trust and device permissions
must be verified during deployment; no live changes are authorized by this plan.
