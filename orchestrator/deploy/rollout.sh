#!/usr/bin/env bash
# The deploy steps. deploy.sh runs this, as root, from the commit it just checked out, so
# a change here applies to the deploy that brings it.
#   rollout.sh <previously deployed commit> [--force]
# Exit codes: 0 deployed; 1 failed; 3 deployed, but computers with someone connected
# were not updated (--force updates them anyway).
set -euo pipefail
from=$1; shift
cd "$(dirname "$0")/.."   # orchestrator/, where compose.yml and .env are

docker rollout orchestrator   # starts the new orchestrator, then drains the old one (up to 11 min)
docker compose up -d          # every other service

# Changed files these services only read when they start (README.md, "Alerts" and
# "LLM access"). vmagent's config is a single-file mount, which keeps the old file.
changed() { ! git diff --quiet "$from" HEAD -- "$@"; }
if changed deploy/grafana/provisioning/alerting; then docker compose restart grafana; fi
if changed deploy/vmagent; then docker compose restart vmagent; fi
if changed deploy/grafana-mcp/rca-guide.md; then docker compose up -d --force-recreate grafana-mcp; fi

deploy/smoke.sh

# bin/admin exits 1 when any computer was not updated, including stopped ones (expected),
# so tell failures and computers in use apart by their outcomes. Exit 2 is an error.
out=$(docker compose exec -T -e OZWELL_ADMIN_OPERATOR=deploy orchestrator \
  bin/admin update --all --json "$@") || [ $? = 1 ]
echo "$out"
if grep -qE '"outcome":"(failed|timeout|not found)"' <<<"$out"; then exit 1; fi
if grep -q '"outcome":"in use"' <<<"$out"; then exit 3; fi
