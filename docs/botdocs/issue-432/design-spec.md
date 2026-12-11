# Design Spec: Issue #432 — Suppress `runtime.model_step_error` Diagnostics on Cut Turns

**Status:** Proposed  
**Issue:** microsoft/PilotSwarm#432  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

When a turn is cut by a lost lock or terminal cancel, `ManagedSession.runTurn` must not emit `runtime.model_step_error` diagnostics for corrective prompts it never sends. Today, the continuation loop emits `{ attempt: 1 }` before `runCorrection` checks `opts?.mayStillSend?.() === false`. This design aligns diagnostic emission with actual sends and gates unrecovered failure checks on active send eligibility.

---

## Glossary

| Term | Meaning |
|---|---|
| **Cut turn** | A turn whose activity lost its lock or received a terminal cancel, so `opts.mayStillSend()` returns `false`. |
| **Failed-empty step** | A model step ending with `assistant.usage` `finishReason: "error"` and producing neither text nor tool calls. |
| **Continuation prompt** | The corrective prompt sent by `runCorrection` to resume after a failed-empty step. |
| **Attempt diagnostic** | Event `runtime.model_step_error` with `{ attempt, sessionId }`, emitted when a continuation prompt starts. |
| **Final diagnostic** | Event `runtime.model_step_error` with `{ final: true, sessionId }`, emitted when recovery fails after retries. |

---

## Problem: Before vs After

On `origin/main`, the `modelErrorContinuations` loop clears `lastStepFailedEmpty` and emits the attempt diagnostic before calling `runCorrection`. Inside `runCorrection`, `opts?.mayStillSend?.() === false` refuses the send and returns `false`. Live observers and `result.events` still record an attempt event for a prompt that never ran.

| Scenario | Current Behavior (`f7e250c3`) | Target Behavior |
|---|---|---|
| Initial step fails empty; turn is cut before continuation | Emits `{ attempt: 1 }`; sends 0 continuations; skips `{ final: true }`. | Emits 0 diagnostics; sends 0 continuations. |
| Continuation sent while uncut; cut occurs before continuation fails empty | Emits `{ attempt: 1 }` and `{ final: true }`; returns error. | Emits `{ attempt: 1 }` only; skips `{ final: true }`. |
| Text-tool-call correction fails empty while cut | Emits `{ final: true }`; returns error. | Emits 0 `runtime.model_step_error` diagnostics. |
| Held stop arrives before continuation on failed-empty step | Emits `{ attempt: 1 }`; sends 0 continuations; returns stopped. | Emits 0 diagnostics; sends 0 continuations; returns stopped. |
| Uncut turn; initial step fails empty and continuation fails empty | Emits `{ attempt: 1 }` and `{ final: true }`; returns error. | Unchanged. Emits both diagnostics and returns error. |
| Uncut turn; initial step fails empty and continuation succeeds | Emits `{ attempt: 1 }`; returns completed answer. | Unchanged. Emits `{ attempt: 1 }` and returns completed answer. |

---

## Architecture and Control Flow

