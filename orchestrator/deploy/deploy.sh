#!/usr/bin/env bash
# Deploy a commit of main to the orchestrator stack in this checkout, then update the
# computers. .github/workflows/deploy.yml runs it on the deploy host through sudo, as the
# user that owns this checkout and is in the docker group (the runner's user is neither):
#
#   sudo -n -u ozwell-orchestrator /srv/ozwell-computer/orchestrator/deploy/deploy.sh \
#     [--force-update] [--operator NAME] <commit>
#
# <commit>: a commit sha (7-40 hex digits) that is on origin/main. It is checked against
# main as fetched from GitHub here, so whoever may run this can only deploy what is
# already on main. Every argument is validated: sudo lets the runner pass any.
# --force-update: update computers even when someone is connected (drops their viewers
#   and MCP sessions). Without it they are skipped and the exit code is 3.
# --operator: who asked, recorded in the admin CLI's audit lines (default: $SUDO_USER).
#
# Steps: fetch and check out <commit>; re-run the checked-out copy of this script (so a
# change to it applies to the deploy that brings it); `docker rollout orchestrator`;
# `docker compose up -d`; restart what doesn't pick up changed files by itself; the smoke
# test; then `bin/admin update --all` (computers update to the head of main).
#
# Exit codes: 0 deployed, every running computer current; 1 failed; 2 usage;
# 3 deployed, but some computers were not updated (someone connected, or updates off).
# Setup: orchestrator/README.md, "Continuous deployment".
set -euo pipefail

die() { echo "deploy: $*" >&2; exit 1; }
usage() { echo "usage: $0 [--force-update] [--operator NAME] <commit sha on main>" >&2; exit 2; }

main() {
  local force='' operator=${SUDO_USER:-$(id -un)} commit=''
  while [ $# -gt 0 ]; do
    case $1 in
      --force-update) force=1 ;;
      --operator) [ $# -ge 2 ] || usage; operator=$2; shift ;;
      -*) usage ;;
      *) [ -z "$commit" ] || usage; commit=$1 ;;
    esac
    shift
  done
  local hex='^[0-9a-f]{7,40}$' name='^[][A-Za-z0-9._@:+-]{1,100}$'
  [[ $commit =~ $hex ]] || { echo "deploy: <commit> must be 7-40 lowercase hex digits" >&2; usage; }
  [[ $operator =~ $name ]] || { echo "deploy: --operator may only use letters, digits and ._@:+-[]" >&2; usage; }

  local self repo
  self=$(readlink -f "$0")
  repo=$(cd "$(dirname "$self")/../.." && pwd -P)
  [ "$(id -u)" != 0 ] || die "don't run as root; run as the checkout's owner, $(stat -c %U "$repo")"
  [ "$(stat -c %u "$repo")" = "$(id -u)" ] || die "run as the checkout's owner, $(stat -c %U "$repo") (sudo -u)"
  # sudo may keep the caller's HOME; docker and git read their config from it.
  HOME=$(getent passwd "$(id -u)" | cut -d: -f6)
  export HOME
  cd "$repo"

  if [ "${OZWELL_DEPLOY_PHASE:-}" != rollout ]; then
    # One deploy at a time; the lock (fd 9) is kept across the exec below.
    exec 9>"$repo/.git/ozwell-deploy.lock"
    flock -w 1800 9 || die "another deploy has held the lock for 30 minutes"
    git fetch --quiet --no-tags origin +refs/heads/main:refs/remotes/origin/main
    local sha
    sha=$(git rev-parse --verify --quiet "$commit^{commit}") || die "$commit is not a commit of origin/main"
    git merge-base --is-ancestor "$sha" refs/remotes/origin/main || die "$sha is not on origin/main"
    git diff --quiet HEAD -- || die "$repo has local changes (git status); deploys only check out commits of main"
    local from
    from=$(git rev-parse HEAD)
    echo "==> checking out $sha (was $from)"
    git -c advice.detachedHead=false checkout --quiet --detach "$sha"
    local args=(--operator "$operator" "$sha")
    [ -z "$force" ] || args=(--force-update "${args[@]}")
    # The environment can't come from the sudo caller (sudo resets it), so only this
    # first phase reaches the second. A commit without this script continues in-process.
    export OZWELL_DEPLOY_PHASE=rollout OZWELL_DEPLOY_FROM=$from
    [ ! -x "$self" ] || exec "$self" "${args[@]}"
    commit=$sha
  fi
  rollout "$repo" "$commit" "${OZWELL_DEPLOY_FROM:-}" "$force" "$operator"
}

rollout() {
  local repo=$1 sha=$2 from=$3 force=$4 operator=$5
  [ "$(git -C "$repo" rev-parse HEAD)" = "$sha" ] || die "the checkout isn't at $sha"
  cd "$repo/orchestrator"
  [ -f .env ] || die "$PWD/.env is missing (see README.md, \"Continuous deployment\")"
  # Extra compose files (e.g. compose.docker.yml) come from COMPOSE_FILE in .env, which
  # docker compose, docker rollout and deploy/smoke.sh all read.

  echo "==> orchestrator: docker rollout (in-flight calls drain for up to 11 min)"
  docker rollout orchestrator
  echo "==> other services: docker compose up -d"
  docker compose up -d

  # Files these services only read at start (README.md, "Alerts" and "LLM access").
  changed() { [ -n "$from" ] && [ "$from" != "$sha" ] && ! git diff --quiet "$from" "$sha" -- "$@"; }
  if changed deploy/grafana/provisioning/alerting; then echo "==> alerting changed: restarting grafana"; docker compose restart grafana; fi
  # A single-file bind mount keeps the old file when git replaces it; a restart remounts it.
  if changed deploy/vmagent; then echo "==> scrape config changed: restarting vmagent"; docker compose restart vmagent; fi
  if changed deploy/grafana-mcp/rca-guide.md; then echo "==> RCA guide changed: recreating grafana-mcp"; docker compose up -d --force-recreate grafana-mcp; fi

  echo "==> smoke test"
  deploy/smoke.sh

  echo "==> computers: bin/admin update --all${force:+ --force}"
  local out code=0
  out=$(mktemp)
  # --json: one object per computer on stdout (shown and kept to classify); the summary
  # and audit lines go to stderr. Exit 1 also means "skipped", so judge by the outcomes.
  docker compose exec -T -e OZWELL_ADMIN_OPERATOR="$operator" orchestrator \
    bin/admin update --all --json ${force:+--force} | tee "$out" || code=$?
  local failed skipped
  failed=$(grep -cE '"outcome":"(failed|timeout|not found)"' "$out" || true)
  skipped=$(grep -cE '"outcome":"(in use|unsupported)"' "$out" || true)
  rm -f "$out"
  [ "$code" -le 1 ] || die "bin/admin update exited $code"
  [ "$failed" = 0 ] || die "$failed computer(s) failed to update (above)"
  [ "$code" = 0 ] || [ "$skipped" != 0 ] || echo "==> stopped computers were skipped; they update on a later deploy while running"
  if [ "$skipped" != 0 ]; then
    echo "deploy: $skipped computer(s) not updated: someone connected (--force-update) or updates off" >&2
    exit 3
  fi
  echo "==> deployed $sha"
}

# Parsed in full before running: the checkout below replaces this file.
main "$@"; exit
