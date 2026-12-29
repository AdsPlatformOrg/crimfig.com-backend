# Backend repository guide

In the full Crimfig workspace, also follow the main agent guide at `../.agents/AGENTS.md`.

## Tests

**If GitHub runs a test or check, let GitHub run it. Do not run it on your own computer first, not even for the files you changed.** (JED, 2026-12-29)

1. Push the change and open a pull request to `dev`.
2. Read GitHub's result and fix what it reports.
3. On your own computer, run only what GitHub skips, such as tests that need a real database.

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) shows what GitHub runs.
