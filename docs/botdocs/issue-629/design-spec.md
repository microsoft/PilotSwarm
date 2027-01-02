# Issue 629 Design Spec: Bounded Turn Replies and KV Guards

Status: Implemented on `main` after release 0.8.30, in session orchestration `1.0.91`. Releases 0.8.29 and 0.8.30 ship `1.0.90`, so that version is frozen. The design started at commit `0dbc79bbc`, and the tests of the old behavior ran there.

## Summary

A single model reply larger than 64 KiB currently ends a session permanently. The session orchestration writes the reply to `response.latest` without checking its encoded JSON byte size. This design adds fixed per-field activity caps, in-turn shortening feedback for plain completed replies, a three-case orchestration last guard, and failure-text persistence.

## Background

A PilotSwarm session runs turns inside an activity and stores turn outputs in duroxide KV values and custom status. Duroxide enforces a hard limit of 65,536 UTF-8 bytes per KV value and 262,144 UTF-8 bytes for custom status. When any write exceeds its limit, duroxide fails the orchestration permanently and the session can no longer accept prompts.

| Term | Role |
|---|---|
| `response.latest` | Duroxide KV key carrying the latest turn response (65,536-byte limit). |
| `customStatus` | Duroxide orchestration status JSON carrying live UI state and pending questions (262,144-byte limit). |
| `MAX_TURN_REPLY_BYTES` | 53,248-byte (52 KiB) fixed JSON-encoded cap for turn reply text. |
| `boundTurnResult` | Layer 1 activity guard applying fixed per-field JSON-byte caps before any turn result leaves the activity. |
| `serializeBoundedJson` | Layer 2 orchestration last guard keeping every KV and custom-status write within real duroxide limits. |

## Repro

A session runs a model with a 128,000-token output limit. One call loops and returns 288,539 bytes of text containing 41,073 newlines.

| Step | What happens | JSON size of `response.latest` | Result |
|---|---|---|---|
| 1 | Model returns 288,539 bytes of text with 41,073 newlines. | 329,837 bytes (escaped) | Turn ends as `completed` or `wait`. |
| 2 | Activity returns the unbounded turn result to the orchestration. | 329,837 bytes | No size check runs. |
| 3 | Orchestration writes `response.latest` via `ctx.setValue`. | 329,837 bytes > 65,536 | Duroxide fails the orchestration permanently. |
| 4 | Client reads the failed orchestration status. | N/A | Session row flips to `failed` with empty `last_error`. |

The user loses the session permanently and sees no error reason on the session row.

## Why It Happens

Neither the activity nor the orchestration measures the UTF-8 byte length of the serialized JSON before writing to duroxide. Escaping newlines, quotes, and control characters inflates the stored JSON well above the raw text length. When duroxide rejects a write, orchestration failure text is not copied back into `sessions.last_error`.

## The Fix on the Same Repro

When a plain `completed` reply exceeds 53,248 JSON bytes or stops at the output token limit, the activity acts. It emits `session.oversized_reply` (`asked_to_shorten`) and asks the model for a shorter reply (at most two tries). If the reply still exceeds the cap, the activity emits `cut` and truncates at a safe character boundary with a transcript marker. Layer 1 enforces fixed field caps for all versions including frozen `1.0.89`, and Layer 2 guarantees every KV and custom-status write fits duroxide limits.

| Step | What happens | JSON size | Result |
|---|---|---|---|
| 1 | Model returns 288,539 bytes of text (329,837 JSON bytes). | 329,837 bytes > 53,248 | Guard triggers inside `runTurn`. |
| 2 | **Activity emits `session.oversized_reply` (`asked_to_shorten`) before sending feedback.** | Event carries counts only | Model receives exact byte sizes and 53,248-byte limit. |
| 3 | **Model returns a concise reply referring to an artifact.** | 142 bytes <= 53,248 | Turn returns normally. |
| 4 | Orchestration writes `response.latest` through `writeBoundedKvJson`. | 290 bytes <= 65,536 | Session stays `Running` and healthy. |