<svg viewBox="0 0 860 320" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Before and after model_step_error flow on cut turns">
  <rect width="860" height="320" rx="8" fill="#0d1117" stroke="#30363d" stroke-width="1"/>
  <text x="24" y="34" fill="#e6edf3" font-family="monospace" font-size="14" font-weight="bold">Before (f7e250c3): diagnostic precedes refusal</text>
  <rect x="24" y="48" width="170" height="48" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="109" y="70" text-anchor="middle" fill="#e6edf3" font-family="monospace" font-size="11">Step fails empty</text>
  <text x="109" y="86" text-anchor="middle" fill="#8b949e" font-family="monospace" font-size="10">mayStillSend() = false</text>
  <line x1="194" y1="72" x2="226" y2="72" stroke="#ffa657" stroke-width="2"/>
  <rect x="226" y="48" width="210" height="48" rx="6" fill="#161b22" stroke="#ffa657"/>
  <text x="331" y="70" text-anchor="middle" fill="#ffa657" font-family="monospace" font-size="11">Emit attempt: 1 (bug)</text>
  <text x="331" y="86" text-anchor="middle" fill="#8b949e" font-family="monospace" font-size="10">lastStepFailedEmpty = false</text>
  <line x1="436" y1="72" x2="468" y2="72" stroke="#ffa657" stroke-width="2"/>
  <rect x="468" y="48" width="180" height="48" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="558" y="70" text-anchor="middle" fill="#e6edf3" font-family="monospace" font-size="11">runCorrection()</text>
  <text x="558" y="86" text-anchor="middle" fill="#ffa657" font-family="monospace" font-size="10">returns false (no send)</text>
  <line x1="648" y1="72" x2="680" y2="72" stroke="#30363d" stroke-width="2"/>
  <rect x="680" y="48" width="156" height="48" rx="6" fill="#161b22" stroke="#ffa657"/>
  <text x="758" y="70" text-anchor="middle" fill="#ffa657" font-family="monospace" font-size="11">Misleading event</text>
  <text x="758" y="86" text-anchor="middle" fill="#8b949e" font-family="monospace" font-size="10">in live + result.events</text>

  <line x1="24" y1="126" x2="836" y2="126" stroke="#30363d" stroke-dasharray="4 4"/>

  <text x="24" y="158" fill="#e6edf3" font-family="monospace" font-size="14" font-weight="bold">After: gated predicate + beforeSend hook</text>
  <rect x="24" y="174" width="195" height="54" rx="6" fill="#161b22" stroke="#79c0ff"/>
  <text x="121" y="196" text-anchor="middle" fill="#79c0ff" font-family="monospace" font-size="11">hasUnrecoveredModelStepError()</text>
  <text x="121" y="214" text-anchor="middle" fill="#8b949e" font-family="monospace" font-size="10">checks mayStillSend &amp; stop &amp; intake</text>

  <line x1="219" y1="201" x2="262" y2="201" stroke="#56d364" stroke-width="2"/>
  <text x="240" y="194" text-anchor="middle" fill="#56d364" font-family="monospace" font-size="10">false</text>
  <rect x="262" y="174" width="215" height="54" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="369" y="196" text-anchor="middle" fill="#56d364" font-family="monospace" font-size="11">Skip loop &amp; failModelStepError</text>
  <text x="369" y="214" text-anchor="middle" fill="#8b949e" font-family="monospace" font-size="10">0 sends, 0 diagnostics</text>

  <line x1="121" y1="228" x2="121" y2="274" stroke="#79c0ff" stroke-width="2"/>
  <line x1="121" y1="274" x2="262" y2="274" stroke="#79c0ff" stroke-width="2"/>
  <text x="190" y="267" text-anchor="middle" fill="#79c0ff" font-family="monospace" font-size="10">true (uncut)</text>
  <rect x="262" y="248" width="245" height="52" rx="6" fill="#161b22" stroke="#79c0ff"/>
  <text x="384" y="270" text-anchor="middle" fill="#79c0ff" font-family="monospace" font-size="11">runCorrection(prompt, beforeSend)</text>
  <text x="384" y="286" text-anchor="middle" fill="#8b949e" font-family="monospace" font-size="10">guards run before beforeSend hook</text>

  <line x1="507" y1="274" x2="545" y2="274" stroke="#56d364" stroke-width="2"/>
  <rect x="545" y="248" width="291" height="52" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="690" y="270" text-anchor="middle" fill="#56d364" font-family="monospace" font-size="11">Emit attempt: 1, clear flag, send</text>
  <text x="690" y="286" text-anchor="middle" fill="#8b949e" font-family="monospace" font-size="10">if still failed &amp; uncut: emit final: true</text>
</svg>

### Chosen Design

The fix makes two coordinated changes inside `ManagedSession._runTurnWithState`:

1. **Extend `hasUnrecoveredModelStepError()` with send-eligibility checks.**
   Require `!this.stopRequest`, `opts?.mayStillSend?.() !== false`, and `opts?.intakeAdmission?.eligible?.() !== false` alongside the existing conditions.
