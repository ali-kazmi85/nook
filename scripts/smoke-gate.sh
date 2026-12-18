#!/usr/bin/env bash
# Decides whether a `status` event's production smoke goes ahead (#26): only when the
# commit Vercel reported is main's current head. The event's `branches` lists branches
# that *contain* the commit, so a preview of a branch pointed at an older main commit
# passes the workflow's filter too; it must skip, not fail waiting for a stale version.
#
# Usage: smoke-gate.sh <repo owner/name> <event sha>   (needs `gh`, with GH_TOKEN)
# Writes `run=true` or `run=false` to $GITHUB_OUTPUT (stdout if unset), with a notice
# when skipping. If main's head can't be read, it fails loudly instead of skipping.
set -euo pipefail

repo="$1"
sha="$2"
out="${GITHUB_OUTPUT:-/dev/stdout}"

if ! head="$(gh api "repos/${repo}/commits/main" --jq .sha)" || [ -z "$head" ]; then
  echo "::error::Could not read the head of main for ${repo}; not deciding whether to smoke ${sha}."
  exit 1
fi

if [ "$head" = "$sha" ]; then
  echo "run=true" >> "$out"
else
  echo "::notice::Skipping the production smoke: ${sha} is not main's head (${head})."
  echo "run=false" >> "$out"
fi
