#!/usr/bin/env bash
# Says which migration tests a pull request needs. Any doubt or error means both run.
set -uo pipefail

both() { echo "upgrade=true"; echo "fx=true"; echo "Running both migration tests: $1" >&2; exit 0; }

[ "${GITHUB_EVENT_NAME:-}" = pull_request ] || both "not a pull request"
# HEAD is the test merge. HEAD^1 is the branch it would merge into.
files=$(git diff --name-only --no-renames 'HEAD^1' HEAD) || both "the changed files could not be listed"

needs() { if grep -qE "$1" <<<"$files"; then echo true; else echo false; fi; }
own='\.github/workflows/release-upgrade\.yml|scripts/ci-migration-changes\.sh'
echo "upgrade=$(needs "^($own|database/|pnpm-lock\.yaml|scripts/(release-migrate|initialize-upgrade-baseline|verify-upgrade-readiness|deployment-db-preflight|validate-migration-registry)\.cjs)")"
echo "fx=$(needs "^($own|database/migrations/0047_|auth/test/security/plan0116-fx-postgres\.spec\.ts)")"
