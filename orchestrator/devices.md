# Connect a computer through an outbound WebSocket

Start the Orchestrator from this directory on Node 24 or newer. No provider
or separate database service is needed for a local instance.

```sh
npm ci
export ORCHESTRATOR_TOKEN="$(openssl rand -hex 32)"
npm start
```

The local origin is `http://127.0.0.1:8090`. From a trusted environment with the
same token, run `ozwell devices login --server http://127.0.0.1:8090 --user my-id`.
Open the printed link within one minute. The link is single use. Treat it like
a password. A session lasts up to eight hours. The operator token stays on the
trusted host and grants access to every owner.

Select **Add computer**, run `npx ozwell neb` on the computer, then paste the
private link at the pairing prompt. For an existing installation, restart
the connector with its saved identity. Check `ozwell devices list` with the
same server and user, or refresh the browser. Device availability depends on
the connector and the assets its user elects to share.

For a remote deployment set `ORCHESTRATOR_PUBLIC_URL` to the HTTPS origin,
use a stable operator secret, and proxy WebSocket upgrades on
`/device/v1/connect`. Keep credentials out of proxy logs. Set
`ORCHESTRATOR_DEVICE_MODE=true` to use this alongside a configured provider.
See [registry options](registry.md) and [multi-node routing](cluster.md).
