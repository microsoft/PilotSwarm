# Implementation Report: A Refused Resume Keeps the Stored Snapshot

Issue 520. Design: [design-spec.md](design-spec.md). Steps: [impl-spec.md](impl-spec.md). Tests: [test-spec.md](test-spec.md).

Status: **IMPLEMENTED** (2026-12-13 PST). Approved in the second review round. Stacked on PR 514, branch `waldemort/issue-507-turn-consistency-model`, commit `43f1fe2d1`. Main is `e72cfe00e`.

## Summary

A refused resume no longer ends in a lossy replay over an intact stored snapshot. The attempt fails with the snapshot kept, and the orchestration retries the turn.

The open of a first turn deletes nothing in the store. A real first turn still removes the snapshot of an earlier use of its session id, by a delete with three conditions.

## What Changed and Why

| Area | Change | Why |
|---|---|---|
| `runTurn` activity, after a refused resume | The lossy replay starts only when the store recovery answered "nothing stored". A failed recovery or a failed second open fails the attempt. | The replay runs on an empty conversation. It is safe only when nothing is stored. |
| Session manager, open at turn index 0 | The reset no longer deletes the stored snapshot. The explicit reset still does. | That delete had no condition. It removed a save that another attempt of the same turn had made. |
| `runTurn` activity, before the open of a first turn | The first-turn discard. It deletes the snapshot that the attempt's start found, under three conditions. | The old delete also removed the snapshot of an earlier use of a session id. Nothing else removes it. |
| Snapshot stores | New optional method `discardSnapshot`: delete only on a match of version and turn key, in one step. | The discard must never delete a save that landed after the attempt's start. |
| Error of a failed second open | The text holds no version number. The error keeps its cause. Three typed errors pass through unwrapped. | The orchestration reads the word `401` as a credential failure. The activity handles three error types by type. |
| Formal model | The two proposed fixes are mode flags of the code now. New constant, action and check for a reused session id. | The owner asked that the model follows the fixed code and that all cases run again. |

## Deviations From the Specs

| Spec at the first visit | What was built | Reason |
|---|---|---|
| Two rules: the guard and the reset | Three rules: the guard, the reset and the first-turn discard | Review round 1 found that the reset rule alone let a reused session id resume the earlier conversation. |
| The error text names the stored version | The error text holds no number | Review round 1: at version 401 the orchestration did not retry. |
| Three product files with comment changes only | The two stores and the snapshot contract get the conditional delete | The first-turn discard needs it. |
| The discard reads the folder's marker (first design of round 2) | The attempt's start records what it found on the lifecycle context | A clean folder with an older marker beside an old-format snapshot would not be discarded. |
| The discard has two conditions (first design of round 2) | A third condition reads the session's row | TLC found that a stale first attempt deleted a later turn's save. |

## Tests Run

All commands ran on the builder pod `pse-devws2-builder-0`, in `/workspace/tasks/pilotswarm-issue-520`, on the published head. `git merge origin/main` reported that the branch was up to date: main is the parent of the base commit.

| Command | Result |
|---|---|
| `npm run lint --workspace=packages/sdk` and `npm run build --workspace=packages/sdk` | Passed |
| `vitest run test/local/refused-resume-keeps-snapshot.test.js test/local/turn-consistency-findings.test.js` | 28 passed, 0 failed, 2 expected failures (the promise tests of F1 and F3) |
| `vitest run` on `turn-control-run-turn`, `session-proxy-events`, `runtime-metrics-wiring`, `turn-lifecycle`, `orchestration-composition-rebuild`, `snapshot-protocol-fs` | 166 passed, 0 failed |
| `node --test` on the three unit files of the test spec | Passed, exit code 0 |
| `vitest run test/local/workflow-parent-context.test.js`, with the local PostgreSQL 16 | 6 passed, 0 failed |
| `vitest run test/local/multi-worker.test.js -t "Turn 0 Resets Stale Stored Session\|Turn 1\+ Uses Lossy Replay Without Stored Session"`, live worker | 2 passed, 0 failed, 4 skipped by the filter |
| `vitest run test/local/session-failures.test.js -t "recovers missing resumable-state sessions via lossy replay"`, live worker | 1 passed, 0 failed, 3 skipped by the filter |
| `vitest run test/local/snapshot-protocol-blob.test.js` | Not run: 1 skipped. The pod has no Azure storage account. |
| `node scripts/check-repository-privacy.mjs` | 0 findings |
| `./check-packet.sh`, `./run-tlc.sh`, `python3 check-annotations.py --lines` | 211 cases, 211 as expected, 0 timeouts. 119 comments, 0 differences. |
| Spec style linter on the four documents | 0 findings |

| RED evidence for the new test file (22 tests) | Failed | Passed |
|---|---|---|
| Sources of the base `43f1fe2d1` | 19 | 3 controls |
| Sources of the round-1 head `b4f016db0` | 14 | 8 |
| Published head | 0 | 22 |

The 211 model cases split into 65 that pass and 146 that end in their expected violation. Every `find.f2-*` and `find.f11-*` case passes. Each `old.520-*` twin still shows its violation on the old code.

## Review Rounds

