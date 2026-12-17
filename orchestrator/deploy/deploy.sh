#!/usr/bin/env bash
# Deploy a commit of main to the stack in this checkout. The deploy workflow's runner may
# run this, and only this, as root (README.md, "Continuous deployment"). It controls the
# arguments, so they're checked here, and main is fetched here rather than trusted.
# The deploy steps are in rollout.sh, taken from the commit being deployed.
#   deploy.sh [--force] <commit sha>    --force: update computers even if someone is connected
set -euo pipefail

force=()
if [ "${1:-}" = --force ]; then force=(--force); shift; fi
if [[ $# != 1 || ! $1 =~ ^[0-9a-f]{40}$ ]]; then echo "usage: $0 [--force] <full commit sha>" >&2; exit 2; fi
sha=$1

cd "$(dirname "$0")/../.."
exec 9>.git/deploy.lock; flock 9  # one deploy at a time, including ones run by hand
git fetch --quiet origin main
git merge-base --is-ancestor "$sha" FETCH_HEAD || { echo "$sha is not on main" >&2; exit 1; }
git diff --quiet HEAD || { echo "$PWD has local changes; not deploying over them" >&2; exit 1; }
# Older commits of main have no deploy scripts: checking one out would fail this deploy
# and leave no deploy.sh for sudo to run next time.
for f in deploy.sh rollout.sh; do
  git cat-file -e "$sha:orchestrator/deploy/$f" 2>/dev/null || { echo "$sha has no orchestrator/deploy/$f" >&2; exit 1; }
done
# The last commit whose rollout finished (rollout.sh records it; before the first one, the
# clone's), not HEAD: after a failed rollout, HEAD has changes that were never applied.
git rev-parse --quiet --verify refs/deployed >/dev/null || git update-ref refs/deployed HEAD
from=$(git rev-parse refs/deployed)
# One line: bash has read it all before the checkout replaces this file.
git checkout --quiet "$sha"; exec orchestrator/deploy/rollout.sh "$from" "${force[@]}"
