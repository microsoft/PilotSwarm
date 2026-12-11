# Implementation Report: Issue 387 Multi-Worker Lost Activity Lock Test

**Repo:** `microsoft/PilotSwarm`. **Base:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378`. **Branch:** `waldemort/issue-387-test-a-lost-activity-lock-with-two-real`. **Issue:** [#387](https://github.com/microsoft/PilotSwarm/issues/387).

This report documents the test-only change that closes issue `#387` by adding a real two-worker, real-lease-expiry lost activity lock test (`L1`) to `packages/sdk/test/local/turn-control-multi-worker.test.js`.

## What Changed and Why

PR `#382` fixed the dropped-prompt bug when a turn loses its Duroxide activity lock outside a worker drain. Previously, automated coverage exercised that path only through mocked activity tests and the `TurnCut` TLA+ model. No test ran two real forked workers with a real lease expiry where attempt A observes cancellation and exits before attempt B finishes.

| File | Change |
| --- | --- |
| `packages/sdk/test/local/turn-control-multi-worker.test.js` | Added four static imports and appended one new `describe` block containing test `L1` and helper `readCommittedTurn()` |
| `docs/botdocs/issue-387/design-spec.md` | Design specification covering the race, anchors, barriers, alternatives, and risks |
| `docs/botdocs/issue-387/impl-spec.md` | Ordered implementation steps and exact assertion sequence |
| `docs/botdocs/issue-387/test-spec.md` | Targeted test plan, sensitivity notes, and out-of-scope boundaries |
| `docs/botdocs/issue-387/implementation-report.md` | Final implementation, review, compatibility, and verification report |

Test `L1` runs three turns on one session across two real forked `PilotSwarmWorker` processes sharing one `FilesystemSessionStore` and one PostgreSQL 16 database:

1. Turn 1 commits snapshot `v1` on worker 1 so worker 2 must hydrate `v1` from the shared store.
2. Turn 2 attempt A runs a step-0 `bash` tool call (`echo a-partial-marker`) on worker 1, then blocks at step 1 and freezes under `SIGSTOP`.
3. Real Duroxide lease expiry delivers turn 2 attempt B to worker 2, where the scripted model holds attempt B at `bRelease`.
4. Worker 1 resumes under `SIGCONT` while attempt B stays held. Worker 1 logs `turn.control.cancel-observed` and a second `turn.control.activity-end` before attempt B is released.
5. Before releasing attempt B, the test asserts the store stays at `v1` and worker 1 keeps a dirty sentinel. It also verifies CMS holds `session.snapshot_unpublished` from `kill-l1-a` (`reason: "cancelled"`, `modelMemoryCommitted: false`, `baseVersion: 1`).
6. After releasing `bRelease`, the test asserts `session.wait()` returns worker 2's answer and the store commits `v2`. It also verifies hydrated `.ps-turn-commit.json` holds worker 2's completed result, and turn 3 sees worker 2's answer without worker 1's partial marker.

## Deviations from the Specs

The final implementation matches the three specifications after folding in four minor polish items from Review Round 1:

- Added dirty sentinel (`readTurnSentinel`) and `workerNodeId: "kill-l1-a"` checks to `L1`, and updated `impl-spec.md` and `test-spec.md` to match.
- Removed two redundant barriers (`bStarted` and `d.alive.delete`) and two tautological pre-release assertions (`bFinished` and the pre-release assistant message scan) flagged during review.
- Corrected the `test-spec.md` sensitivity description and line anchors in `design-spec.md` and `test-spec.md`.

## Test Commands and Results

All targeted tests ran against disposable PostgreSQL 16 (`127.0.0.1:55387`) on `pse-devws4-builder-0` with Node `24.22.1`, `PG*` and `AZURE_*` unset, and `GITHUB_TOKEN=scripted-test-unused`.

| Command | Result | Counts and Notes |
| --- | --- | --- |
| `node /ws/shared/skills/blackfinger-writing/scripts/check-spec-style.mjs docs/botdocs/issue-387/*.md` | PASS | 4 specs checked, 0 findings |
| `npm run build` | PASS | Built `pilotswarm-sdk`, `pilotswarm-horizon-store`, and `pilotswarm` web + MCP |
| `npm run lint` | PASS | `tsc --noEmit`, 0 errors |
| `node scripts/check-repository-privacy.mjs` | PASS | 3,221 indexed files, 0 findings |
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/turn-control-multi-worker.test.js` | PASS | 1 file, 3 passed, 0 failed (113.4 s; `L1` 39.1 s, worker 1 observed cancel and exited 2,204 ms after resume while worker 2 stayed held) |
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/turn-control-run-turn.test.js` | PASS | 1 file, 64 passed, 0 failed (18.6 s) |
| Sensitivity check: temporarily disabled `isCancelledResult(result)` skip in `session-lifecycle.ts`, ran `vitest run test/local/turn-control-multi-worker.test.js -t "L1:"`, then restored and rebuilt | Expected FAIL | `L1` failed on the pre-release store version check (`Expected 1 but got 2`), proving `L1` catches `#382` regressions |

## Review Rounds

### Round 1 — Approved (0 blockers, 4 minor findings)

The independent reviewer approved commit `3b647447b` with no blockers and four minor accuracy and tidiness findings. All four were fixed before publish, followed by a clean re-run of build, lint, privacy check, and both targeted test suites.

| Finding | Severity | Action Taken |
| --- | --- | --- |
| Sensitivity sentence in `test-spec.md` over-claimed that `session.wait()` fails without the skip | Minor | Fixed: documented that `foreign_cancelled_winner` keeps `session.wait()` returning B's answer while the `v1`, sentinel, unpublished-event, commit-file, and turn-3 checks fail |
| Two pre-release assertions in `L1` (`bFinished` and turn-2 assistant message scan) passed by construction | Minor | Fixed: removed both tautological assertions while keeping the log-order, `v1`, sentinel, and `snapshot_unpublished` assertions |
| Redundant `await bStarted.promise` and no-op `d.alive.delete("kill-l1-a")` | Minor | Fixed: removed both; `until(() => bEntered)` provides the barrier |
| Line anchors for `session-lifecycle.ts` and `turn-control-run-turn.test.js` were off by a few lines | Minor | Fixed: updated both line ranges in `design-spec.md` and `test-spec.md` to match `f7e250c36` |

## Compatibility

No existing test, assertion, fixture, snapshot, or test helper was edited or deleted. No product code, SDK export, API route, MCP tool, agent tool, CLI flag, config option, event payload, migration, or orchestration version changed.

Verification commands run against `origin/main`:

```bash
git diff --stat origin/main...HEAD
git diff origin/main...HEAD -- packages/sdk/test
```

Result of the test-folder diff: `packages/sdk/test/local/turn-control-multi-worker.test.js` has only added lines (`+133/-0`: four import lines and one appended `describe` block). Zero lines were modified or deleted in `packages/sdk/test/`.

## Changelog entry

- **Tests (`sdk`):** Added a multi-worker lost activity lock test (`L1` in `turn-control-multi-worker.test.js`) with two real workers and a real Duroxide lease expiry (#387). Attempt A observes cancellation and exits unpublished while attempt B is held; attempt B commits and survives into turn 3.

## Follow-ups

None. No unresolved findings remain from Review Round 1.
