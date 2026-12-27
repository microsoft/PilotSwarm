# Batch 4 (`batch4-2026-12`): eight pull requests and portal fixes

| Item | Value |
| --- | --- |
| Repository | `microsoft/PilotSwarm` |
| Combined branch | `waldemort/batch4-2026-12` |
| Base (`origin/main`) | `d5de5c7d2763124c9200671f423799a5fa5b5b9f` |
| Prepared chain commit | `9966a4d168941942d8255f7dcc011a95d68db647` |
| Signed pull requests | 8, merged in order: `#537`, `#604`, `#591`, `#612`, `#586`, `#602`, `#596`, `#603` |
| Test stability fixes | 2 (`workflow-sweeper-recover.test.js`, `workflow-parent-notification.test.js`) |
| Portal loading fixes | 11 commits (six product files, four new test files, four test fixes, changelog) |
| Database migrations | 1 additive migration: `0113` (from `#586` / `#580`) |
| Session and Workflow runtimes | Session orchestration `1.0.89` (in place); Workflow controller `1.4.0` (`1.3.0` frozen) |
| Excluded pull requests | None |
| Owner | `@affandar` |

This batch combines eight signed pull requests, two test fixes, and eleven portal loading fixes on `origin/main`.
The eight pull requests ship byte-for-byte as signed, with only document and formal-model additions on top of `9966a4d16`.
All targeted builds, unit suites, local PostgreSQL 16 tests, real-model tests, Playwright browser specs, and directed TLC checks passed on this head.

## Glossary

| Term | Meaning |
| --- | --- |
| Pending strip | The portal bar that shows sent prompts awaiting transcript confirmation. |
| Readmission | An audited step that retries a paused Workflow step after a tool contract change. |
| Scripted model | A local deterministic model stand-in used by tests that do not check a real model. |
| Real-model step | A separate test phase that runs live-model files two at a time behind a rate-limit gateway. |

## Included pull requests

Pull requests `#604`, `#612`, and `#596` have no folder under `docs/botdocs`.
Their rows link directly to their pull requests.

