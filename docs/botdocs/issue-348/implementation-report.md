# Implementation Report — Resolve Canonical Temp Directory in Workflow Script Runner

**Status:** Ready for Merge  
**Issue:** microsoft/PilotSwarm#348  
**Branch:** `waldemort/issue-348-workflow-script-steps-cannot-start-on-ma`  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

Workflow script states now canonicalize their ephemeral work directory with `fs.realpathSync` before building child paths, environment variables, and `--permission` flags. This resolves startup `ERR_ACCESS_DENIED` failures on macOS (`/var` -> `/private/var`) and any host whose `os.tmpdir()` traverses a symlink, without widening the script sandbox.

## What Changed and Why

1. **Canonicalized `workDir` in `runScriptNode()` (`packages/sdk/src/workflow/runner.ts`):**
   - Moved `fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-script-"))` inside the `try ... finally` block after `server.listen()`.
   - Resolved `workDir` via `fs.realpathSync(cleanupDir)` before deriving `scriptPath`, `HOME`, `USERPROFILE`, `TMPDIR`, `TEMP`, `TMP`, `cwd`, `--allow-fs-read`, and `--allow-fs-write`.
   - Guarded `fs.rmSync(cleanupDir, { recursive: true, force: true })` in `finally` so an error in `mkdtempSync` or `realpathSync` still closes the loopback RPC server and removes any created directory.
2. **Added cross-platform symlink regression tests (`packages/sdk/test/unit/workflow-script-symlink-tmpdir.test.mjs`):**
   - Verified macOS-style ancestor symlink (`/var` -> `/private/var`), chained symlinks, and strict sandbox enforcement under symlinked temp directories.
   - Confirmed all three tests failed before the fix with `ERR_ACCESS_DENIED` and passed after the fix.
3. **Authored specification documents (`docs/botdocs/issue-348/`):**
   - Committed `design-spec.md`, `impl-spec.md`, `test-spec.md`, and this `implementation-report.md`.

## Deviations from the Specs

- No code or test deviations from `impl-spec.md` and `test-spec.md`.
- Updated two rows in the **Rejected Alternatives** table of `design-spec.md` (`--preserve-symlinks-main` and `canonicalize os.tmpdir() first`) to address Round 1 review findings.

## Tests Run

All commands ran in the task worktree on Node `24.22.1` with `PG*` and `AZURE_*` environment variables unset.

| Phase | Command | Result | Counts / Detail |
|---|---|---|---|
| TDD Red (before fix) | `node --test packages/sdk/test/unit/workflow-script-symlink-tmpdir.test.mjs` | Failed (expected) | 0 passed, 3 failed (`ERR_ACCESS_DENIED` on symlink) |
| Build | `npm run build --workspace=pilotswarm-sdk` | Passed | `tsc` exited 0 |
| Typecheck | `npm run lint --workspace=pilotswarm-sdk` | Passed | `tsc --noEmit` exited 0 |
| Targeted unit tests | `node --test packages/sdk/test/unit/workflow-script-guard.test.mjs packages/sdk/test/unit/workflow-node-guardrails.test.mjs packages/sdk/test/unit/workflow-script-tool-result-limit.test.mjs packages/sdk/test/unit/workflow-script-symlink-tmpdir.test.mjs` | Passed | 18 passed, 0 failed |
| Local script runner tests | `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/workflow-script-runner.test.js` | Passed | 12 passed, 0 failed |
| Privacy check | `node scripts/check-repository-privacy.mjs` | Passed | 3223 indexed files, 0 findings |

## Review Rounds

### Round 1 — Approved (0 blockers, 1 important, 3 minor)

| # | Severity | Finding | Action Taken |
|---|---|---|---|
| 1 | Important | `design-spec.md` gave an inaccurate reason for rejecting `--preserve-symlinks-main`. | Fixed in `design-spec.md`: explained that startup succeeds, while later `realpathSync` on `cwd`/`HOME`/`TMPDIR` and relative `import()` still fail with `ERR_ACCESS_DENIED`. |
| 2 | Minor | `design-spec.md` overstated why canonicalizing `os.tmpdir()` first was rejected. | Fixed in `design-spec.md`: noted both are equivalent and canonicalizing `mkdtempSync`'s return value finishes in one step without extra assumptions. |
| 3 | Minor | `workflow-script-symlink-tmpdir.test.mjs` is not listed in the Node 26 `workflow-scripts-node26` CI job. | Recorded as an optional follow-up; left `.github/workflows/pr-checks.yml` untouched to keep the PR minimal and scoped to issue #348. |
| 4 | Minor | Windows junction assertions have not run on `windows-latest` yet. | Recorded as a follow-up to confirm the `sdk-unit-windows` PR check passes before merge. |

## Compatibility

- **No existing test was edited or deleted.** The only test change adds one new file (`packages/sdk/test/unit/workflow-script-symlink-tmpdir.test.mjs`).
- **No existing public surface changed.** SDK exports, management client methods, Web API routes, MCP tools, agent tools, CLI flags, environment variables, event payloads, database schemas, and orchestration versions are unchanged.
- **No unasked flags or knobs were added.** `CHANGELOG.md` was not edited.

Verification commands run against `origin/main` (`f7e250c36`):

```bash
git diff --stat origin/main...HEAD
git diff --stat origin/main...HEAD -- packages/sdk/test
```

Result summary:
- `git diff --stat origin/main...HEAD`: modifies only `packages/sdk/src/workflow/runner.ts` (`+6 / -2`) and adds `packages/sdk/test/unit/workflow-script-symlink-tmpdir.test.mjs` plus the four files under `docs/botdocs/issue-348/`.
- `git diff origin/main...HEAD -- packages/sdk/test`: shows only the newly added file `packages/sdk/test/unit/workflow-script-symlink-tmpdir.test.mjs`; zero edits or deletions to existing tests.

## Changelog entry

- **Fixed (SDK):** Resolve the Workflow script runner's temp directory with `fs.realpathSync` before building script paths and `--permission` flags. This fixes `ERR_ACCESS_DENIED` startup failures on macOS (`/var` -> `/private/var`) and symlinked temp directories (#348).

## Follow-ups

1. Confirm the `sdk-unit-windows` CI check passes on `windows-latest` for `packages/sdk/test/unit/workflow-script-symlink-tmpdir.test.mjs` before merging.
2. Optionally add `packages/sdk/test/unit/workflow-script-symlink-tmpdir.test.mjs` to the `workflow-scripts-node26` job in `.github/workflows/pr-checks.yml` to cover symlinked temp directories under Node 26 CI as well.

## Source References

| Item | Repository | Location |
|---|---|---|
| Canonical `workDir` fix | `microsoft/PilotSwarm` | `packages/sdk/src/workflow/runner.ts:478-486,672-676` |
| Symlink temp-dir regression tests | `microsoft/PilotSwarm` | `packages/sdk/test/unit/workflow-script-symlink-tmpdir.test.mjs:1-177` |
| Design spec | `microsoft/PilotSwarm` | `docs/botdocs/issue-348/design-spec.md` |
| Implementation spec | `microsoft/PilotSwarm` | `docs/botdocs/issue-348/impl-spec.md` |
| Test spec | `microsoft/PilotSwarm` | `docs/botdocs/issue-348/test-spec.md` |
