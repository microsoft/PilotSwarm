# Issue 629 Implementation Spec

Status: Implemented on `main` after release 0.8.30, in session orchestration `1.0.91`.

## Summary

The product change touches 9 files in `packages/sdk/src/`, without the frozen copy of `1.0.90`. A single module (`kv-bounds.ts`) owns fixed-cap binary-search truncation, head-plus-tail error truncation, and exact choice preservation. It also owns the three-case orchestration last guard, parent preview preservation, and failure-text sanitization. Existing `cms.ts` and `session-manager.ts` files are unchanged.

## File Ownership and Change Map

| File | Responsibility | Key Invariant |
|---|---|---|
| `packages/sdk/src/kv-bounds.ts` | Fixed caps (`52/8/48/12/24/24 KiB`), `truncateJsonString`, `truncateErrorMessage` (head + last 1 KiB), `boundQuestionAndChoices` (`questionCut: qCut`), `boundTurnResult`, three-case `serializeBoundedJson` (exact `id` and `cmd`), `boundParentPreview`, `extractOrchestrationFailureText`, feedback and event builders. | Never cuts inside a UTF-16 surrogate pair; never alters choices or command `cmd`; three-case last guard leaves values `<=` real limit unchanged. |
| `packages/sdk/src/managed-session.ts` | Bounds `question`/`choices` inside `ask_user` before `session.input_required_started`; runs single reply-size feedback loop after existing follow-ups (checks `pendingActions` and `queuedActions`; settles rejected corrections once); emits reply vs field-only events. | Identical bounded question in event, queue, and orchestration; at most 2 tries per turn; zero model metadata on field-cut events. |
| `packages/sdk/src/session-proxy.ts` | Calls `boundAndRecordErrorCut` before `runTurnCommit` and at shared `observeRunTurn` return. | Protects frozen `1.0.89` turns (`completed`, `wait`, 3rd-attempt `error`) and early error returns, emitting one field-only `message` cut event with zero duplication at the second guard. |
| `packages/sdk/src/orchestration/lifecycle.ts` | Exports `writeBoundedKvValue` and `writeBoundedKvJson`; routes `response.latest`, `command.response.<id>`, `meta.responseVersion`/`meta.commandVersion`, and `customStatus`; applies `boundParentPreview` on 600-char child digests. | Every KV write `<= 65,536` bytes; every custom status `<= 262,144` bytes. |
| `packages/sdk/src/orchestration/signals.ts` | Evicts oldest signals via `drop_oldest` in `receiveSignalMessage` only when `signalbuf.index` or `signals.state.v1` exceeds 65,536 bytes; writes index, view, and `signalbuf.<seq>` through `writeBoundedKvJson`. | Preserves `nextSeq`, `pendingWait`, and `bufferedCount`; never clears valid buffers. |
| `packages/sdk/src/orchestration/queue.ts` | Writes `fifo.<n>` buckets via `writeBoundedKvJson`. | Bucket JSON stays within 65,536 bytes. |
| `packages/sdk/src/orchestration/turn.ts` | Applies `boundParentPreview` when forwarding child completions to parents. | Truncation marker survives into parent notifications and digests. |
| `packages/sdk/src/management-client.ts` | Syncs terminal orchestration failure text to `sessions.last_error` via `extractOrchestrationFailureText`. | Preserves authoritative workflow terminal row errors and retired-version errors; strips NUL and clips at 4 KiB. |
| `packages/sdk/src/client.ts` | Applies `extractOrchestrationFailureText` in `_getSessionInfo`. | Client and management views return identical cleaned failure text. |

## Formal Model Correspondence

Both formal specifications derive every checked property directly from actual step results rather than fault-only flags:

| Model | Code Anchor | Result-Derived Check |
|---|---|---|
| `docs/formal/session-signals/SignalWait.tla` (`ReceiveSignal`) | `packages/sdk/src/orchestration/signals.ts` (`receiveSignalMessage`) | `emptyAfterReceive' = (Len(nextBuf) = 0)` and `byteEvicted' = (byteEvicted \/ Len(nextBuf) < Len(appended))` are derived strictly from `nextBuf`. |
| `docs/formal/session-consistency/TurnConsistency.tla` (`RunToCorr`, `CorrOk`, `CorrErr`, `CorrErrEvent`, `CorrNoText`, `CorrStop`, `CorrCut`, `CorrDead`) | `packages/sdk/src/managed-session.ts` (`runTurn` reply-size feedback loop) | `Inv_CorrNeverSwallowsErr` checks `at[w].ce => at[w].res # "ok"` from actual step result `at[w].res`; `W_NoCorr629` fires only after `Cas` commits the turn to `head`. |

## History Cleanup Evidence and Tag Check

| Check | Measured Result |
|---|---|
| `@github/copilot-sdk@1.0.34` | Read-only `getMessages`; no single-message delete or replace RPC. |
| `@microsoft/copilot-sdk@2.0.6` | Append-only `importConversation`; no single-message delete or replace RPC. |
| Release tag check (`git tag`) | `v0.8.29` and `v0.8.30` ship orchestration `1.0.90`, so the edits are in `1.0.91` and `1.0.90` is frozen. |