| Issue | Title | PR | Documents | What went wrong and what the fix does |
| --- | --- | --- | --- | --- |
| Fixes `#533` | Single-child lookups and bounded child reads | `#537` | [design](../issue-533/design-spec.md), [impl](../issue-533/impl-spec.md), [test](../issue-533/test-spec.md), [report](../issue-533/implementation-report.md) | Parallel child tools scanned every catalog session and drained the worker pool. The fix resolves single children directly, caps concurrent reads at eight, and shares active loads. |
| None | Creating a session needs one database connection, not two | `#604` | [PR `#604`](https://github.com/microsoft/PilotSwarm/pull/604) | Concurrent session creations without a creation config deadlocked a small pool after 10 seconds. The fix checks the schema column before taking a transaction connection. |
| Fixes `#590` | Portal keeps a sent prompt on screen until the transcript shows it | `#591` | [design](../issue-590/design-spec.md), [impl](../issue-590/impl-spec.md), [test](../issue-590/test-spec.md), [report](../issue-590/implementation-report.md) | Sent prompts vanished during stream stalls, older history loads, reconnects, or reloads. The fix keeps waiting prompts visible and saves them in tab storage until confirmed. |
| Issue `#606` | Portal keeps the workspace open while renewing Entra sign-in | `#612` | [PR `#612`](https://github.com/microsoft/PilotSwarm/pull/612) | A failed or slow token renewal sent tokenless requests and closed the open workspace. The fix shares one quiet renewal per tab, retries once, and keeps the workspace open. |
| Issue `#580` | Workflows pause on incompatible tool changes and support audited readmission | `#586` | [design](../issue-580/design-spec.md), [impl](../issue-580/impl-spec.md), [test](../issue-580/test-spec.md), [report](../issue-580/implementation-report.md) | Harmless tool edits stopped Workflows, and breaking edits routed steps to failure or lost work. The fix allows compatible edits, pauses on incompatible calls, and supports audited retry. |
| Fixes `#594` | A session that was told to end always ends | `#602` | [design](../issue-594/design-spec.md), [impl](../issue-594/impl-spec.md), [test](../issue-594/test-spec.md), [report](../issue-594/implementation-report.md) | Ending a session with busy sub-agents stalled on new messages or failed at 60 seconds. The fix blocks new turns, reports dropped arriving messages, and finishes cleanly at 60 seconds. |
| Part of `#595` | Fix 13 local tests broken by durable signals (by `@andrewkcchung`) | `#596` | [PR `#596`](https://github.com/microsoft/PilotSwarm/pull/596) | Thirteen local tests failed on `main` after durable signals changed fake state and activity names. The fix updates those five test files with no product code change. |
| Part of `#597` | Make local test runs fail only when the change under test is wrong | `#603` | [design](../issue-597/design-spec.md), [impl](../issue-597/impl-spec.md), [test](../issue-597/test-spec.md), [report](../issue-597/implementation-report.md) | Random test failures came from needless live calls, shared rate limits, and loose timing. The fix moves non-model tests to a scripted model and isolates real-model files two at a time. |

## Additions on top of the signed pull requests

Besides the eight signed merges, the batch carries two test fixes, eleven portal loading commits, and document/model updates.
No other product code was changed.

| Commit(s) | Scope | What changed |
| --- | --- | --- |
| `5998a4e10` | `workflow-sweeper-recover.test.js` | Waits for the recovered run controller to finish before cleaning up the session. |
| `adda10a30` | `workflow-parent-notification.test.js` | Waits for the published error status before sending the next user message. |
| `1223598a2` | Phone toolbar tap while loading | Keeps the button frame mounted so a tap is not lost when a dot appears. |
| `d99f0c25c` | Phone pane opened before first session | Treats the first loaded session as initial load, not a session switch that closes panes. |
| `5ab86fbcf` | Desktop column opened before first session | Keeps a column toggled before the first session active when that session loads. |
| `6b9a0c611` | Back right after a session click | Records the pending click before handling Back so navigation steps back one session. |
| `b6b220ed4` | Focus after a package action | Retries focus handoff for up to 120 frames when the pressed button leaves late. |
| `a8b56e5eb` | Narrow Workflow header for another day | Switches header text to a grid layout so dates from another day shrink instead of overflowing. |
| `31c31dd8f` | Changelog entry | Documents the phone toolbar and pane fixes while a page still loads. |
| `67b1a93b1`..`9966a4d16` | Four browser test fixes + new tests | Fixes timing and timezone sensitivity in `motd`, `workflow-tab`, `workspace-pane`, and `workflow-rerun` without changing expectations. |
| Post-`9966a4d16` commit | Docs and formal models only | Applies audit doc fixes (`#533`, `#580`, `#594`, `#597`, API README), extends `WfExecShare` and `WfGraph`, updates `CHANGELOG.md`, and adds this README. |

## Session orchestration and Workflow controller files touched

Another release copied session orchestration `1.0.89` and Workflow controller `1.4.0` (`1.3.0` frozen).
Only the prepared chain commits touched those files; no post-`9966a4d16` commit modified any of them.

| Runtime | Source PR | Files changed relative to `origin/main` |
| --- | --- | --- |
| Session orchestration `1.0.89` | PR `#602` (`#594`) | `packages/sdk/src/orchestration/queue.ts`, `runtime.ts`, `turn.ts` |
| Workflow controller `1.4.0` | PR `#586` (`#580`) | `packages/sdk/src/workflow/controller-features.ts`, `controller-registry.ts`, `controller-version.ts`, `controller/index.ts`, `controller/runtime.ts` |
| Frozen controller `1.3.0` | PR `#586` (`#580`) | `packages/sdk/src/workflow/controller_1_3_0/index.ts` (identical to `origin/main` `controller/index.ts`), `controller_1_3_0/runtime.ts` (pins `"1.3.0"`) |

## Known gaps and rollout notes

The owner accepted the gaps below for this batch on 27 December 2026 so the eight pull requests ship as signed.

| Issue | Gap or rollout note | Tracking |
| --- | --- | --- |
| `#580` | Rollout: upgrade all workers to this code before changing a tool incompatibly or readmitting a Workflow. Re-running a Workflow after readmission is refused. | Rollout requirement and known gap |
| `#580` | Repeated keyed Start after readmission returns `OPERATION_CONFLICT` instead of the original receipt. | Accepted by the owner for this batch; a follow-up issue tracks this. |
| `#580` | Agent step: a failed pause write before commit, a lost reply, or a replaced worker loses the tool refusal, so the step can finish normally. | Accepted by the owner for this batch; a follow-up issue tracks this. |
| `#580` | Script step: a failed or timed-out executor cleanup turns the tool refusal into `execution_failed`. | Accepted by the owner for this batch; a follow-up issue tracks this. |
| `#580` | A newly added optional property can narrow an open input contract while schema comparison still reports compatible. | Accepted by the owner for this batch; a follow-up issue tracks this. |
| `#580` | A `tools_changed` notice whose delivery failed can remain unsent after readmission, and nothing delivers it after the run ends. | Accepted by the owner for this batch; a follow-up issue tracks this. |
| `#580` | A tool refusal overwrites an earlier manual pause, and readmission returns the run to `running`. | Accepted by the owner for this batch; a follow-up issue tracks this. |
| `#580` | `WfAgent` does not model an agent tool refusal racing child completion. | Accepted by the owner for this batch; a follow-up issue tracks this. |
| `#606` | A prompt sent while interactive sign-in is needed or quiet renewal fails is lost (same as `main`, though the workspace stays open). | Accepted by the owner for this batch; a follow-up issue tracks this. |
| `#606` | `packages/sdk/api/index.d.ts` still omits the optional arguments passed to `getAccessToken` and `onUnauthorized`; zero-argument callbacks stay valid. | Accepted by the owner for this batch; a follow-up issue tracks this. |
| `#606` | Automated tests use a fake Entra client; a live Entra sign-in was not exercised. | Test coverage limit |
| `#594` | Messages queued before the end command or right behind the last sub-agent report are not reported. Messages still waiting at the 60-second limit are not reported either. | Accepted by the owner for this batch; a follow-up issue tracks this. |
| `#590` | Five known defects remain in its [implementation report](../issue-590/implementation-report.md). Not checked on a real phone or deployed portal. | Documented in issue `#590` |

## Rules relaxed

Only the items listed below relax the batch rules.
Every other existing test, migration, orchestration version, and public surface follows the strict rules.

| Issue | Rule relaxed | Exactly what was touched |
| --- | --- | --- |
| `#533` (`#537`) | None | No rule relaxed. |
| PR `#604` | None | No rule relaxed. |
| `#590` (`#591`) | None | No rule relaxed. |
| `#606` (`#612`) | None | Adds cases to `packages/sdk/api/test/api-client.test.mjs` with zero deleted lines. |
| `#580` (`#586`) | Additive migration, controller version, existing tests | Adds migration `0113` and controller `1.4.0` (`1.3.0` frozen). Updates the exact test and fixture files listed in [issue-580 impl-spec](../issue-580/impl-spec.md). |
| `#594` (`#602`) | One test edit, in-place `1.0.89`, documented limits | Updates one test in `child-update-batching.test.js` (`fails` to `completes` at 60s). Edits `1.0.89` in place because no release tag holds it. |
| `#595` (`#596`, `@andrewkcchung`) | Existing test edits | Tests only. Updates 13 expectations across `bound-agent-backfill`, `model-selection`, `orchestration-composition-rebuild`, `orchestration-workspace-compat`, and `portal-artifacts-binary`. |
| `#597` (`#603`) | Existing test edits | Tests, helpers, `run-tests.sh`, Vitest config, and contributor guide only. Includes one mechanical edit outside the three approvals: `scripts/eval-model-failure-rates.mjs` changes one report label (`TEST_CLAUDE_MODEL` to `TEST_SECOND_MODEL`). |
| Coordinator fixes | Two existing test fixes | Adds a wait in `workflow-sweeper-recover.test.js` and passes `client` plus a status wait in `workflow-parent-notification.test.js`. No expectation changes. |
| Portal loading fixes | Four browser test fixes | Adjusts timezone or waits in `motd.spec.mjs`, `workflow-tab.spec.mjs`, `workspace-pane.spec.mjs`, and `workflow-rerun.spec.mjs` (plus a default parameter and header test). No expectation changes. |
| Audit doc/model fixes | Docs and models only | Updates docs for `#533`, `#580`, `#594`, `#597`, `packages/sdk/api/README.md`, and `WfExecShare` / `WfGraph` under `docs/formal/workflow/orchestration`. Zero product code changed. |

## Formal models

All three touched formal packets passed `check-packet.sh` with matching `SHA256SUMS`.
Exhaustive TLC matched every case expectation on the final head.

| Packet | Touched module(s) | Packet check | Directed cases run | Result |
| --- | --- | --- | --- | --- |
| `docs/formal/session-orchestration` | `OwnedRetry` (`#594`) | 388 cases, `SHA256SUMS` OK | 59 / 59 (includes 24 new) | All matched (`PASS`, `safety`, `liveness`) |
| `docs/formal/workflow/handoff` | `ControllerHandoff` (`#580`) | 37 cases, `SHA256SUMS` OK | 37 / 37 (includes 7 new `ch4`) | All matched (`PASS`, `VIOLATION`) |
| `docs/formal/workflow/orchestration` | `WfPaused`, `WfToolReadmission`, `WfGraph`, `WfExecShare` (`#580`) | 326 cases, `SHA256SUMS` OK | 32 / 32 `tools` batch (1 + 19 + 6 + 6) plus 6 / 6 existing `WfGraph`/`WfExecShare` spot-check | All matched (`PASS`, `safety`) |

Annotation verification across all modified `packages/` files checked 132 existing `TLA+:` comments with 0 errors.
Four product-file annotations for the extended `WfExecShare` and `WfGraph` actions were intentionally omitted to keep product code untouched (`session-manager.ts` drain/release/shutdown and `workflow/controller/index.ts` `retryTools`).

## Command checks and targeted tests

Every check below ran on this batch head (prepared code `9966a4d16` plus the document and formal-model commit).

| Check | Result | Detail |
| --- | --- | --- |
| Release tags vs orchestration `1.0.89` | Passed | Newest tag `v0.8.27` holds `1.0.88`. Zero `v*` tags hold `1.0.89`. |
| Workflow controller `1.3.0` freeze | Passed | `controller_1_3_0/index.ts` matches `origin/main` `controller/index.ts`; `runtime.ts` pins `"1.3.0"`. |
| Real-model file list | Passed | All 54 files in `packages/sdk/test/real-model-files.json` exist; every new real-model test is listed. |
| Build, lint, and privacy check | Passed | `npm run build`, `npm run lint`, and `node scripts/check-repository-privacy.mjs` (0 findings). |
| Startup bundle budget (`bundle-lazy-split.test.mjs`) | Passed | Eager JavaScript is 1,846,355 raw bytes (3,645 bytes below the 1,850,000-byte limit). |
| Portal sign-in (`portal-sign-in.test.mjs`) | Passed | 23 passed, 0 failed. |
| SDK API and unit suites | Passed | `test:api`: 80 passed. `test:unit`: 3,606 passed, 0 failed, 1 skipped (Windows-only). |
| App UI, Web, MCP, and deploy scripts | Passed | `test:ui`: 2,234 passed. `test:web`: 380 passed, 22 skipped. `test:mcp`: 4 passed. `test:deploy-scripts`: 405 passed, 43 skipped. |
| Targeted non-real-model PG16 tests | Passed | 49 files, 1,043 passed, 0 failed. |
| Targeted real-model PG16 tests | Passed | 6 files (`model-selection`, `bound-agent-backfill`, `model-catalog-truth`, `runtime-paths-real-model`, `webapi-e2e`, `workflow-notice-empty-answer-real-model`), 55 passed, 0 failed. |
| Targeted Playwright browser tests (`TZ=UTC`) | Passed | 14 specs covering `#590`, `#597`, and all 11 portal loading commits: 527 passed, 0 failed, 1 skipped. |

## Excluded pull requests

None. All eight pull requests merged without conflicts and remain in the batch.

## Issues not included

| Issue | Reason |
| --- | --- |
| `#584` (PR `#589`) | Owner decision on 27 December 2026: follows after this batch is merged and released, together with `#610`. |
| `#610` | Complete design for kept agent steps built on top of PR `#589`. Follows after this batch is merged and released. |
| `#601` | Per-pane themes. Not started and not part of this batch. |
