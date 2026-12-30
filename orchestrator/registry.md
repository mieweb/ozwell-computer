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

## Adapter tests

Run `npm test` in `orchestrator/` for the SQLite contract. Set `TEST_POSTGRES_URL`
and/or `TEST_CHIMERA_URL` to include those backends with two independent pools.
Use disposable databases. Tests add synthetic devices and clear expired sessions
and enrollment tokens.