If both retries stay oversized, step 3 emits `cut` and truncates the reply with `[Truncated: original reply was ... Full text is in the session transcript.]`.

## Decisions after the brief

Decision 2 (30 December) and post-review-5 refinements replace Decision 1 and win over the owner brief:

| Item | Rule |
|---|---|
| A. Fixed caps, no probes | Delete `RESP_BASE`, every probe, and every computed budget. Cut each field in JSON bytes: reply 52 KiB, wait reason 8 KiB, cron reason 48 KiB, and error 12 KiB. Question is 24 KiB and choices combined are 24 KiB. One binary-search helper cuts all fields including nested `queuedActions`. |
| A. Compatibility note | Records fit under 65,536 bytes with 4 KiB to spare on version `1.0.89`. An answer to a cut question fits the 61,440-byte queue item. Texts between a cap and the real limit are now cut; note this in the PR text. |
| A2. Error head and tail | Error messages keep the start and the last 1 KiB with the marker between them, 12 KiB in all. This preserves trailing retry and auth classifiers (` 401 Unauthorized`, `Connection is closed`) on frozen `1.0.89` and `1.0.90`, and on `1.0.91`. A cut inside a word leaves `_` at the cut, so `9401` cannot become the status `401`. If the words of a lost connection or a refused sign-in stand only in the removed middle, the marker names them. |
| B. Choices | Never alter a choice string. Keep leading choices that fit inside 24 KiB. Set `allowFreeform = true` and append `(N of M choices left out: too long)` only when one is left out. |
| C. One question everywhere | Cut `question` and `choices` inside `ask_user` before `session.input_required_started` and before storing the action. Report `questionCut` whenever the question text is cut, including to fit the omission note. |
| D. Last guard in orchestration | Write values at or under the real limit unchanged. Above it, handle three cases: command response keeps exact `id` and `cmd` with an error naming the size; signal view drops `buffered` entries only; any other object halves its longest top-level string until it fits. A command response takes a short error when the long one does not fit. Signal index keeps oldest-first `drop_oldest` eviction. |
| E. Feedback | Run feedback once per turn only for plain `completed` turns with empty `pendingActions` and empty `queuedActions`. Skip Workflow steps and `QUESTION FOR PARENT:`. Cap at two tries; a rejected pre-send correction settles once with one event and one marker. If an accepted correction fails without new text, the turn ends with that error and its normal retry. If it ends with a wait, the earlier answer is not sent. If it only sets a schedule, or says nothing, the earlier answer goes out, cut. Only the finish reason of the call that wrote the reply says that it was cut; missing usage does not. |
| F. Event fields | Reply events carry size, limit, model, output tokens, finish reason, trigger, attempt, and action. Non-reply field-cut events (including early error returns) carry only `field`, `sizeBytes`, `limitBytes`, and `action: "cut"` with no model metadata. The second guard emits no duplicate event. |
| G. Database text | Clean NUL bytes and clip to 4 KiB only on failure text newly synced for failed orchestrations. Leave `cms.ts` unchanged. |
| H. Signal-wait reason | Leave `sanitizeSignalWaitReason` unchanged (512-character slice on `main` and frozen versions). Record its possible surrogate-pair split as a follow-up. |
| I. Tests, docs, models, size | Compare caps against duroxide `MAX_KV_VALUE_BYTES` and `MAX_FIFO_ITEM_BYTES`. Keep one independent test per acceptance check failing alone on base `0dbc79bbc`. Derive model checks from step results and keep product additions under 320 lines. |

## What This Does Not Cover

