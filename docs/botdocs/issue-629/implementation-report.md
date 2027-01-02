# Issue 629 Implementation Report

Status: Implemented on `main` after release 0.8.30, in session orchestration `1.0.91`. The gates and test numbers below are of the first version of the change, before it moved to this base. The pull request has the numbers of this version.

## Findings of review round 6

Round 6 left five findings open. This is their state now:

| Finding | Now |
|---|---|
| The command fallback still changes `cmd` when the explanatory error is slightly too long | Repaired. A short error takes its place, and `id` and `cmd` stay exact |
| The new tail boundary can turn an ordinary error into an authentication failure | Repaired. A cut inside a word leaves `_` |
| The new error-cut event can be silently lost or recorded again on redelivery | Accepted. The event is a diagnostic |
| The new index-only test still passes without the index-size check | Repaired. The test crosses the limit of the index alone |
| The signal maximum-write inventory still counts the wrong fields | Repaired in the design spec |

## Corrections after a later review

| Situation | Now |
|---|---|
| The accepted request for a shorter reply fails | The turn ends with this error, and the normal retry follows. Before, the earlier reply went out cut, as a success |
| The model answers the request with a wait and no text | The wait goes out alone |
| The words that decide the retry stand only in the removed middle of an error | The note in the cut names them |
| A short corrected reply comes without usage data | It is not marked as cut |

## Summary

A turn reply larger than 64 KiB previously caused duroxide to fail the session orchestration permanently with no error text on the session row. This change adds fixed per-field JSON-byte caps in the activity and in-turn shortening feedback for plain completed replies. It also adds a three-case orchestration last guard and failure-text sync to `sessions.last_error`.

## Deviations from the Initial Brief

| Topic | Initial Brief | Shipped Behavior (Decision 2 + Post-Review-5) |
|---|---|---|
| Per-field caps | Dynamic envelope probes | Fixed JSON-byte caps (`52 KiB` reply, `8 KiB` wait reason, `48 KiB` cron reason, `12 KiB` head+tail error, `24 KiB` question, `24 KiB` choices). |
| Feedback scope | Included `wait`, `ask_user`, Workflow steps | Feedback runs only for plain `completed` turns with empty `pendingActions` and `queuedActions`; other endings cut and emit `cut` events. |
| History cleanup | Check Copilot SDK for message removal | No safe single-message delete or replace RPC exists in `@github/copilot-sdk@1.0.34` or `@microsoft/copilot-sdk@2.0.6`; recorded as a follow-up. |
| Signal-wait reason | Cut at 8 KiB | `sanitizeSignalWaitReason` (512-char slice on `main` and frozen versions) left unchanged; surrogate split tracked as a follow-up. |

## Review Rounds

| Round | Findings | Resolution |
|---|---|---|
| Round 1 | 20 findings | Added shared `observeRunTurn` bounding, queued schedule capping, producing-call usage attribution, PG16 `1.0.89`/`1.0.90` integration, and Copilot SDK v2 history check. |
| Round 2 | 19 findings | Preserved all 32 valid signals, fixed exact choices, restricted correction fallback catch to pre-send rejections, removed `kv-bounds` imports from local tests. |
| Round 3 | 11 findings | Applied Decision 1: reverted `cms.ts` and `session-manager.ts`, scoped feedback to plain completed replies, added pre-send events, updated `SignalWait.tla` and `TurnConsistency.tla`, ran untouched-base checks. |
| Round 4 | 13 findings | Applied Decision 2 with fixed caps (`300` product additions) and early `ask_user` bounding. Simplified `serializeBoundedJson` to three cases, derived formal checks from step results, and split tests per acceptance check. |
| Round 5 | 9 findings | Kept exact `id` and `cmd` on command overflow and added head+tail `truncateErrorMessage` tested on `1.0.89` and `1.0.90`. Added single error-cut CMS event, fixed `questionCut`, and split >65 KB choices and index-only overflow tests. |
| Round 6 | 5 findings | The table at the top has their state. |

## Compatibility

No existing SDK surface, SQL migration or frozen orchestration copy was altered. In existing tests, only the version numbers changed. Texts between the approved fixed caps and duroxide's raw 64 KiB / 256 KiB ceilings are now cut in the activity per Decision 2A.

