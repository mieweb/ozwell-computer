# Routing registered computers across nodes

For one node use the default SQLite registry. A shared deployment needs these
settings on each node. Supply secrets outside the configuration file.

- Set `DATABASE_URL` to the same [PostgreSQL or ChimeraDB registry](registry.md).
- Set `ORCHESTRATOR_PUBLIC_URL` to the HTTPS origin on the load balancer. Route
  HTTP and WebSocket upgrades there. Allow at least 45 seconds of WebSocket idle time.
- Give each node its own `ORCHESTRATOR_NODE_ID`, for example `east` or `west`.
- Set `ORCHESTRATOR_PEERS` to the same JSON map on each node, e.g.
  `{"east":"https://east.internal","west":"https://west.internal"}`.
  Each origin must reach that node directly. Restrict `/internal/neb/` to the peer network.
- Use a separate random `ORCHESTRATOR_PEER_TOKEN` of at least 32 characters
  shared only between these nodes. Keep the operator token separate.

A device command can wait 11 minutes for a receipt without sending any HTTP
response bytes. On the public load balancer and any proxy between peers, set
the overall request deadline and upstream read and idle timeouts for these
calls above 11 minutes (for example, 12 minutes).

Any replica can accept a call. It checks the owner and sends the call directly to
the replica holding the device socket. Keep node clocks synchronized. The receiving
node checks the original deadline and stops waiting for a device lookup if the
sending node disconnects. Preserve the `X-Request-Deadline-Ms` header on any
internal proxy.

A reconnect increments the generation and invalidates old routes. If a connection
drops after dispatch, check the computer before trying again. The service never
replays a command automatically.

This coordinates registered devices only. Provider-specific instance quotas
and process-local caches do not become cluster-wide by sharing this registry.
