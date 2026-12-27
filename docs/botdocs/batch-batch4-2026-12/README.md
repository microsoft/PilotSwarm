# Batch 4 (`batch4-2026-12`): eight pull requests and portal fixes

| Item | Value |
| --- | --- |
| Repository | `microsoft/PilotSwarm` |
| Combined branch | `waldemort/batch4-2026-12` |
| Base (`origin/main`) | `d5de5c7d2763124c9200671f423799a5fa5b5b9f` |
| Prepared chain commit | `9966a4d168941942d8255f7dcc011a95d68db647` |
| Signed pull requests | 8, merged in order: `#537`, `#604`, `#591`, `#612`, `#586`, `#602`, `#596`, `#603` |
| Test stability fixes | 2 (`workflow-sweeper-recover.test.js`, `workflow-parent-notification.test.js`) |
| Portal loading fixes | 11 commits plus audit corrections in three of their commit file sets and one label-click fix (`d678a349f`) |
| Database migrations | 1 additive migration: `0113` (from `#586` / `#580`) |
| Session and Workflow runtimes | Session orchestration `1.0.89` (in place); Workflow controller `1.4.0` (`1.3.0` frozen) |
| Excluded pull requests | None |
| Owner | `@affandar` |

This batch combines eight signed pull requests, two test fixes, and eleven portal loading fixes on `origin/main`.
The eight signed pull requests ship byte-for-byte as signed with no product code edits.
Audit rounds 2 and 3 update documents, two formal models, and three portal loading fixes in their own commit files.
Commit `d678a349f` adds a coordinator-approved follow-up to `6b9a0c611` so flushing a pending navigation gesture defers its redraw during radio-button label clicks.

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
| Fixes `#533` | Single-child lookups and bounded child reads | `#537` | [design](../issue-533/design-spec.md), [impl](../issue-533/impl-spec.md), [test](../issue-533/test-spec.md), [report](../issue-533/implementation-report.md) | Parallel child tools scanned every catalog session and drained the worker pool. The fix resolves single children directly, caps concurrent per-child reads at eight alongside a separately coalesced parent-list query, and shares active loads. |
| None | Creating a session needs one database connection, not two | `#604` | [PR `#604`](https://github.com/microsoft/PilotSwarm/pull/604) | Concurrent session creations without a creation config deadlocked a small pool after 10 seconds. The fix checks the schema column before taking a transaction connection. |
| Fixes `#590` | Portal keeps a sent prompt on screen until the transcript shows it | `#591` | [design](../issue-590/design-spec.md), [impl](../issue-590/impl-spec.md), [test](../issue-590/test-spec.md), [report](../issue-590/implementation-report.md) | Sent prompts vanished during stream stalls, older history loads, reconnects, or reloads. The fix keeps waiting prompts visible and saves them in tab storage until confirmed. |
| Issue `#606` | Portal keeps the workspace open while renewing Entra sign-in | `#612` | [PR `#612`](https://github.com/microsoft/PilotSwarm/pull/612) | A failed or slow token renewal sent tokenless requests and closed the open workspace. The fix shares one quiet renewal per tab, retries once, and keeps the workspace open. |
| Issue `#580` | Workflows pause on incompatible tool changes and support audited readmission | `#586` | [design](../issue-580/design-spec.md), [impl](../issue-580/impl-spec.md), [test](../issue-580/test-spec.md), [report](../issue-580/implementation-report.md) | Harmless tool edits stopped Workflows, and breaking edits routed steps to failure or lost work. The fix allows compatible edits, pauses on incompatible calls, and supports audited retry. |
| Fixes `#594` | A session that was told to end always ends | `#602` | [design](../issue-594/design-spec.md), [impl](../issue-594/impl-spec.md), [test](../issue-594/test-spec.md), [report](../issue-594/implementation-report.md) | Ending a session with busy sub-agents stalled on new messages or failed after the 60-second child wait. After reading the command, the fix blocks new turns, caps waiting on busy children at 60 seconds, and notifies messages it reads and drops. |
| Part of `#595` | Fix 13 local tests broken by durable signals (by `@andrewkcchung`) | `#596` | [PR `#596`](https://github.com/microsoft/PilotSwarm/pull/596) | Thirteen local tests failed on `main` after durable signals changed fake state and activity names. The fix updates those five test files with no product code change. |
| Part of `#597` | Make local test runs fail only when the change under test is wrong | `#603` | [design](../issue-597/design-spec.md), [impl](../issue-597/impl-spec.md), [test](../issue-597/test-spec.md), [report](../issue-597/implementation-report.md) | Random test failures came from needless live calls, shared rate limits, and loose timing. The fix moves non-model tests to a scripted model and isolates real-model files two at a time. |

## Additions on top of the signed pull requests

Besides the eight signed merges, the batch carries two test fixes, eleven portal loading commits, and audit updates.
No product code of any signed pull request was changed.

| Commit(s) | Scope | What changed |
| --- | --- | --- |
| `5998a4e10` | `workflow-sweeper-recover.test.js` | Waits for the recovered run controller to finish before cleaning up the session. |
| `adda10a30` | `workflow-parent-notification.test.js` | Waits for the published error status before sending the next user message. |
| `1223598a2` | Phone toolbar tap while loading | Keeps the button frame mounted so a tap is not lost when a dot appears. |
| `d99f0c25c` | Phone pane opened before first session | Treats the first loaded session as initial load, not a session switch that closes panes. |
| `5ab86fbcf` + audit fix | Desktop column opened before first session | Keeps a partial override until the profile arrives so untouched stored columns and widths survive. |
| `6b9a0c611` + `350c7089a` + `d678a349f` | Back right after a session click | Records a pending gesture before replacing it so shortcut and toolbar Back step back one session. Defers redraw during that flush so radio-button label clicks keep working. |
| `b6b220ed4` + audit fix | Focus after a package action | Captures the initiating control before awaiting and completes focus handoff on the committed removal render. |
| `a8b56e5eb` | Narrow Workflow header for another day | Switches header text to a grid layout so dates from another day shrink instead of overflowing. |
| `31c31dd8f` + audit fix | Changelog entry | Documents both phone and desktop portal fixes while a page still loads. |
| `67b1a93b1`..`9966a4d16` | Four browser test fixes + new tests | Fixes timing and timezone sensitivity in `motd`, `workflow-tab`, `workspace-pane`, and `workflow-rerun` without changing expectations. |
| Audit doc/model commits | Docs, models, and three portal commits | Applies audit doc fixes (`#533`, `#580`, `#590`, `#594`, `#597`, API README), extends `WfExecShare` and `WfGraph`, and repairs the three portal fixes above. |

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
| `#580` | Shared coordinator: after a collaborator writes, sender attribution prefixes later owner messages so exact chat approval never matches; use the portal to readmit. | Accepted by the owner for this batch; a follow-up issue tracks this. |
| `#580` | Parallel tool changes: if two parallel visits hit different tool changes, only the first populates the approval view while readmission retries every interrupted cursor. | Accepted by the owner for this batch; a follow-up issue tracks this. |
| `#606` | A prompt sent while interactive sign-in is needed or quiet renewal fails is lost (same as `main`, though the workspace stays open). | Accepted by the owner for this batch; a follow-up issue tracks this. |
| `#606` | `packages/sdk/api/index.d.ts` still omits the optional arguments passed to `getAccessToken` and `onUnauthorized`; zero-argument callbacks stay valid. | Accepted by the owner for this batch; a follow-up issue tracks this. |
| `#606` | Automated tests use a fake Entra client; a live Entra sign-in was not exercised. | Test coverage limit |
| `#594` | The 60-second limit caps waiting on busy children after the end command is read; a running turn or late child command can finish later. Messages queued before the end command, right behind the last sub-agent report, or still waiting when the 60-second child wait ends are not reported. | Accepted by the owner for this batch; a follow-up issue tracks this. |
| `#590` | Five known defects remain in its [implementation report](../issue-590/implementation-report.md). Not checked on a real phone or deployed portal. The 24-hour cutoff limits restoration and deletes expired entries lazily when that session is listed or when the tab closes. | Documented in issue `#590`; stricter retention policy left for owner decision |

## Rules relaxed

Only the items listed below relax the batch rules.
Every other existing test, migration, orchestration version, and public surface follows the strict rules.

| Issue | Rule relaxed | Exactly what was touched |
| --- | --- | --- |
| `#533` (`#537`) | None | No rule relaxed. |
| PR `#604` | None | No rule relaxed. |
| `#590` (`#591`) | None | No rule relaxed. |
| `#606` (`#612`) | None | Adds cases to `packages/sdk/api/test/api-client.test.mjs` with zero deleted lines. |
| `#580` (`#586`) | Additive migration, controller version, existing tests | Adds migration `0113` and controller `1.4.0` (`1.3.0` frozen). Updates the exact test and fixture files listed in [issue-580 impl-spec](../issue-580/impl-spec.md), including `webapi-e2e.test.js` (`1.3.0` to `1.4.0`). |
| `#594` (`#602`) | One test edit, in-place `1.0.89`, documented limits | Updates one test in `child-update-batching.test.js` (`fails` to `completes` at 60s). Edits `1.0.89` in place because no release tag holds it. |
| `#595` (`#596`, `@andrewkcchung`) | Existing test edits | Tests only. Updates 13 expectations across `bound-agent-backfill`, `model-selection`, `orchestration-composition-rebuild`, `orchestration-workspace-compat`, and `portal-artifacts-binary`. |
| `#597` (`#603`) | Existing test edits | Tests, helpers, `run-tests.sh`, Vitest config, and contributor guide only. Includes one mechanical edit outside the three approvals: `scripts/eval-model-failure-rates.mjs` changes one report label (`TEST_CLAUDE_MODEL` to `TEST_SECOND_MODEL`). |
| Coordinator fixes | Two existing test fixes | Adds a wait in `workflow-sweeper-recover.test.js` and passes `client` plus a status wait in `workflow-parent-notification.test.js`. No expectation changes. |
| Portal loading fixes | Four browser test fixes + portal corrections | Adjusts timezone or waits in `motd.spec.mjs`, `workflow-tab.spec.mjs`, `workspace-pane.spec.mjs`, and `workflow-rerun.spec.mjs`. Audit round 2 corrected `6b9a0c611`, `5ab86fbcf`, and `b6b220ed4`; commit `d678a349f` adds the coordinator-approved radio-button label fix in `use-view-navigation.js`. |
| Audit doc/model fixes | Docs and models only | Updates docs for `#533`, `#580`, `#590`, `#594`, `#597`, `packages/sdk/api/README.md`, and `WfExecShare` / `WfGraph` under `docs/formal/workflow/orchestration`. Zero signed-PR product code changed. |

## Formal models

Each table below reports results from one commit head only.
Checksum verification ran on the final round-3 head for all three packets; TLC runs are separated by the commit exercised.

### Packet checksums on this head (round 3 final)

| Packet | Status since last TLC head | Check on final round-3 head | Result |
| --- | --- | --- | --- |
| `docs/formal/session-orchestration` | Unchanged since `00f26f40e` | `check-packet.sh` (388 cases, `SHA256SUMS`) | Passed |
| `docs/formal/workflow/handoff` | Unchanged since `00f26f40e` | `check-packet.sh` (37 cases, `SHA256SUMS`) | Passed |
| `docs/formal/workflow/orchestration` | Unchanged since `4dcaee2ff` | `check-packet.sh` (334 cases, `SHA256SUMS`) | Passed |

### Unchanged TLC runs carried forward from `4dcaee2ff`

Zero files under `docs/formal/workflow/orchestration` changed after `4dcaee2ff`.

| Packet | Touched module(s) | Directed cases run on `4dcaee2ff` | Result |
| --- | --- | --- | --- |
| `docs/formal/workflow/orchestration` | `WfPaused`, `WfToolReadmission`, `WfGraph`, `WfExecShare` (`#580`) | SANY plus exhaustive TLC: 40 / 40 `tools` batch (1 + 19 + 13 + 7) and 6 / 6 historical `WfGraph` / `WfExecShare` cases. | All 46 matched (`PASS`, `safety`) |

### Unchanged TLC runs carried forward from `00f26f40e`

Zero files under `docs/formal/session-orchestration` or `docs/formal/workflow/handoff` changed after `00f26f40e`.

| Packet | Touched module(s) | Directed cases run on `00f26f40e` | Result |
| --- | --- | --- | --- |
| `docs/formal/session-orchestration` | `OwnedRetry` (`#594`) | 59 / 59 (includes 24 new) | All matched (`PASS`, `safety`, `liveness`) |
| `docs/formal/workflow/handoff` | `ControllerHandoff` (`#580`) | 37 / 37 (includes 7 new `ch4`) | All matched (`PASS`, `VIOLATION`) |

Annotation verification across modified `packages/` files checked 132 existing `TLA+:` comments with 0 errors.
Four product-file annotations for the extended `WfExecShare` and `WfGraph` actions were intentionally omitted to keep signed-PR product code untouched (`session-manager.ts` drain/release/shutdown and `workflow/controller/index.ts` `retryTools`).

## Command checks and targeted tests

Each table below records checks measured on one commit head.
After `350c7089a`, only `packages/app/web/src/navigation/use-view-navigation.js` changed under `packages/` (commit `d678a349f`).

### Checks run on this head (round 3 final)

| Check on final round-3 head | Result | Detail |
| --- | --- | --- |
| Privacy check | Passed | `node scripts/check-repository-privacy.mjs` (0 findings). |
| Repository wording guard | Passed | 3 passed, 0 failed. |
| Spec style linter | Passed | `check-spec-style.mjs` returned 0 findings on edited specs and this README. |
| Formal packet checksums | Passed | All 3 packets pass `check-packet.sh` (388, 37, 334 cases). |

### Web build, unit, and complete browser suite on `d678a349f`

Zero files under `packages/` changed after `d678a349f`.

| Check on `d678a349f` | Result | Detail |
| --- | --- | --- |
| Web build and SDK lint | Passed | `npm run build:web --workspace=pilotswarm` and `npm run lint`. |
| Startup bundle budget (`bundle-lazy-split.test.mjs`) | Passed | Eager JavaScript is 1,847,077 raw bytes (2,923 bytes below the 1,850,000-byte limit). |
| Portal sign-in (`portal-sign-in.test.mjs`) | Passed | 23 passed, 0 failed. |
| App UI and Web unit suites | Passed | `test:ui`: 2,234 passed. `test:web`: 380 passed, 0 failed, 22 skipped. |
| Complete Playwright suite: default / Chromium (`TZ=UTC`, 6 workers, excl F6) | Passed | 105 spec files (includes 22 built-in WebKit multi-browser tests): 1,397 passed, 0 failed, 1 skipped (maximized 844x390 header test in `workflow-rerun.spec.mjs`). All 6 MOTD specs passed. |
| Playwright F6 alone: Chromium (`TZ=UTC`, 1 worker) | Passed | `session-list-full-names.spec.mjs` F6: 1 passed, 0 failed (max keystroke paint 21 ms vs 100 ms budget). |
| Playwright WebKit opt-in suite (`PS_TEST_BROWSER=webkit`, `TZ=UTC`, 6 workers, excl F6) | 4 failed | 39 specs: 370 passed, 4 failed, 36 skipped. Two load-timing flakes (`mobile-focus.spec.mjs` Zen picker and `nested-activity-scroll.spec.mjs` wheel test) passed on 1-worker retry. `session-list-full-names.spec.mjs` F3 requires Chromium CDP (`newCDPSession`). `session-terminated-group.spec.mjs` owner-filter test failed on a pre-existing `openMixed` test-harness race where page 1 debounced `POST /me/profile/settings` overwrites `profile.settings` before page 2 loads. |
| Playwright F6 alone: WebKit (`PS_TEST_BROWSER=webkit`, `TZ=UTC`, 1 worker) | 1 failed | `session-list-full-names.spec.mjs` F6 requires Chromium CDP (`newCDPSession` is Chromium-only). |

### Unchanged SDK API and unit checks from `350c7089a`

Zero files under `packages/sdk/` changed after `350c7089a`.

| Check on `350c7089a` | Result | Detail |
| --- | --- | --- |
| SDK API and unit suites | Passed | `test:api`: 80 passed. `test:unit`: 3,606 passed, 0 failed, 1 skipped (Windows-only). |

### Unchanged SDK checks from `00f26f40e`

Zero files under `packages/sdk/src/`, `packages/sdk/test/`, `packages/app/mcp/`, or `deploy/` changed after `00f26f40e`.

| Check on `00f26f40e` | Result | Detail |
| --- | --- | --- |
| Release tags vs orchestration `1.0.89` | Passed | Newest tag `v0.8.27` holds `1.0.88`. Zero `v*` tags hold `1.0.89`. |
| Workflow controller `1.3.0` freeze | Passed | `controller_1_3_0/index.ts` matches `origin/main` `controller/index.ts`; `runtime.ts` pins `"1.3.0"`. |
| Real-model file list | Passed | All 54 files in `packages/sdk/test/real-model-files.json` exist; every new real-model test is listed. |
| MCP and deploy script suites | Passed | `test:mcp`: 4 passed. `test:deploy-scripts`: 405 passed, 43 skipped. |
| Targeted non-real-model PG16 tests | Passed | 49 files, 1,043 passed, 0 failed. |
| Targeted real-model PG16 tests | Passed | 6 files, 55 passed, 0 failed. |

## Excluded pull requests

None. All eight pull requests merged without conflicts and remain in the batch.

## Issues not included

| Issue | Reason |
| --- | --- |
| `#584` (PR `#589`) | Owner decision on 27 December 2026: follows after this batch is merged and released, together with `#610`. |
| `#610` | Complete design for kept agent steps built on top of PR `#589`. Follows after this batch is merged and released. |
| `#601` | Per-pane themes. Not started and not part of this batch. |
