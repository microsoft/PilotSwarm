# Implementation Report: Issue #432 — Suppress `runtime.model_step_error` Diagnostics on Cut Turns

**Status:** Approved and Ready to Publish  
**Issue:** microsoft/PilotSwarm#432  
**Branch:** `waldemort/issue-432-a-cut-turn-still-emits-a-model-step-erro`  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

This report summarizes the code changes, test results, two review rounds, compatibility checks, and proposed changelog entry for issue #432. A cut or held-stop turn whose final model step failed empty now emits zero `runtime.model_step_error` diagnostics and sends zero corrective prompts.

---

## What Changed and Why

When a turn ended with a failed-empty model step, `ManagedSession.runTurn` emitted `runtime.model_step_error { attempt: 1 }` before `runCorrection` checked `opts?.mayStillSend?.() === false`. After a lost activity lock or terminal cancel, live observers and `result.events` still received an attempt diagnostic for a continuation prompt that never sent.

The fix makes three minimal edits in `ManagedSession._runTurnWithState`:

1. **Extract `canSendCorrection()` from `runCorrection`.**
   Both `runCorrection` and the `modelErrorContinuations` loop now share the same refusal checks (`heldStop`, `this.stopRequest`, `throwHeldFailure()`, `intakeAdmission`, `opts?.mayStillSend?.() === false`).
2. **Gate `hasUnrecoveredModelStepError()` on `!this.stopRequest` and `opts?.mayStillSend?.() !== false`.**
   Neither the continuation loop nor `failModelStepError()` fires after a turn is cut or stopped.
3. **Pre-check `if (!canSendCorrection()) break;` at the top of the `modelErrorContinuations` loop.**
   The loop stops before emitting `{ attempt }` when a send is refused. `opts?.onEvent` stays outside `runCorrection`'s `hooks.beforeSend` hook, preserving the local-bookkeeping-only contract and synchronous observer `requestStop()` behavior.

Six tests (`T6a`–`T6f`) were appended to `packages/sdk/test/local/model-error-step.test.js`. They cover cut turns before continuation, cuts during continuation or text-tool-call correction, uncut control parity, held stops, and synchronous observer stops.

---

## Deviations from the Initial Specs

Round 1 review identified two issues in the first implementation and specs:

1. Calling `opts?.onEvent` inside `runCorrection`'s `hooks.beforeSend` violated `runCorrection`'s local-bookkeeping-only contract and bypassed synchronous observer `requestStop()`. Round 2 replaced that hook placement with `canSendCorrection()` and a loop-top pre-check.
2. Adding `opts?.intakeAdmission?.eligible?.() !== false` to `hasUnrecoveredModelStepError()` was untested and redundant with `mayStillSend` in production. Round 2 removed that clause.

All three specification documents (`design-spec.md`, `impl-spec.md`, and `test-spec.md`) were updated in commit `52b75459` so the specs match the shipped code.

---

## Tests Run

Every command ran from the repository root using Node `24.22.1` with ambient `PG*` and `AZURE_*` variables unset.

| Phase | Command | Result | Detail |
|---|---|---|---|
| TDD RED (base `f7e250c3`) | `node --env-file-if-exists=.env node_modules/vitest/vitest.mjs run packages/sdk/test/local/model-error-step.test.js` | 4 failed, 11 passed | `T6a`, `T6b`, `T6d`, `T6e` failed with spurious `attempt` or `final` diagnostics; `T1`–`T5e` and control `T6c` passed. |
| Round 1 RED (`e248a10d`) | `node --env-file-if-exists=.env node_modules/vitest/vitest.mjs run packages/sdk/test/local/model-error-step.test.js` | 1 failed, 15 passed | `T6f` failed (`sentPrompts` was 2 instead of 1) before replacing `beforeSend` observer emission. |
| Final build | `npm run build --workspace=pilotswarm-sdk` | Passed | `tsc` exited with 0 errors. |
| Final typecheck | `npm run lint --workspace=pilotswarm-sdk` | Passed | `tsc --noEmit` exited with 0 errors. |
| Final model-error tests | `node --env-file-if-exists=.env node_modules/vitest/vitest.mjs run packages/sdk/test/local/model-error-step.test.js` | Passed (16/16) | All 10 existing tests (`T1`–`T5e`) and 6 new tests (`T6a`–`T6f`) passed. |
| Final turn-control tests | `node --env-file-if-exists=.env node_modules/vitest/vitest.mjs run packages/sdk/test/local/turn-control-live.test.js` | Passed (36/36) | All `mayStillSend`, steer, and turn-control tests passed. |
| Final inline-control tests | `node --env-file-if-exists=.env node_modules/vitest/vitest.mjs run packages/sdk/test/local/inline-control-tools.test.js` | Passed (178/178) | All correction loop and step-reminder tests passed. |
| Privacy check | `node scripts/check-repository-privacy.mjs` | Passed | 3,222 indexed files; 0 findings. |