- No feedback runs for turns ending in `wait`, `signal_wait`, `input_required`, queued tool actions (`cron`, `cron_at`), Workflow agent steps, or `QUESTION FOR PARENT:`. Those turns keep their ending, cut oversized fields to their fixed caps, and emit `cut` events.
- No Copilot runtime history deletion or replacement is performed. Neither `@github/copilot-sdk@1.0.34` nor `@microsoft/copilot-sdk@2.0.6` provides a safe single-message delete or replace RPC (`importConversation` in v2 is append-only). Editing runtime files on disk is unsafe, so history pruning stays a follow-up.
- `sanitizeSignalWaitReason` in `session-signals.ts` slices at 512 UTF-16 code units on `main` and frozen versions, which can split a trailing surrogate pair; fixing that shared helper is left as a follow-up.
- Existing `cms.ts` writeback paths are unchanged; only failure text synced to `sessions.last_error` is stripped of NUL bytes and clipped to 4 KiB.

One accepted limit of a cut error message:

| Case | What happens |
|---|---|
| The write of the `session.oversized_reply` event fails, or the same turn is delivered again | The event is a diagnostic. It can be missing or appear twice. |

## Exact Contracts and Write Inventory

### Layer 1 Fixed Per-Field Caps

| Field | Turn Type(s) | Fixed Cap (JSON bytes) | Margin Under Real Limit |
|---|---|---|---|
| `content` | `completed`, `wait`, `signal_wait`, `spawn_agent` | 53,248 (52 KiB) | >= 4 KiB with 8 KiB wait reason under 65,536 KV |
| `reason` | `wait`, `signal_wait` | 8,192 (8 KiB) | Fits with 52 KiB `content` + 1.0.89 envelope under 65,536 KV |
| `reason` / `schedule.reason` | `cron`, `cron_at` | 49,152 (48 KiB) | Fits twice (`cronReason` + `waitReason`) inside 262,144 custom status |
| `message` | `error` | 12,288 (12 KiB; head + last 1 KiB) | Preserves trailing classifiers; leaves > 50 KiB for retry prefixes and auth hints |
| `question` | `input_required` | 24,576 (24 KiB) | Fits with 24 KiB choice answer inside 61,440 `MAX_FIFO_ITEM_BYTES` |
| `choices` (combined) | `input_required` | 24,576 (24 KiB) | Exact leading choices; opens `allowFreeform` only if truncated |

### Layer 2 Orchestration KV and Custom Status Write Inventory

The signal sizes below use four-digit years and sequence numbers 1 to 32. Longer accepted values add a few bytes to each entry.

| Write Function | Exact Key / Target | Limit (bytes) | Validator Maximum Before Layer 2 | Bounding Behavior Above Limit |
|---|---|---|---|---|
| `writeLatestResponse` | `response.latest` | 65,536 | No limit on raw caller input | Halves longest top-level string until valid JSON fits `<= 65,536`. |
| `writeCommandResponse` | `command.response.<id>` | 65,536 | No limit on command `cmd` or `result` | Replaced with `{ id, cmd, error }` keeping exact `id` and `cmd` and naming original byte size. If `id` and `cmd` alone do not fit, the last case halves the longest string. |
| `bumpCounter` | `meta.responseVersion`, `meta.commandVersion` | 65,536 | Integer string (<= 16 bytes) | Routed through `writeBoundedKvValue` (no-op under 65,536). |
| `publishStatus` | `customStatus` | 262,144 | No limit on raw caller input | Halves longest top-level string until valid JSON fits `<= 262,144`. |
| `writeSignalBufferIndex` | `signalbuf.index` | 65,536 | 313,231 bytes for 32 maximum entries (each: 128-character ID, 64-character name, `payloadRef` 6,144B, `receiptId` 768B, `actorId` 960B, `detail` 1,536B). Reachable: a stored index of at most 65,536 bytes plus one entry, about 75,300 bytes. | `receiveSignalMessage` evicts oldest via `drop_oldest` until index and view fit; preserves `nextSeq` and `bufferedCount`. |
| `publishSignalState` | `signals.state.v1` | 65,536 | 313,052 bytes for the same 32 entries, plus `pendingWait` (8 × 64-character names, 512-character `reason`) and `lastRaceOutcome`. Reachable: about 75,300 bytes plus these two. | Drops trailing entries from `buffered[]` only; keeps `pendingWait`, `bufferedCount`, and `lastRaceOutcome`. |
| `receiveSignalMessage` | `signalbuf.<seq>` | 65,536 | 42,548 bytes (`SIGNAL_MAX_DATA_BYTES` 32 KiB, `payloadRef` 6,144B, source fields 3,264B, ID, name and envelope) | Routed through `writeBoundedKvJson`. |
| `writeFifoBucket` | `fifo.<n>` | 65,536 | Bucket items each bounded by `MAX_FIFO_ITEM_BYTES` (61,440 bytes) | Routed through `writeBoundedKvJson`. |

