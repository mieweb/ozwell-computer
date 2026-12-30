# Device registry

`DeviceStore.open()` selects a backend from `DATABASE_URL`. Each option creates missing tables at startup.

| Setting | Storage |
| --- | --- |
| Unset | Local SQLite file in the Orchestrator data directory. Set `ORCHESTRATOR_DATA_DIR` to override the directory. |
| `sqlite:///absolute/path/registry.sqlite` | Local SQLite file at the given path. |
| `postgresql://user:password@host/database` | PostgreSQL |
| `mysql://user:password@host:3306/database` | ChimeraDB on its MariaDB SQL listener. This backend uses MariaDB's `DELETE RETURNING`. |

Use a private local directory and one process with SQLite. For multiple nodes, point each
node at the same writable PostgreSQL or ChimeraDB database and synchronize their clocks.
Provision the database and a service account with DDL and DML permissions on it first.
Supply the URL through the service's secret store and configure TLS for remote connections.
The registry shares device credentials, inventory, connection generations, route expiry
and browser sign-in state. The sockets and running work remain on the node that owns them.
Changing the URL alone selects a different database and does not copy previous registrations.

## Docker Compose

With `DATABASE_URL` unset, Compose stores `orchestrator.sqlite` and its SQLite
sidecar files in the `registry` volume at `/var/lib/ozwell-orchestrator`.
Only the Orchestrator mounts it. The directory is private to the `node` user.
Replacing the container preserves the volume. `docker compose down -v` deletes it.

Before replacing a container that predates this volume, stop the Orchestrator
and copy its registry directory (previously `/home/node/.local/share/ozwell-orchestrator`
by default) into the new volume. Preserve the `node` ownership and private
permissions. If you specify a SQLite URL, keep its path inside the mounted directory.

## Adapter tests

Run `npm test` in `orchestrator/` for the SQLite contract. Set `TEST_POSTGRES_URL`
and/or `TEST_CHIMERA_URL` to include those backends with two independent pools.
Use disposable databases. Tests add synthetic devices and clear expired sessions
and enrollment tokens.

## Move a SQLite registry to PostgreSQL or ChimeraDB

1. Stop registry writers. Take a consistent, private SQLite backup (for example,
   `sqlite3 /path/to/registry.sqlite ".backup '/private/snapshot.sqlite'"`).
   Keep the original for rollback. Use a standalone backup without WAL or journal files.
2. Run `node src/migrate-registry.ts /private/snapshot.sqlite` from this directory.
   This checks the backup read-only and reports counts without opening a destination.
3. Supply the new database through `DATABASE_URL`. With all destination writers stopped,
   run `node src/migrate-registry.ts /private/snapshot.sqlite --apply`. This initializes
   missing tables, refuses a nonempty registry and verifies each copied field before commit.
4. Point all nodes at the new URL. Start one node and verify sign-in, inventory,
   revoked devices and connector reconnection before starting the remaining nodes.
   For rollback before new writes, stop all nodes and restart one on the original SQLite file.
   After new writes, reconcile changes including revocations before reverting.

The copy includes device IDs, owners, public keys, names, timestamps, connection
generations, revocations and OIDC mappings. It excludes status snapshots, live
routes, browser sessions and enrollment tokens. Users sign in again and pending
invitations must be reissued. Both SQLite startup and migration reject active managed-VM bindings.

## Browser sign-in

Set `ORCHESTRATOR_OIDC_ISSUER` to the exact HTTPS issuer (including any trailing
slash) and `ORCHESTRATOR_OIDC_CLIENT_ID` on every node. Register the public HTTPS
origin plus `/auth/callback` as the client's redirect URI. Sign-in starts at
`/auth/oidc` and requests only the `openid` scope. Keep callback query strings
out of access logs and traces. Restrict access at the identity provider.

For a confidential client, supply `ORCHESTRATOR_OIDC_CLIENT_SECRET_FILE` or
`ORCHESTRATOR_OIDC_CLIENT_SECRET`. The default authentication method is
`client_secret_basic` with a secret and `none` without one. Set
`ORCHESTRATOR_OIDC_TOKEN_ENDPOINT_AUTH_METHOD=client_secret_post` if required.
`ORCHESTRATOR_OIDC_ID_TOKEN_SIGNED_RESPONSE_ALG` defaults to `RS256`.
Owners are identified by the exact issuer and subject pair. The ten-minute
sign-in flow can finish on any node sharing the registry.
