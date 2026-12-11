# Issue 433 Implementation Report: Workflow Memory-Loss Fence for Foreign Cancelled Winners

- **Status:** Ready to Merge
- **Issue:** [microsoft/PilotSwarm#433](https://github.com/microsoft/PilotSwarm/issues/433)
- **Branch:** `waldemort/issue-433-the-workflow-memory-loss-fence-skips-a-f`
- **Base SHA:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

This change updates the Workflow memory-loss fence in `packages/sdk/src/session-proxy.ts` so a decided visit ending with `foreign_cancelled_winner` records `session_lost`. Same-turnKey adoptions of real results, undecided visits, and visits decided by the older committed attempt stay silent. All `121` targeted tests, the monorepo build, and the repository privacy check pass.

## What Changed and Why

An older worker build (`v0.8.20` or `v0.8.21`) can lose its lock outside a drain and commit a cancelled attempt under `turnKey`. A newer build running the retry then receives `alreadyCommitted: true`, `published: false`, and `unpublishedReason: "foreign_cancelled_winner"`. Previously, the memory-loss fence required `!committed.alreadyCommitted`, so it skipped recording memory loss. Because the newer build returns its own non-cancelled result without retrying, the next cycle was never told that this attempt's conversation was lost.

| File | Change | Reason |
|---|---|---|
| `packages/sdk/src/session-proxy.ts` | Allow `foreignCancelledWinner` through the unpublished check in the memory-loss fence and map it to `"session_lost"`. | Record `session_lost` for both direct and inherited prompts whenever this attempt decided the visit and lost the snapshot commit to an older build's cancelled winner. |
| `packages/sdk/test/local/workflow-memory-loss-foreign-cancelled.test.js` | Add `5` local TDD regression tests using `registerActivities`, `FilesystemSessionStore`, and `SqliteProvider.inMemory()`. | Verify direct and inherited decided visits record one `session_lost`, while real same-turnKey adoptions, racer-decided visits, and undecided visits record none. |
| `docs/botdocs/issue-433/*.md` | Add `design-spec.md`, `impl-spec.md`, `test-spec.md`, and `implementation-report.md`. | Document the problem, chosen design, review history, and verification evidence. |

## Deviations from the Specs

None. Round 1 initially included an extra best-effort `readNodeStateAfterWriters` check (`decidedByRacer`). Following Round 1 review feedback, that check was removed and `design-spec.md`, `impl-spec.md`, and `test-spec.md` were updated to match the final code.

## Tests Run

All commands ran inside `/workspace/tasks/pilotswarm-issue-433` on `pse-devws4-builder-0` under Node `24.22.1` with ambient `PG*` and `AZURE_*` variables unset.

| Phase | Command | Result | Counts |
|---|---|---|---|
| Baseline | `npx --workspace=pilotswarm-sdk vitest run test/local/workflow-simplified-turn-fence.test.js test/local/turn-control-run-turn.test.js test/local/turn-lifecycle.test.js` | Passed | `3` files, `116` passed, `0` failed |
| TDD RED (before fix) | `npx --workspace=pilotswarm-sdk vitest run test/local/workflow-memory-loss-foreign-cancelled.test.js` | Expected RED | `1` file, `2` passed, `3` failed (before Round 1 review; `2` decided-this-turn cases fail against `origin/main`) |
| Round 1 GREEN | `npm run build` | Passed | All workspace packages built cleanly |
| Round 1 GREEN | `npx --workspace=pilotswarm-sdk vitest run test/local/workflow-memory-loss-foreign-cancelled.test.js test/local/workflow-simplified-turn-fence.test.js test/local/turn-control-run-turn.test.js test/local/turn-lifecycle.test.js` | Passed | `4` files, `121` passed, `0` failed |
| Round 2 GREEN (post-fix) | `npm run build` | Passed | All workspace packages built cleanly |
| Round 2 GREEN (post-fix) | `npx --workspace=pilotswarm-sdk vitest run test/local/workflow-memory-loss-foreign-cancelled.test.js test/local/workflow-simplified-turn-fence.test.js test/local/turn-control-run-turn.test.js test/local/turn-lifecycle.test.js` | Passed | `4` files, `121` passed, `0` failed |
| Final publish check (merged head) | `npm run build` | Passed | All workspace packages built cleanly |
| Final publish check (merged head) | `npx --workspace=pilotswarm-sdk vitest run test/local/workflow-memory-loss-foreign-cancelled.test.js test/local/workflow-simplified-turn-fence.test.js test/local/turn-control-run-turn.test.js test/local/turn-lifecycle.test.js` | Passed | `4` files, `121` passed, `0` failed (`5` new + `21` + `64` + `31`) |
| Privacy check | `node scripts/check-repository-privacy.mjs` | Passed | `3223` indexed files, `0` findings |
| Spec style lint | `node /ws/shared/skills/blackfinger-writing/scripts/check-spec-style.mjs docs/botdocs/issue-433/*.md` | Passed | `4` files, `0` findings |

## Review Rounds

| Round | Verdict | Findings and Disposition |
|---|---|---|
| Round 1 (`7de3dcfd`) | `changes_required` | **1. Blocker (`session-proxy.ts`):** `decidedByRacer` recorded a false `session_lost` when the older build's committed attempt decided the visit (whose conversation is already stored). **Fixed:** removed `decidedByRacer` and its `readNodeStateAfterWriters` read; restored the original decided-by-this-attempt guard.<br>**2. Important (`workflow-memory-loss-foreign-cancelled.test.js`):** Test 3 asserted the false-notice behavior. **Fixed:** reversed Test 3 to assert `fence.lost` is `[]` when the older committed attempt decided the visit.<br>**3. Important (`design-spec.md`):** Racer read rationale was inaccurate. **Fixed:** updated `design-spec.md`, `impl-spec.md`, and `test-spec.md` to match.<br>**4. Minor (`impl-spec.md`):** `WORKFLOW_VISIT_READ_LOCK_MS` anchor pointed to a use. **Fixed:** removed the obsolete row.<br>**5. Minor (test file structure):** Repeated harness in a new file. **Kept:** standalone file avoids touching existing tests or helpers and wires `SqliteProvider.inMemory()`.<br>**6. Minor (adoption guard):** Same-turnKey adoption test passes before and after the guard change. **Kept:** explicitly requested regression guard in issue `#433`. |
| Round 2 (`d30f198c`) | `approved` | `0` findings. Reviewer confirmed all Round 1 blockers and important items were fixed, specs match the code, and compatibility is clean. |

## Compatibility

No existing test file, assertion, fixture, snapshot, or test helper was edited or deleted. No existing SDK export, Web route, MCP tool, agent tool, CLI flag, or environment variable changed. No event type, payload field, stored state, SQL migration, or orchestration version changed. `CHANGELOG.md` was not edited.

Verification commands run against `origin/main...HEAD`:

```bash
git --no-pager diff --stat origin/main...HEAD
git --no-pager diff --name-status origin/main...HEAD -- packages/sdk/test
```

Observed results:
- `git diff --stat origin/main...HEAD` lists only `packages/sdk/src/session-proxy.ts` (modified), `packages/sdk/test/local/workflow-memory-loss-foreign-cancelled.test.js` (added), and `docs/botdocs/issue-433/*.md` (added).
- `git diff --name-status origin/main...HEAD -- packages/sdk/test` shows only `A packages/sdk/test/local/workflow-memory-loss-foreign-cancelled.test.js` (zero modified or deleted test files).

## Changelog entry

- **Fixed:** Workflow memory-loss fence now records `session_lost` when a decided continued-session visit ends with a `foreign_cancelled_winner` commit instead of skipping it (`#433`).

## Follow-ups

None.