```
<svg viewBox="0 0 760 150" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Two-layer fixed-cap reply guard flow">
  <rect x="0" y="0" width="760" height="150" rx="8" fill="#0d1117"/>
  <rect x="20" y="38" width="165" height="74" rx="6" fill="#161b22" stroke="#79c0ff" stroke-width="1.5"/>
  <text x="102" y="68" fill="#e6edf3" font-size="13" text-anchor="middle">ManagedSession</text>
  <text x="102" y="88" fill="#79c0ff" font-size="11" text-anchor="middle">Plain feedback &amp; ask_user</text>
  <line x1="185" y1="75" x2="215" y2="75" stroke="#56d364" stroke-width="1.5"/>
  <rect x="215" y="38" width="165" height="74" rx="6" fill="#161b22" stroke="#56d364" stroke-width="1.5"/>
  <text x="297" y="68" fill="#e6edf3" font-size="13" text-anchor="middle">Layer 1: Activity</text>
  <text x="297" y="88" fill="#56d364" font-size="11" text-anchor="middle">Fixed caps (52/8/48/12/24K)</text>
  <line x1="380" y1="75" x2="410" y2="75" stroke="#ffa657" stroke-width="1.5"/>
  <rect x="410" y="38" width="165" height="74" rx="6" fill="#161b22" stroke="#ffa657" stroke-width="1.5"/>
  <text x="492" y="68" fill="#e6edf3" font-size="13" text-anchor="middle">Layer 2: Orch 1.0.91</text>
  <text x="492" y="88" fill="#ffa657" font-size="11" text-anchor="middle">3-case last guard</text>
  <line x1="575" y1="75" x2="605" y2="75" stroke="#30363d" stroke-width="1.5"/>
  <rect x="605" y="38" width="135" height="74" rx="6" fill="#161b22" stroke="#30363d" stroke-width="1.5"/>
  <text x="672" y="68" fill="#e6edf3" font-size="13" text-anchor="middle">Duroxide Store</text>
  <text x="672" y="88" fill="#8b949e" font-size="11" text-anchor="middle">64K KV / 256K CS</text>
</svg>
```

## Rules relaxed for this change

| Relaxed Rule | Why Needed | What Was Touched | Approval |
|---|---|---|---|
| `orchestration-version` | Layer 2 KV and custom-status guards must wrap `setValue` and `setCustomStatus` in the active orchestration (`1.0.91`). | Edited `packages/sdk/src/orchestration/{lifecycle,signals,queue,turn}.ts` on `1.0.91` only. `orchestration_1_0_90/` is frozen without these guards; the activity alone protects its sessions. | Owner approval (28 December 2026). |

## What this adds

