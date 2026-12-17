#!/usr/bin/env bash
# The deploy steps. deploy.sh runs this, as root, from the commit it just checked out, so
# a change here applies to the deploy that brings it.
#   rollout.sh <last deployed commit> [--force]
# Exit codes: 0 deployed; 1 failed; 3 deployed, but computers with someone connected
# were not updated (--force updates them anyway).
set -euo pipefail
from=$1; shift
cd "$(dirname "$0")/.."   # orchestrator/, where compose.yml and .env are

docker compose build orchestrator   # shown here; docker rollout's own build is then all cached
# When the new orchestrator isn't healthy, docker rollout prints its logs (users, tool
# arguments) and removes it; Actions logs are public, and those logs are in VictoriaLogs.
docker rollout orchestrator >/dev/null 2>&1 || {
  echo "docker rollout failed (output hidden); the new orchestrator's logs: Grafana, service ozwell-computer-orchestrator" >&2
  exit 1
}
docker compose up -d          # every other service

# Changed files these services only read when they start: all of Grafana's provisioning
# (README.md, "Alerts"), vmagent's config (a single-file mount keeps the old file), and
# the RCA guide (README.md, "LLM access").
changed() { ! git diff --quiet "$from" HEAD -- "$@"; }
if changed deploy/grafana/provisioning; then docker compose restart grafana; fi
if changed deploy/vmagent; then docker compose restart vmagent; fi
if changed deploy/grafana-mcp/rca-guide.md; then docker compose up -d --force-recreate grafana-mcp; fi

git update-ref refs/deployed HEAD   # what the next deploy's `changed` compares against

# Its output names computers' owners and who is connected, and Actions logs are public on
# this repo, so it's discarded: the audit lines and traces go to VictoriaLogs and
# VictoriaTraces anyway. Exit 3: someone was connected to some computers (--force).
code=0
docker compose exec -T -e OZWELL_ADMIN_OPERATOR=deploy orchestrator bin/admin update --all "$@" >/dev/null 2>&1 || code=$?
[ "$code" = 0 ] || [ "$code" = 3 ] || echo "bin/admin update failed (exit $code); see service ozwell-computer-admin in Grafana" >&2
exit "$code"
