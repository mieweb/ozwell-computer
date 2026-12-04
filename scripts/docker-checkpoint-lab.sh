#!/usr/bin/env bash
# Exercise the deployment's own runtime in a fresh engine with private volumes.
set -euo pipefail
umask 077
repo_dir=$(cd "$(dirname "$0")/.." && pwd)
output=${1:-$(mktemp -d "${TMPDIR:-/tmp}/ozc-docker-checkpoint-results.XXXXXX")}
image=${OZC_CHECKPOINT_IMAGE:-ozwell-computer:checkpoint-arm64-flat}
runtime=${OZC_CHECKPOINT_RUNTIME_IMAGE:-ozwell-computer-runtime:checkpoint}
host_memory=${OZC_CHECKPOINT_HOST_MEMORY:-0}
[[ "$host_memory" =~ ^[01]$ ]] || { echo 'OZC_CHECKPOINT_HOST_MEMORY must be 0 or 1' >&2; exit 1; }
if [[ "$(uname -s)" != Darwin || "$(docker info --format '{{.OperatingSystem}}')" != *OrbStack* ]]; then
  echo 'Run this acceptance test on macOS with OrbStack.' >&2
  exit 1
fi
profile=$(docker image inspect "$image" --format '{{index .Config.Labels "org.mieweb.ozwell-computer.checkpoint-profile"}}')
[[ "$profile" = flat-v1 ]] || { echo 'Build the native flat-v1 checkpoint desktop first.' >&2; exit 1; }
docker image inspect "$runtime" >/dev/null
for dependency in node:24-bookworm-slim alpine:3.19 node:26-trixie-slim; do
  docker image inspect "$dependency" >/dev/null 2>&1 || docker pull "$dependency" >/dev/null
done

lab="ozc-mac-checkpoint-$(uuidgen | tr '[:upper:]' '[:lower:]')"
client="$lab-client"
mkdir -p "$output/private"
cleanup() {
  status=$?
  trap - EXIT
  docker cp "$client:/lab/output/." "$output/" >/dev/null 2>&1 || true
  docker logs "$lab" > "$output/private/daemon.log" 2>&1 || true
  docker rm -fv "$client" "$lab" >/dev/null 2>&1 || true
  docker volume rm "$lab-data" "$lab-socket" >/dev/null 2>&1 || true
  printf 'Checkpoint lab evidence: %s\n' "$output"
  exit "$status"
}
trap cleanup EXIT
docker run -d --name "$lab" --privileged --tmpfs /run \
  --mount "type=volume,src=$lab-data,dst=/var/lib/docker" \
  --mount "type=volume,src=$lab-socket,dst=/run/ozwell-docker" "$runtime" >/dev/null
for attempt in $(seq 60); do
  docker exec "$lab" docker info >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$lab" docker version --format '{{json .Server}}' > "$output/runtime-version.json"
docker exec "$lab" sh -ec '
  mkdir /lab
  printf "{\"daemonId\":\"%s\"}\n" "$(docker info --format "{{.ID}}")" > /lab/.ozwell-checkpoint-lab
  criu --version
' > "$output/criu-version.txt"
docker image save "$image" node:24-bookworm-slim alpine:3.19 | docker exec -i "$lab" docker load > "$output/private/image-load.log"
if [[ "$host_memory" = 1 ]]; then
  python3 "$repo_dir/scripts/smoke-docker-checkpoint-host-memory.py" "$lab" "$output/host-memory.json"
fi

docker run -d --name "$client" --network "container:$lab" \
  --mount "type=volume,src=$lab-socket,dst=/run/ozwell-docker" node:26-trixie-slim sleep infinity >/dev/null
docker exec "$client" mkdir -p /lab/source /lab/output
docker exec "$lab" cat /lab/.ozwell-checkpoint-lab | docker exec -i "$client" sh -c 'cat > /lab/.ozwell-checkpoint-lab'
COPYFILE_DISABLE=1 tar --no-xattrs -C "$repo_dir" -cf - package.json orchestrator/package.json \
  orchestrator/package-lock.json orchestrator/src docs/mcp-tools.json scripts/smoke-docker-checkpoint.ts \
  | docker exec -i "$client" tar -xf - -C /lab/source
docker exec -w /lab/source/orchestrator "$client" npm ci --omit=dev --ignore-scripts > "$output/private/npm.log" 2>&1
docker exec -e OZC_DOCKER_CHECKPOINT_LAB=1 -e OZC_CHECKPOINT_IMAGE="$image" \
  -e OZC_DOCKER_SOCKET=/run/ozwell-docker/docker.sock -e DOCKER_CHECKPOINT_DAEMON_SOCKET=/run/ozwell-docker/docker.sock \
  "$client" node /lab/source/scripts/smoke-docker-checkpoint.ts /lab/output/results.json
