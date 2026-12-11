# Implementation Spec: Issue #432 — Suppress `runtime.model_step_error` Diagnostics on Cut Turns

**Status:** Ready for TDD  
**Issue:** microsoft/PilotSwarm#432  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

This plan lists the exact files, functions, and ordered edits needed to fix issue #432. Only one product source file and one test file change. No existing test assertions are edited.

---

## File Ownership

| File | Function or Block | Change Summary |
|---|---|---|
| `packages/sdk/src/managed-session.ts:5072-5086` | `canSendCorrection` and `runCorrection` | Extract `canSendCorrection()` holding `runCorrection`'s refusal checks so both `runCorrection` and the continuation loop share one guard. |
| `packages/sdk/src/managed-session.ts:5107-5114` | `hasUnrecoveredModelStepError` | Add `!this.stopRequest` and `opts?.mayStillSend?.() !== false`. |
| `packages/sdk/src/managed-session.ts:5234-5251` | `modelErrorContinuations` loop | Pre-check `if (!canSendCorrection()) break;` before emitting `{ attempt }` and let `runCorrection` clear `lastStepFailedEmpty` once sending proceeds. |
| `packages/sdk/test/local/model-error-step.test.js:444-445` | `describe(...)` block end | Append new tests `T6a`–`T6f` without editing existing tests. |

---

## Ordered Implementation Steps

### Step 1: Append Failing Regression Tests (RED)

Append six test cases to the existing `describe` block in `packages/sdk/test/local/model-error-step.test.js`:

1. `T6a`: Cut turn (`mayStillSend` flips `false` before `session.idle`) with failed-empty initial step emits zero `runtime.model_step_error` events and sends one prompt.
2. `T6b`: Turn cut during a continuation whose step also fails empty emits only `{ attempt: 1 }` and omits `{ final: true }`.
3. `T6c`: Uncut turn (`mayStillSend: () => true`) failing empty on both runs still emits `{ attempt: 1 }` and `{ final: true }` and returns error.
4. `T6d`: Turn cut during a text-tool-call correction whose step fails empty emits zero `runtime.model_step_error` events.
5. `T6e`: Turn receiving a held stop via `turnControl.heldStop()` before continuation emits zero `runtime.model_step_error` events and returns stopped.
6. `T6f`: Synchronous `managed.requestStop()` inside `onEvent` on `{ attempt: 1 }` blocks the continuation send, keeps the steer gate closed, and returns stopped.

Run `model-error-step.test.js` and verify `T6a`, `T6b`, `T6d`, and `T6e` fail on `origin/main` before changing product code.

### Step 2: Extract `canSendCorrection` and Gate `hasUnrecoveredModelStepError`

Extract `canSendCorrection()` immediately above `runCorrection`, call it at the top of `runCorrection`, and update `hasUnrecoveredModelStepError` inside `ManagedSession._runTurnWithState`:

```ts
        const canSendCorrection = (): boolean => {
            const heldStop = this.steer ? opts?.turnControl?.heldStop() ?? null : null;
            if (heldStop !== null && !this.stopRequest) this.stopRequest = { reason: heldStop, requestedAt: Date.now() };
            if (this.stopRequest) return false;
            throwHeldFailure();
            const intake = opts?.intakeAdmission;
            if (intake && (this.runInterrupt?.reason != null || intake.eligible?.() === false)) return false;
            if (opts?.mayStillSend?.() === false) return false;
            return true;
        };

        const hasUnrecoveredModelStepError = (): boolean => (
            lastStepFailedEmpty
            && turnState.pendingActions.length === 0
            && !this.stopRequest
            && this.runInterrupt?.reason == null
            && opts?.mayStillSend?.() !== false
            && deferredSessionError === null
            && quietedEmptyAnswer === null
            && !collectedEvents.some((e) => e.eventType === "session.error")
        );
```

### Step 3: Guard the Continuation Loop Before Diagnostic Emission

Update the `modelErrorContinuations` loop inside `ManagedSession._runTurnWithState`:

```ts
            // ── Guard: final model step ended with finishReason "error" and no output ──
            let modelErrorContinuations = 0;
            while (
                modelErrorContinuations < MAX_MODEL_ERROR_CONTINUATIONS
                && hasUnrecoveredModelStepError()
            ) {
                if (!canSendCorrection()) break;
                modelErrorContinuations++;
                const diagnostic: CapturedEvent = {
                    eventType: "runtime.model_step_error",
                    data: { attempt: modelErrorContinuations, sessionId: this.sessionId },
                };
                collectedEvents.push(diagnostic);
                if (opts?.onEvent) { try { opts.onEvent(diagnostic); } catch {} }
                if (!(await runCorrection({ prompt: buildModelStepErrorContinuation() }))) break;
            }
            if (hasUnrecoveredModelStepError()) return failModelStepError();
```

Why this is safe:
- `hooks.beforeSend` stays free of observers, honoring `runCorrection`'s local-bookkeeping-only contract.
- `canSendCorrection()` runs before emitting `{ attempt }`, so cuts, held stops, and control failures emit zero diagnostics.
- `runCorrection` calls `canSendCorrection()` again before `send`, so an observer that synchronously calls `managed.requestStop()` stops the send and keeps the steer gate closed.
- `runCorrection` clears `stepProducedOutput` and `lastStepFailedEmpty` only when sending proceeds, so `hasUnrecoveredModelStepError()` returns `false` on any cut or stopped turn.

### Step 4: Verify Build, Targeted Tests, and Privacy

1. Build and typecheck `pilotswarm-sdk`.
2. Run all targeted local tests listed in `test-spec.md`.
3. Run the repository privacy check.
4. Inspect `git diff origin/main...HEAD` to confirm no existing tests were modified.
