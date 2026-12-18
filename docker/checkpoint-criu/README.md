The Dockerfile builds a native, self-contained CRIU kit under `/runtime`. It pins
CRIU v4.1 and three upstream compatibility fixes by full commit SHA. It does not
install anything on the host or change Docker's configuration.

```sh
docker build -f docker/checkpoint-criu/Dockerfile -t ozwell-criu:checkpoint .
```

A private runtime image can `COPY --from=ozwell-criu:checkpoint /runtime/ /`.
The wrapper at `/usr/local/sbin/criu` uses its bundled loader and libraries under
`/opt/ozc-criu`. A private capability-cache directory avoids invalidating the
vendor CRIU cache. Source identifiers, the exact patch, and SHA256 checksums ship
with the kit. Build it for the same native architecture as the desktop image.

Only checkpoint desktops should use OCI annotation
`org.criu.config=/opt/ozc-criu/ozwell.conf`. The config enables file-lock/TCP state
and overlay file-watch path lookup. Do not replace `/etc/criu/runc.conf` globally.
Normal Docker seccomp is required: an unconfined desktop may create io_uring
descriptors unsupported by this CRIU version.

Run the complete isolated acceptance test with a built native flat-v1 desktop:

```sh
OZC_CHECKPOINT_IMAGE=ozwell-computer:checkpoint-arm64-flat \
  scripts/docker-checkpoint-lab.sh /tmp/ozc-checkpoint-results
```

Build the [deployment runtime](../../docs/docker-checkpoint-deployment.md) before
running the lab. The test runs its own copy of that runtime with fresh volumes,
loads the images, then exercises the provider, controller, viewer/MCP gateway
and GUI/RAM continuity. The lab removes its own containers and volumes at exit.
The optional host RSS test reports shared OrbStack memory separately.