2. **Move `attempt` diagnostic emission into `runCorrection`'s `beforeSend` hook.**
   Remove the manual `lastStepFailedEmpty = false` and `stepProducedOutput = false` assignments in the loop. `runCorrection` already resets both flags immediately after `hooks.beforeSend?.()` and after all refusal checks pass.

### Worked Example

Suppose a turn sends its initial prompt while `mayStillSend()` returns `true`. The model emits `assistant.usage` with `finishReason: "error"` and no text or tool call. Before `session.idle` settles, the activity loses its lock, so `mayStillSend()` returns `false`.

When `session.idle` resolves, `lastStepFailedEmpty` is `true`. `hasUnrecoveredModelStepError()` checks `opts?.mayStillSend?.() !== false` and returns `false`. Both the continuation `while` loop and `failModelStepError()` are skipped. `lastStepFailedEmpty` remains `true`, so the downstream `stepReminder` guard (`!lastStepFailedEmpty`) also skips its gate call. Zero `runtime.model_step_error` events are emitted, and zero corrective prompts are sent.

---

## Rejected Alternatives

| Alternative | Why Rejected |
|---|---|
| Only add `if (opts?.mayStillSend?.() === false) break;` at top of loop | Leaves `lastStepFailedEmpty` as `true`. The line right after the loop (`if (hasUnrecoveredModelStepError()) return failModelStepError();`) immediately emits `{ final: true }`, violating the zero-diagnostic requirement. |
| Clear `lastStepFailedEmpty = false` and `break` at top of loop | Fixes the initial-step cut, but still emits `{ final: true }` if a cut occurs during the continuation run or after a text-tool-call correction. Also lets `stepReminder` see `!lastStepFailedEmpty` as `true`. |
| Gate `text_tool_call` and `required_tool` diagnostics in the same change | Outside the scope of issue #432. Keeping the diff focused on `model_step_error` minimizes risk to unrelated correction paths. |

---

## Compatibility and Risks

- **Public surfaces:** Zero changes to SDK exports, event schemas, payload fields, tool names, or stored state.
- **Orchestration and storage:** Zero SQL migrations, zero orchestration version changes, and zero Workflow controller changes.
- **Existing tests:** No existing test is modified or deleted. All existing uncut recovery, user-stop, and abort behaviors stay identical.
- **Risk:** If a caller passes a non-idempotent `mayStillSend` mock that flips after N calls, `hasUnrecoveredModelStepError()` calls it only when `lastStepFailedEmpty` is `true`. In production, `mayStillSend` is `() => !lockCut()`, a pure monotonic read.

---

## Source References

| Claim | Repository | Location | Commit |
|---|---|---|---|
| `runCorrection` refusal guards and `beforeSend` hook | `pilotswarm` | `packages/sdk/src/managed-session.ts:5072-5105` | `f7e250c3` |
| `hasUnrecoveredModelStepError` and `failModelStepError` | `pilotswarm` | `packages/sdk/src/managed-session.ts:5107-5128` | `f7e250c3` |
| `modelErrorContinuations` loop emitting `attempt` before `runCorrection` | `pilotswarm` | `packages/sdk/src/managed-session.ts:5234-5251` | `f7e250c3` |
| `stepReminder` guard checking `!lastStepFailedEmpty` | `pilotswarm` | `packages/sdk/src/managed-session.ts:5363-5375` | `f7e250c3` |
| End-of-turn `hasUnrecoveredModelStepError()` check | `pilotswarm` | `packages/sdk/src/managed-session.ts:5616-5618` | `f7e250c3` |
| Activity `mayStillSend: () => !lockCut()` wiring | `pilotswarm` | `packages/sdk/src/session-proxy.ts:5630-5633` | `f7e250c3` |
| Existing failed-empty model step test suite | `pilotswarm` | `packages/sdk/test/local/model-error-step.test.js:1-445` | `f7e250c3` |
