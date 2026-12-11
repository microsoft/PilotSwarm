# Implementation Spec: Issue #432 — Suppress `runtime.model_step_error` Diagnostics on Cut Turns

**Status:** Ready for TDD  
**Issue:** microsoft/PilotSwarm#432  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

This plan lists the exact files, functions, and ordered edits needed to fix issue #432. Only one product source file and one test file change. No existing test assertions are edited.

---

## File Ownership

| File | Function or Block | Change Summary |
|---|---|---|
| `packages/sdk/src/managed-session.ts:5107-5114` | `hasUnrecoveredModelStepError` | Add `!this.stopRequest`, `opts?.mayStillSend?.() !== false`, and `opts?.intakeAdmission?.eligible?.() !== false`. |
| `packages/sdk/src/managed-session.ts:5234-5251` | `modelErrorContinuations` loop | Move `modelErrorContinuations++` and `runtime.model_step_error` emission into `runCorrection`'s `beforeSend` hook. |
| `packages/sdk/test/local/model-error-step.test.js:444-445` | `describe(...)` block end | Append new regression tests `T6a`, `T6b`, `T6c`, `T6d`, and `T6e` without editing existing tests. |

---

## Ordered Implementation Steps

### Step 1: Append Failing Regression Tests (RED)

Append five test cases to the existing `describe` block in `packages/sdk/test/local/model-error-step.test.js`:

1. `T6a`: Cut turn (`mayStillSend` flips `false` before `session.idle`) with failed-empty initial step emits zero `runtime.model_step_error` events and sends one prompt.
2. `T6b`: Turn cut during a continuation whose step also fails empty emits only `{ attempt: 1 }` and omits `{ final: true }`.
3. `T6c`: Uncut turn (`mayStillSend: () => true`) failing empty on both runs still emits `{ attempt: 1 }` and `{ final: true }` and returns error.
4. `T6d`: Turn cut during a text-tool-call correction whose step fails empty emits zero `runtime.model_step_error` events.
5. `T6e`: Turn receiving a held stop via `turnControl.heldStop()` before continuation emits zero `runtime.model_step_error` events and returns stopped.

Run `model-error-step.test.js` and verify `T6a`, `T6b`, `T6d`, and `T6e` fail before changing product code.

### Step 2: Gate `hasUnrecoveredModelStepError`

Update `hasUnrecoveredModelStepError` inside `ManagedSession._runTurnWithState`:

```ts
        const hasUnrecoveredModelStepError = (): boolean => (
            lastStepFailedEmpty
            && turnState.pendingActions.length === 0
            && !this.stopRequest
            && this.runInterrupt?.reason == null
            && opts?.mayStillSend?.() !== false
            && opts?.intakeAdmission?.eligible?.() !== false
            && deferredSessionError === null
            && quietedEmptyAnswer === null
            && !collectedEvents.some((e) => e.eventType === "session.error")
        );
```

### Step 3: Emit `attempt` Inside `runCorrection` `beforeSend`

Update the `modelErrorContinuations` loop inside `ManagedSession._runTurnWithState`:

```ts
            // ── Guard: final model step ended with finishReason "error" and no output ──
            let modelErrorContinuations = 0;
            while (
                modelErrorContinuations < MAX_MODEL_ERROR_CONTINUATIONS
                && hasUnrecoveredModelStepError()
            ) {
                const sent = await runCorrection({ prompt: buildModelStepErrorContinuation() }, {
                    beforeSend: () => {
                        modelErrorContinuations++;
                        const diagnostic: CapturedEvent = {
                            eventType: "runtime.model_step_error",
                            data: { attempt: modelErrorContinuations, sessionId: this.sessionId },
                        };
                        collectedEvents.push(diagnostic);
                        if (opts?.onEvent) { try { opts.onEvent(diagnostic); } catch {} }
                    },
                });
                if (!sent) break;
            }
            if (hasUnrecoveredModelStepError()) return failModelStepError();
```

Why this is safe:
- `runCorrection` checks `heldStop`, `this.stopRequest`, `throwHeldFailure()`, `intake`, and `mayStillSend` before invoking `hooks.beforeSend?.()`.
- `runCorrection` clears `stepProducedOutput = false` and `lastStepFailedEmpty = false` immediately after `hooks.beforeSend?.()`.
- If `runCorrection` returns `false`, no diagnostic was emitted and the loop breaks.
- `hasUnrecoveredModelStepError()` returns `false` after a cut, stop, or ineligible intake, so `failModelStepError()` does not fire.

### Step 4: Verify Build, Targeted Tests, and Privacy

1. Build and typecheck `pilotswarm-sdk`.
2. Run all targeted local tests listed in `test-spec.md`.
3. Run the repository privacy check.
4. Inspect `git diff origin/main...HEAD` to confirm no existing tests were modified.
