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

## Desktop viewer

An online connector that advertises desktop viewing gets an **Open desktop**
link. The tagged pilot Neb 0.2.0 supports viewing. Older connectors can
register without advertising this capability. The browser starts in view
mode. **Enable control** sends input if the computer allows it. Press Escape
to stop input, or pause to hide the image and release the reservation.

On a phone or tablet, enable control and use the desktop like a trackpad.
Drag one finger to move the ring. Lift and drag again to move farther. Tap
anywhere in the viewer to click at the center of the ring. Pinch to zoom or
slide two fingers to pan without sending input. A mouse still clicks directly.

Any replica can serve the page. Requests go to the replica holding the
connector, which validates the signed-in owner, viewer handle, sequence and
screen geometry. A reconnect ends that viewing session. Reopen the desktop
to continue. The service never retries a failed input on a new connection.

## Updating a pilot deployment

Keep the HTTPS origin already saved by enrolled connectors. Preserve the SQLite
file or [migrate the registry](registry.md) before changing databases. Keep
the same OIDC issuer, client and callback URL. Both `/auth/login` and
`/auth/oidc` start sign-in. Existing browser sessions need a fresh login.

Set `ORCHESTRATOR_NEB_PACKAGE_PATH` to a trusted, local Neb CLI archive and
`ORCHESTRATOR_NEB_PACKAGE_SHA256` to its lowercase SHA-256 digest. The
Orchestrator verifies the archive before serving it. Signed-in users can
download it from `/downloads/neb.tgz`. The private invitation can download
the bootstrap or package until enrollment consumes the key or the key expires.

To retain an existing pilot's standalone installers, set
`ORCHESTRATOR_NEB_INSTALLER_MODULE` to the absolute path of its trusted
`dist/orchestrator/src/pairing-installer.js` and `ORCHESTRATOR_NEB_INSTALLER_DIR`
to the absolute path of the matching installer directory. Keep the pinned
release and its dependencies in place. This module runs as the service user.
Leave both unset for a CLI-only installation.
