# Test Spec: Issue #432 — Targeted Verification Plan

**Status:** Ready for TDD  
**Issue:** microsoft/PilotSwarm#432  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

This plan defines the new regression tests, the positive control test, and the existing test files that cover the modified code in `ManagedSession.runTurn`. All targeted tests run locally without PostgreSQL.

---

## Test Environment Rules

Run every command from the repository root using Node `24.22.1` and scrubbed environment variables:

```bash
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
```

---

## New Tests in `packages/sdk/test/local/model-error-step.test.js`

| Case | Scenario | Expected RED (Before Fix) | Expected GREEN (After Fix) |
|---|---|---|---|
| `T6a` | Initial step fails empty; `mayStillSend()` flips `false` before `session.idle`. | Fails: `live` and `result.events` contain `{ attempt: 1 }`. | Passes: 1 send, 0 `runtime.model_step_error` events in `live` and `result.events`. |
| `T6b` | Initial step fails empty uncut; continuation runs and fails empty after `mayStillSend()` flips `false`. | Fails: emits both `{ attempt: 1 }` and `{ final: true }`. | Passes: 2 sends, emits only `{ attempt: 1 }`, no `{ final: true }`. |
| `T6c` | Positive control: uncut turn (`mayStillSend: () => true`) fails empty on both runs. | Passes (baseline parity check). | Passes: 2 sends, emits `{ attempt: 1 }` and `{ final: true }`, returns error. |
| `T6d` | Text-tool-call correction runs and fails empty after `mayStillSend()` flips `false`. | Fails: end-of-turn check emits `{ final: true }`. | Passes: 2 sends, 0 `runtime.model_step_error` events in `live` and `result.events`. |
| `T6e` | Initial step fails empty; `turnControl.heldStop()` returns `"user stop"` before continuation. | Fails: emits `{ attempt: 1 }` before `runCorrection` sees held stop. | Passes: 1 send, returns `stopped` (`"user stop"`), 0 `runtime.model_step_error` events. |
| `T6f` | `onEvent` calls `managed.requestStop("observer stop")` synchronously on `{ attempt: 1 }`. | Passes on base; fails if `onEvent` moves into `beforeSend` (2 sends). | Passes: 1 send, steer gate stays closed, returns `stopped`, emits `{ attempt: 1 }` only. |

---

## Targeted Verification Commands

Run these exact commands from the repository root:

| Purpose | Command |
|---|---|
| Build SDK | `npm run build --workspace=pilotswarm-sdk` |
| Typecheck SDK | `npm run lint --workspace=pilotswarm-sdk` |
| Model step error tests (existing + new) | `node --env-file-if-exists=.env node_modules/vitest/vitest.mjs run packages/sdk/test/local/model-error-step.test.js` |
| Turn control and `mayStillSend` tests | `node --env-file-if-exists=.env node_modules/vitest/vitest.mjs run packages/sdk/test/local/turn-control-live.test.js` |
| Correction loops and step reminder tests | `node --env-file-if-exists=.env node_modules/vitest/vitest.mjs run packages/sdk/test/local/inline-control-tools.test.js` |
| Repository privacy check | `node scripts/check-repository-privacy.mjs` |

---

## Compatibility Verification

After all tests pass, verify that no existing test assertions were edited or removed:

```bash
git --no-pager diff --stat origin/main...HEAD
git --no-pager diff origin/main...HEAD -- packages/sdk/test
```

Every line in the `packages/sdk/test` diff must be an addition inside the new `T6a`–`T6f` test block.
