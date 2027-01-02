# Issue 629 Test and Verification Spec

Status: All unit, PostgreSQL integration, real Copilot runtime, 5x stability, untouched-base failure, and formal TLC checks completed.

## Summary

Every acceptance check from issue 629 and Decision 2 has its own independent test case. Both behavioral local suites ran directly on untouched base `0dbc79bbc`. All 22 behavioral cases failed independently with zero import errors, while the 2 baseline/preservation probes passed on both base and fix as expected. Both `SignalWait.tla` and `TurnConsistency.tla` passed exhaustive TLC checking with result-derived invariants.

## Exact Test Commands and Results of the First Version

The pull request has the results on the present base. In the first version, `1.0.90` was the live version, so these runs used `1.0.90` where the tables now say `1.0.91`. The frozen cases ran on `1.0.89` only. The unit count is of the last commit of that version. The implementation report has the count of one commit before it.

| Suite Command | Scope | Result |
|---|---|---|
| `node --test packages/sdk/test/unit/kv-bounds.test.mjs packages/sdk/test/unit/durable-signals-v1.test.mjs packages/sdk/test/unit/orchestration-freeze-1-0-89.test.mjs packages/sdk/test/unit/orchestration-registry-modules.test.mjs` | Fixed caps vs duroxide `MAX_KV_VALUE_BYTES` and `MAX_FIFO_ITEM_BYTES`, head+tail errors, exact `cmd`, `questionCut`, signal invariants, `1.0.89` freeze, registry modules | 38/38 PASS |
| `npx vitest run packages/sdk/test/local/oversized-reply-guard.test.js packages/sdk/test/local/oversized-reply-feedback.test.js packages/sdk/test/local/fifo-queue-drain.test.js packages/sdk/test/local/model-error-step.test.js packages/sdk/test/local/inline-control-tools.test.js` | PG16 limits, `1.0.91` matrix, >65 KB choices, error classifiers, signal overflow, frozen `1.0.89` and `1.0.90` 3rd-retry error, and replay. Also covers Copilot feedback, FIFO queue, model-error step, and inline control tools. | 5/5 files, 345/345 PASS |
| 5x stability run (3 sequential + 2 concurrent): `npx vitest run packages/sdk/test/local/oversized-reply-feedback.test.js` | Real Copilot runtime stability under load | 5/5 runs (10/10 tests each, 0 flakes) |

## Untouched-Base Behavioral Failure Evidence (`0dbc79bbc`)

Running `oversized-reply-guard.test.js` (14 independent cases) and `oversized-reply-feedback.test.js` (10 independent cases) on an untouched worktree of base `0dbc79bbc84c3205b5ffde9a289e4ebef28f3827`:

| # | Independent Test Case | Exact Result on Untouched Base `0dbc79bbc` | Fix Result |
|---|---|---|---|
| 1 | Live duroxide 65,536 KV and 262,144 customStatus probe | PASS on base (confirms real duroxide ceilings) | PASS |
| 2 | `completed`: 300 KB escaped UTF-8 reply on PG16 `1.0.91` | `Error: Orchestration failed: KV value for key 'response.latest' (640103 bytes) exceeds limit (65536 bytes)` | PASS |
| 3 | `wait`: 300 KB content and 300 KB reason on PG16 `1.0.91` | `Error: Orchestration failed: Custom status size (640168 bytes) exceeds limit (262144 bytes)` | PASS |
| 4 | `signal_wait`: 300 KB content and 300 KB reason on PG16 `1.0.91` | `Error: Orchestration failed: KV value for key 'response.latest' (1280114 bytes) exceeds limit (65536 bytes)` | PASS |
| 5 | `input_required question`: 300 KB question + `['A','B']` answered with `'A'` | `Error: Orchestration failed: Custom status size (640165 bytes) exceeds limit (262144 bytes)` | PASS |
| 6 | `input_required choices`: short question + >65,536 bytes of choices (`10 × 7 KB`) | `Error: Orchestration failed: KV value for key 'response.latest' (70271 bytes) exceeds limit (65536 bytes)` | PASS |
| 7 | `error`: 300 KB error turn + single field-only `message` cut event | `Error: Orchestration failed: Custom status size (640106 bytes) exceeds limit (262144 bytes)` | PASS |
| 8 | `error classifiers`: 15 KB errors ending in ` 401 Unauthorized` and `Connection is closed` on `1.0.89`, `1.0.90` & `1.0.91`; and an error where the cut falls inside `9401`, which takes the normal retry | PASS on base (verifies 12 KiB head+tail cut preserves exact base retry/auth classification) | PASS |
| 9 | `command response`: ~80 KB unknown-command echo keeping exact `cmd` | `AssertionError: expected 80114 to be less than or equal to 65536` | PASS |
| 10 | `signal index overflow` (no wait armed; at signal 21 the index is 65,546 bytes and the view 65,466 bytes) | `Error: KV value for key 'signalbuf.index' (65546 bytes) exceeds limit (65536 bytes)` | PASS |
| 11 | `signal view-only overflow`: 32 valid entries + wait view > 65,536B | `Error: KV value for key 'signals.state.v1' (65636 bytes) exceeds limit (65536 bytes)` | PASS |
| 12 | `frozen 1.0.89 and 1.0.90`: real handler 300 KB completed, wait reason, 3rd-attempt error, early error cut event | `Error: Orchestration failed: KV value for key 'response.latest' (640103 bytes) exceeds limit (65536 bytes)` | PASS |
| 13 | `failed orchestration`: sync cleaned bounded `last_error` into `sessions` row | `TypeError: .toMatch() expects to receive a string, but got undefined` | PASS |
| 14 | `frozen 1.0.89 and 1.0.90 replay`: worker replacement + full-data history check | `Error: Orchestration failed: KV value for key 'response.latest' (640103 bytes) exceeds limit (65536 bytes)` | PASS |
| 15 | Plain completed 300 KB reply feedback + `asked_to_shorten` before send | `AssertionError: expected 'repeated-line\n…' to be 'Short summary: details saved to artifact.'` | PASS |
| 16 | Repeated oversized plain replies stop after 2 tries with transcript marker | `AssertionError: expected 330002 to be less than or equal to 53248` | PASS |
| 17 | Output token limit (`finish_reason: length`) recovery and 2-try cap | `AssertionError: expected 'Partial reply part 3...' to be 'Complete concise reply.'` | PASS |
| 18 | Rejected token-limit correction (1 event, 1 marker) + post-send `failTurn` | `AssertionError: expected 'Partial length-limited reply' to match /output token limit/i` | PASS |
| 19 | `wait` turn with 300 KB reply and reason: no feedback, reply + field-only `cut` | `AssertionError: expected 'repeated-line\n…' to match /transcript/i` | PASS |
| 20 | `signal_wait` turn with 300 KB reply: no feedback, `cut` event | `AssertionError: expected 'repeated-line\n…' to match /transcript/i` | PASS |
| 21 | `ask_user` cuts before `session.input_required_started`, field-only events (including note-induced question cut) | `AssertionError: expected 330002 to be less than or equal to 24576` | PASS |
| 22 | Queued `cron` suppresses feedback, keeps `cron` once, reply + field `cut` | `AssertionError: expected 'repeated-line\n…' to match /transcript/i` | PASS |
| 23 | Workflow agent step and `QUESTION FOR PARENT`: no feedback, `cut` event | `AssertionError: expected 'repeated-line\n…' to match /transcript/i` | PASS |
| 24 | Sub-agent plain reply feedback and parent 600-char digest marker | `AssertionError: expected 'repeated-line\n…' to be 'Concise child result.'` | PASS |

## Formal Verification Results (TLC)