---

## Review Rounds

### Round 1 (`e248a10d`) — Verdict: `changes_required`

| Severity | Finding | Resolution |
|---|---|---|
| Blocker | `onEvent` observer inside `runCorrection` `beforeSend` let synchronous `requestStop()` be ignored. | Fixed in `52b75459`: extracted `canSendCorrection()`, moved emission out of `beforeSend`, and added `T6f`. |
| Blocker | `opts?.intakeAdmission?.eligible?.() !== false` clause in `hasUnrecoveredModelStepError()` was untested. | Fixed in `52b75459`: removed the redundant clause; every remaining clause is killed by `T6a`–`T6f`. |
| Important | `design-spec.md` and `impl-spec.md` omitted the `beforeSend` no-observer rule and misstated user-stop parity. | Fixed in `52b75459`: updated all three specs to document `canSendCorrection()`, the `beforeSend` rule, and `T6f`. |
| Minor | Direct `ManagedSession.runTurn` result change on `T6b`/`T6d` was undocumented. | Fixed in `52b75459`: documented the direct `runTurn` return value and unchanged `session-proxy` behavior in `design-spec.md`. |
| Minor | `T6c` is a passing control rather than a failing regression test. | Accepted as-is by the reviewer; explicitly requested in issue #432. |

### Round 2 (`52b75459`) — Verdict: `approved`

All Round 1 blockers were verified fixed, and mutation checks confirmed every new guard line is pinned by a test. Four minor notes were recorded with no blockers:

| Severity | Finding | Status |
|---|---|---|
| Minor | Direct `runTurn` with only `intakeAdmission.eligible()` false (and `mayStillSend` absent/true) emits `{ final: true }`; unreachable in production. | Noted as follow-up; no code change needed. |
| Minor | `T6f` reads `steerPort.gate()` after `runTurn` returns (already closed by `finally`); `sentPrompts` and `attempt`-only assertions still catch the Round 1 regression. | Noted as follow-up; regression coverage intact. |
| Minor | `runCorrection` and `runLive` doc comments now sit above `canSendCorrection`. | Noted as minor cleanup follow-up. |
| Minor | `T6c` and `T6f` are guard tests that pass on base by design. | Accepted as-is. |

---

## Compatibility

No existing test was edited or deleted. No existing SDK export, Web API route, MCP tool, agent tool, CLI flag, or configuration key changed. No event type, payload field, stored state, SQL migration, or orchestration version changed.

Commands run to verify compatibility:

```bash
git --no-pager diff --stat origin/main...HEAD
git --no-pager diff origin/main...HEAD -- packages/sdk/test
```

Verification output:
- `git diff --stat origin/main...HEAD` touches only `packages/sdk/src/managed-session.ts`, `packages/sdk/test/local/model-error-step.test.js`, and the four documents in `docs/botdocs/issue-432/`.
- `git diff origin/main...HEAD -- packages/sdk/test` shows `+203` additions and `0` deleted or modified lines (`T1`–`T5e` untouched).
- `CHANGELOG.md` was not edited.

---

## Changelog entry

- **SDK:** Stop emitting `runtime.model_step_error` diagnostics after a turn is cut (`mayStillSend() === false`) or receives a held stop before a failed-empty model step continuation. Direct `ManagedSession.runTurn` calls also skip the `final: true` error diagnostic once cut; activity callers continue returning `cancelled` (#432).

---

## Follow-ups

- Move the `runCorrection` and `runLive` comments in `packages/sdk/src/managed-session.ts` directly above `let runLive` and `const runCorrection` in a future cleanup PR.
- Optionally assert `steerPort.gate()` inside `T6f`'s `onEvent` callback or second script in addition to `sentPrompts` length.
- Note in `design-spec.md` that a synthetic direct `runTurn` call with `intakeAdmission.eligible() === false` and no `mayStillSend` falls through to `final: true` (unreachable through `session-proxy`).

---

## Source References

| Item | Repository | Location | Commit |
|---|---|---|---|
| `canSendCorrection`, `hasUnrecoveredModelStepError`, and continuation loop | `pilotswarm` | `packages/sdk/src/managed-session.ts:5071-5256` | `52b75459` |
| Regression tests `T6a`–`T6f` | `pilotswarm` | `packages/sdk/test/local/model-error-step.test.js:445-652` | `52b75459` |
| Design, implementation, and test specs | `pilotswarm` | `docs/botdocs/issue-432/` | `52b75459` |