| Relaxed Rule | Why Needed | What Was Touched | Approval |
|---|---|---|---|
| `orchestration-version` | Layer 2 KV and custom-status guards wrap `setValue` and `setCustomStatus` in orchestration `1.0.91`. | Edited `packages/sdk/src/orchestration/{lifecycle,signals,queue,turn}.ts` on `1.0.91` only; `1.0.90` is frozen because releases 0.8.29 and 0.8.30 ship it. | Owner approval (28 December 2026). |

## Gates of the first version

| Gate | Status | Evidence |
|---|---|---|
| F1 Full local suite (`combine`) | PASS | `14,181` passed, `0` failed, `82` skipped on committed head `9aa3f6a96` (`full-run-1-9aa3f6a96.log`). Real-model, HorizonDB, and Playwright e2e suites deferred to the combined PR. |
| F2 Existing tests | PASS | Zero existing test lines edited. |
| F3 No workaround | PASS | Fixed caps, two-layer guards, and approved `orchestration-version` relaxation applied cleanly. |
| F4 Component formal models | PASS | `SignalWait.tla` (`11/11` cases) and `TurnConsistency.tla` (`3/3` directed cases) verified with TLC and result-derived invariants. |
| F5 Independent review | Done | 6 cross-family review rounds completed. The table at the top has the state of the last 5 findings. |
| F6 What this adds | PASS | Documented in `design-spec.md` (`What this adds`) and PR body. |
| F7 No personal email | PASS | `node scripts/check-repository-privacy.mjs` reported `0` findings across all indexed files. |

## Test runs of the first version

| Suite | Command | Result |
|---|---|---|
| SDK targeted unit (`.test.mjs`) | `node --test packages/sdk/test/unit/kv-bounds.test.mjs packages/sdk/test/unit/durable-signals-v1.test.mjs packages/sdk/test/unit/orchestration-freeze-1-0-89.test.mjs packages/sdk/test/unit/orchestration-registry-modules.test.mjs` | 35/35 PASS |
| SDK targeted local PG16 + Copilot | `npx vitest run packages/sdk/test/local/oversized-reply-guard.test.js packages/sdk/test/local/oversized-reply-feedback.test.js packages/sdk/test/local/fifo-queue-drain.test.js packages/sdk/test/local/model-error-step.test.js packages/sdk/test/local/inline-control-tools.test.js` | 5/5 files, 345/345 PASS |
| Real Copilot stability (5x) | 3 sequential + 2 concurrent runs of `oversized-reply-feedback.test.js` | 5/5 runs (10/10 each, 0 flakes) |
| Untouched base `0dbc79bbc` checks | `oversized-reply-guard.test.js` (14) + `oversized-reply-feedback.test.js` (10) | 22/22 behavioral cases failed independently; 2 probes passed |
| TLC formal verification | `docs/formal/session-signals/run-tlc.sh` + 3 `TurnConsistency.tla` directed cases | `SignalWait` 11/11; `TurnConsistency` 3/3 |
| F1 SDK unit + API unit | `node --env-file-if-exists=.env --test packages/sdk/test/unit/*.test.mjs packages/sdk/api/test/*.test.mjs` | 4,735 passed, 0 failed, 4 skipped |
| F1 horizon-store unit | `npm test --workspace=pilotswarm-horizon-store` | 42 passed, 0 failed |
| F1 app suites | `npm run build:web --prefix packages/app && npm test --prefix packages/app` | 2,824 passed (host 41, cli 23, web 410, ui 2,336, mcp 14 + script checks), 0 failed |
| F1 deploy-scripts | `npm run test:deploy-scripts` | 405 passed, 0 failed, 43 skipped |
| F1 SDK local PG16 (`combine`) | `cd packages/sdk && npx vitest run --config vitest.suite.config.js --project local` (`full-run-1-9aa3f6a96.log`) | 591/591 active files, 6,175 passed (4 expected fail, 35 skipped), 0 failed |

## Follow-ups

- Upstream Copilot runtime API to replace or drop one oversized assistant message without discarding later tool events. Verified absent in `@github/copilot-sdk@1.0.34` and `@microsoft/copilot-sdk@2.0.6`.
- Pre-existing `sanitizeSignalWaitReason` in `packages/sdk/src/session-signals.ts` slices at 512 UTF-16 code units and can split a surrogate pair on `main` and frozen versions.
- Pre-existing `TurnConsistency.tla` lock-loss case `tc.629-correction-lock` (`Inv_StaleLeavesNewerRow`, reproduces without `corr629`).