Checked with Adoptium OpenJDK 21 and `tla2tools.jar` v1.7.4 (`SHA256SUMS` verified for both packets).

### `docs/formal/session-signals/` (`run-tlc.sh`: 11 cases total — 8 existing + 3 new)

| Case ID | Module & Kind | Expected | Actual TLC Result | States Generated / Distinct |
|---|---|---|---|---|
| `signal-wait.safety` | `SignalWait` (existing promise) | PASS | PASS | 2,690,703 / 162,112 |
| `signal-wait.fault-gate` | `SignalWait` (existing fault) | Violate `Inv_GateNotBypassedBySignal` | Violated `Inv_GateNotBypassedBySignal` | 1,465 / 501 |
| `signal-wait.fault-digest-timeout` | `SignalWait` (existing fault) | Violate `Inv_TimedWaitKeepsTimeout` | Violated `Inv_TimedWaitKeepsTimeout` | 375 / 192 |
| `signal-wait.witness-race` | `SignalWait` (existing witness) | Violate `W_SignalWinsRace` | Violated `W_SignalWinsRace` | 392 / 193 |
| `webhook-coalescing.safety` | `WebhookCoalescing` (existing promise) | PASS | PASS | 96 / 37 |
| `webhook-coalescing.fault-orphan` | `WebhookCoalescing` (existing fault) | Violate `Inv_AtMostOneLiveSession` | Violated `Inv_AtMostOneLiveSession` | 73 / 33 |
| `webhook-coalescing.fault-self-follow` | `WebhookCoalescing` (existing fault) | Violate `Inv_CreatorNeverSelfFollows` | Violated `Inv_CreatorNeverSelfFollows` | 33 / 18 |
| `webhook-coalescing.witness-coalesce` | `WebhookCoalescing` (existing witness) | Violate `W_FollowerCoalesced` | Violated `W_FollowerCoalesced` | 33 / 17 |
| `signal-wait.byte-overflow-safety` | `SignalWait` (new promise) | PASS | PASS | 4,400,341 / 241,376 |
| `signal-wait.fault-byte-overflow-clear` | `SignalWait` (new fault) | Violate `Inv_AcceptedSignalNotErased` | Violated `Inv_AcceptedSignalNotErased` | 84 / 55 |
| `signal-wait.witness-byte-overflow` | `SignalWait` (new witness) | Violate `W_ByteOverflowEvictsOldest` | Violated `W_ByteOverflowEvictsOldest` | 24 / 22 |

### `docs/formal/session-consistency/` (4 new directed cases on `TurnConsistency.tla`)

These are the results on the present base. The fourth case came with the later corrections.

| Case ID | Kind | Expected | Actual TLC Result | States Generated / Distinct |
|---|---|---|---|---|
| `tc.629-correction-safe` | Promise (25 safety invariants under err/stop/rt/crash) | PASS | PASS | 90,482 / 49,748 |
| `fault.629-swallow-corr-err` | Deliberate fault (`at[w].res` result check) | Violate `Inv_CorrNeverSwallowsErr` | Violated `Inv_CorrNeverSwallowsErr` | 34 / 32 |
| `fault.629-restore-after-err` | Deliberate fault (the failure comes as an event, then idle) | Violate `Inv_CorrNeverSwallowsErr` | Violated `Inv_CorrNeverSwallowsErr` | 40 / 38 |
| `wit.629-correction-reached` | Non-vacuity witness (committed `head` after `Cas`) | Violate `W_NoCorr629` | Violated `W_NoCorr629` | 31 / 28 |

### Pre-Existing Model Failure Follow-Up

An exploratory lock-loss case (`tc.629-correction-lock`: activity lock loss combined with an error under `BLock = 1`) violated `Inv_StaleLeavesNewerRow`. That same violation reproduces on the base model without `"corr629"` enabled, so it is tracked as a pre-existing model follow-up outside issue 629.
