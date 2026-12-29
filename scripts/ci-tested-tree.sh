#!/usr/bin/env bash
# Says whether GitHub already ran the full checks on exactly these files. Prints run=true or run=false.
# A Git tree id is the same only when every file is the same, so a merge that changes nothing can reuse the result.
# Any doubt or error means run=true.
set -uo pipefail

run_all() { echo "run=true"; echo "Running the full checks: $1" >&2; exit 0; }

[ "${GITHUB_EVENT_NAME:-}" = workflow_dispatch ] && run_all "started by hand"
tree=$(git rev-parse --verify --quiet 'HEAD^{tree}') || run_all "the files could not be identified"

# HEAD is the commit being checked. HEAD^2 is the branch that was merged into it.
for ref in HEAD 'HEAD^2'; do
  commit=$(git rev-parse --verify --quiet "$ref^{commit}") || continue
  found=$(gh api "repos/$GITHUB_REPOSITORY/commits/$commit/statuses?per_page=100" \
    --jq '.[] | select(.context=="tested-tree" and .state=="success" and .creator.login=="github-actions[bot]") | .description') || run_all "earlier results could not be read"
  if grep -qxF "$tree" <<<"$found"; then
    echo "run=false"; echo "These exact files already passed on $commit." >&2; exit 0
  fi
done
run_all "these files have not passed before"