| Round | Verdict | Finding | What was done |
|---|---|---|---|
| 1 | Changes required | Blocker: a reused session id can resume the previous session's conversation | Fixed: the first-turn discard, a trace in the design spec, tests D1 to D6 and model cases for a reused id |
| 1 | | Important: at stored version 401 the new error reads as a credential failure | Fixed: no version in the text; test R6 passes the text through both classifiers |
| 1 | | Important: the warm call site of the reset rule has no test | Fixed: test W1, confirmed by a mutation check |
| 1 | | Minor: the summary says more than the change does | Fixed |
| 1 | | Minor: the wrapped error drops its cause and type | Fixed: the cause is kept; three typed errors pass through; test R7 |
| 2 | Approved | Important: the blob store's conditional delete has not run against Azure Blob Storage | A discard case was added to the shared conformance helper, with added lines only. It passes on the filesystem store. The Azure run is a follow-up: the pod has no storage account. |
| 2 | | Minor: on the discard path the open's reset is skipped, and the spec says otherwise | The two sentences of the design spec are corrected, and a risk row names it |
| 2 | | Minor: the row is read even when the found snapshot is this turn's own save | Not changed after the approval. Follow-up. |
| 2 | | Minor: a cancelled attempt still runs the discard | Not changed. The reviewer marked it as not required. Follow-up. |

The change after the approval is small. It adds one test case to a helper and corrects sentences in two documents. No product code changed after the reviewed head.

## Compatibility

No existing surface changed: no SDK export, route, tool, flag, setting, event type, stored field, migration or orchestration code. The additions are an optional store method, an optional field on the lifecycle context and two helper functions.

### Rules Relaxed for This Change

| Rule | Why the fix needs it | What it touched | Approval |
|---|---|---|---|
| `existing-test-edit` | PR 514 wrote the promise tests of F2 and F11 with `it.fails`. They fail once the promise holds. | File `packages/sdk/test/local/turn-consistency-findings.test.js`, two tests. Each changes from `it.fails(` to `it(`. The assertions do not change. The file's header comment gains two lines. | Affan Dar, 2026-12-12 21:50 PST, for issue 520 only |

Every edited line of an existing test:

```diff
+ * Issue 520 fixed findings F2 and F11 (a first-turn open keeps the stored snapshot; no lossy replay over a stored
+ * snapshot). Their promise tests are ordinary `it` tests now; F1 and F3 are still written with `it.fails`.
-    it.fails("promise P1: the turn that was reported as saved is still in the store", () => {
+    it("promise P1: the turn that was reported as saved is still in the store", () => {
         expect(seen.storedVersion).toBe(1);
-    it.fails("promise P1: the saved turn 1 is still in the store after turn 2", () => {
+    it("promise P1: the saved turn 1 is still in the store after turn 2", () => {
         expect(seen.turn1RunsInStore).toBe(1);
```

| Check | Command | Result |
|---|---|---|
| Test files that differ from the base of this change | `git diff --stat 43f1fe2d1..HEAD -- packages/sdk/test` | Three files: the new test file, the file above, and the conformance helper with added lines only |
| Lines of the edited existing test | `git diff 43f1fe2d1..HEAD -- packages/sdk/test/local/turn-consistency-findings.test.js` | The six changed lines above |
| The same against main | `git diff --stat origin/main...HEAD -- packages/sdk/test` and `git diff origin/main...HEAD -- packages/sdk/test` | They also list the tests that PR 514 added, because this change is stacked on it |

No other existing test, fixture, snapshot or helper behavior is edited or deleted. `CHANGELOG.md` is not edited.

## Changelog entry

```markdown
### Fixed

- A refused resume no longer ends in a lossy replay that deletes the session's stored snapshot. When the Copilot SDK
  refuses to resume a session and the snapshot store still holds its snapshot, the turn's attempt now fails with the
  snapshot kept, and the orchestration retries it (3 attempts, then state `error`). The lossy replay runs only when
  nothing is stored. (#520)
- The open of a session's first turn no longer deletes the stored snapshot without a condition. A first turn discards
  only the snapshot that its own start found, when that is not a save of the same turn, no later turn has started and
  the store still holds exactly it. A stale first attempt can no longer delete the snapshot that the retry saved. (#520)
```

## Follow-ups

| Follow-up | Why |
|---|---|
| Run `npm run test:local:snapshot-blob` where an Azure storage account exists | The blob store's conditional delete is the production path. It ran only against a fake container that enforces `If-Match`. |
| Check the found snapshot's key before the row read of the first-turn discard | A failed row read fails an attempt that had nothing to discard. The model has no such step. |
| Skip the first-turn discard in an attempt that knows it lost its lock | It narrows finding F18. |
| Finding F16: a first prompt that saved and then gave up unheard | The next prompt drops that save. The model's proposed fix `giveup-index` closes it. |
| Finding F17: a clean folder that a crashed restore left is trusted on a reused session id | The trust decision with nothing stored cannot tell that folder from this session's own. |
| Finding F18: a stale first attempt after a key change at the same turn index | Its discard deletes the saved turn. Before this change its reset deleted it at any moment. |
| A stored snapshot that the SDK refuses on every worker | Every prompt ends in state `error` after 3 attempts, with the snapshot kept. No path starts the session fresh by itself. |
| The explicit reset of the corrupted-transcript recovery | It still deletes the stored snapshot with no condition. |
| An attempt of the earlier use that goes on after a system-session restart | The restart resets the row's turn high mark, so that attempt's discard cannot see that it is stale. |

## Source References

| Claim | Where |
|---|---|
| The guard and the first-turn discard | `packages/sdk/src/session-proxy.ts`, the `runTurn` activity |
| The reset rule | `packages/sdk/src/session-manager.ts`, `_resetSessionState` and `getOrCreate` |
| The discard helpers and the recorded finding | `packages/sdk/src/session-lifecycle.ts` |
| The conditional delete | `packages/sdk/src/snapshot-protocol.ts`, `packages/sdk/src/blob-store.ts`, `packages/sdk/src/session-store.ts` |
| The new tests | `packages/sdk/test/local/refused-resume-keeps-snapshot.test.js`, `packages/sdk/test/helpers/snapshot-conformance.js` |
| The model, its cases and its code map | `docs/formal/session-consistency/`, `CORRESPONDENCE-9c9f6f01.md` |