| Category | Added Items |
|---|---|
| New constants (`packages/sdk/src/kv-bounds.ts`) | `DUROXIDE_MAX_KV_VALUE_BYTES`, `DUROXIDE_MAX_CUSTOM_STATUS_BYTES`, `MAX_TURN_REPLY_BYTES`, `MAX_WAIT_REASON_BYTES`, `MAX_CRON_REASON_BYTES`, `MAX_ERROR_MESSAGE_BYTES`, `MAX_QUESTION_BYTES`, `MAX_CHOICES_BYTES`, `MAX_SESSION_LAST_ERROR_BYTES`, `MAX_OVERSIZED_REPLY_CORRECTIONS` |
| New functions (`packages/sdk/src/kv-bounds.ts`) | `utf8Bytes`, `jsonBytes`, `truncateJsonString`, `truncateReplyText`, `truncateTokenLimitText`, `truncateFieldText`, `truncateErrorMessage`, `boundQuestionAndChoices`, `boundParentPreview`, `boundTurnResult`, `serializeBoundedJson`, `extractOrchestrationFailureText`, `buildOversizedReplyFeedback`, `buildOversizedReplyEvent` |
| New lifecycle exports (`packages/sdk/src/orchestration/lifecycle.ts`) | `writeBoundedKvValue`, `writeBoundedKvJson` |
| Session event (`session.oversized_reply`) | Reply shape: `{ sizeBytes, jsonBytes, limitBytes, model?, outputTokens?, finishReason?, trigger?: "size" | "output_token_limit" | "size_and_output_token_limit", attempt?, maxAttempts?, action: "asked_to_shorten" | "cut" }`. Field shape: `{ field, sizeBytes, limitBytes, action: "cut" }`. |
| Stored fallback JSON shapes | Command overflow: `{ id, cmd, error }`. Generic last-resort fallback (when non-string structure overflows): `{ truncated: true, originalBytes }`. |
| Formal verification cases | 3 new `SignalWait.tla` cases (`signal-wait.byte-overflow-safety`, `signal-wait.fault-byte-overflow-clear`, `signal-wait.witness-byte-overflow`) and 4 new `TurnConsistency.tla` directed cases (`tc.629-correction-safe`, `fault.629-swallow-corr-err`, `fault.629-restore-after-err`, `wit.629-correction-reached`). |
| New test suites | `packages/sdk/test/unit/kv-bounds.test.mjs`, `packages/sdk/test/local/oversized-reply-guard.test.js`, `packages/sdk/test/local/oversized-reply-feedback.test.js`, `packages/sdk/test/local/oversized-reply-correction-end.test.js`. |

## Rejected Alternatives and Quality Gates

| Alternative | Decision | Reason |
|---|---|---|
| Envelope-probe estimation inside activity (`RESP_BASE`) | Rejected | Diverged from frozen `1.0.89` projections (`waitStartedAt`, retry prefixes) and allowed 65 KB questions that overflowed the 61,440-byte answer queue. |
| Prefix-only truncation on error messages | Rejected | Dropped trailing ` 401 Unauthorized` and `Connection is closed` classifiers read by `turn.ts`. |
| Editing orchestration `1.0.90` in place | Rejected | Releases 0.8.29 and 0.8.30 ship `1.0.90`, so the edits are in `1.0.91`. |
| Model feedback on `wait`, `ask_user`, queued tools, or Workflow steps | Rejected | Risks losing tool endings or duplicating queued actions; fixed caps + `cut` events keep those paths deterministic. |

## Source References

| Area | Repository Path |
|---|---|
| Fixed-cap bounding module | `packages/sdk/src/kv-bounds.ts` |
| Activity feedback and `ask_user` bounding | `packages/sdk/src/managed-session.ts` |
| Activity exit guard and error-cut event | `packages/sdk/src/session-proxy.ts` |
| Orchestration `1.0.91` KV and status guards | `packages/sdk/src/orchestration/lifecycle.ts`, `packages/sdk/src/orchestration/signals.ts`, `packages/sdk/src/orchestration/queue.ts`, `packages/sdk/src/orchestration/turn.ts` |
| Signal validator bounds | `packages/sdk/src/session-signals.ts` |
| Orchestration failure text sync | `packages/sdk/src/management-client.ts`, `packages/sdk/src/client.ts` |
| Formal models | `docs/formal/session-signals/SignalWait.tla`, `docs/formal/session-consistency/TurnConsistency.tla` |
