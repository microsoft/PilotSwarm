# Design Specification: Fail Closed on Pre-Send Status Read Errors (Issue #435)

**Status:** Proposed  
**Issue:** `microsoft/PilotSwarm#435`  
**Base Commit:** `f7e250c36` (`origin/main`)

`PilotSwarmClient._syncTurnCursors` snapshots durable turn cursors before sending a prompt, but catches every `getStatus` error and keeps stale cursors. On a transient database or transport error, `sendAndWait` enqueues the prompt and can return an earlier turn's reply. This change retries `getStatus` briefly, throws on persistent failure before enqueueing, corrects the comments, and leaves `resumeSession` safe.

## Problem Before vs After

| Aspect | Before (`f7e250c36`) | After This Fix |
|---|---|---|
| Missing orchestration (`NotFound`) | Returns `{ status: "NotFound", customStatusVersion: 0 }`, sets zero cursors. | Unchanged; zero cursors without retries or errors. |
| Transient `getStatus` error | Catch swallows error; old cursors stay stale; `sendAndWait` returns an earlier reply. | Retries `getStatus` after `50 ms` and `150 ms`; recovers live cursors and returns the new reply. |
| Persistent `getStatus` error | Catch swallows error; prompt enqueues; `sendAndWait` returns an earlier reply. | Rethrows after 3 attempts; fails before `enqueueEvent` so the caller can retry safely. |
| `resumeSession` catch | Comment claims first poll may see a stale response. | Best-effort pre-seed only; every `send` and `sendAndWait` strictly resyncs before enqueueing. |
| Corrupt `customStatus` JSON | Catch swallows `SyntaxError`; stale cursors remain. | Throws `SyntaxError` immediately before mutating any cursor map or enqueueing. |

## Glossary

| Term | Definition |
|---|---|
| Turn cursor | The client's per-orchestration triple (`lastSeenStatusVersion`, `lastSeenIteration`, `lastSeenResponseVersion`). |
| Pre-send sync | The `_syncTurnCursors` call at the start of `_startAndWait` and `_startTurn`. |
| Stale reply | A completed response from an earlier turn whose `responseVersion` exceeds a stale client cursor. |
| Pending session | A catalog session row whose Duroxide orchestration has not started yet. |

## Current Behavior and Root Cause

`PilotSwarmClient` stores three per-orchestration maps to ignore responses produced before the current prompt. `_startAndWait` and `_startTurn` both call `_syncTurnCursors` before `_ensureOrchestrationAndSend`. Inside `_syncTurnCursors`, a `try / catch` wraps `duroxideClient.getStatus(orchestrationId)` and ignores all errors.

The existing comment assumes a new session throws from `getStatus`. Verification against `duroxide` `0.2.4` disproves that assumption:

- `client.getStatus("session-does-not-exist")` resolves to `{"status":"NotFound","customStatusVersion":0}`.
- `client.getInstanceInfo("session-does-not-exist")` rejects with `get_instance_info: Instance session-does-not-exist not found`.

Because `getStatus` never throws for a missing instance, the catch block only hides real read failures. When a read fails, the three maps keep their prior values (or default to `0`, `-1`, `0`). If another client or fire-and-forget `send()` already completed turn 4, `_waitForTurnResult` immediately sees `responseVersion: 4 > 0` and returns turn 4's reply.

```text
Caller -> sendAndWait("new prompt")
  -> _syncTurnCursors() -> getStatus() throws -> swallowed (cursor stays 0)
  -> _ensureOrchestrationAndSend() -> enqueues "new prompt"
  -> _waitForTurnResult() -> sees durable responseVersion=4 > 0 -> returns earlier reply
```

## Chosen Design

<svg viewBox="0 0 820 260" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Pre-send cursor sync flow">
  <rect width="820" height="260" rx="8" fill="#0d1117" stroke="#30363d"/>
  <rect x="24" y="34" width="150" height="56" rx="6" fill="#161b22" stroke="#79c0ff"/>
  <text x="99" y="58" fill="#e6edf3" font-size="13" text-anchor="middle" font-family="sans-serif">send / sendAndWait</text>
  <text x="99" y="76" fill="#8b949e" font-size="11" text-anchor="middle" font-family="sans-serif">calls _syncTurnCursors</text>

  <line x1="174" y1="62" x2="218" y2="62" stroke="#79c0ff" stroke-width="2"/>
  <rect x="218" y="34" width="176" height="56" rx="6" fill="#161b22" stroke="#79c0ff"/>
  <text x="306" y="58" fill="#e6edf3" font-size="13" text-anchor="middle" font-family="sans-serif">getStatus(orchId)</text>
  <text x="306" y="76" fill="#8b949e" font-size="11" text-anchor="middle" font-family="sans-serif">up to 3 attempts (0, 50, 150 ms)</text>

  <line x1="394" y1="62" x2="452" y2="62" stroke="#56d364" stroke-width="2"/>
  <text x="423" y="52" fill="#56d364" font-size="11" text-anchor="middle" font-family="sans-serif">ok</text>
  <rect x="452" y="34" width="166" height="56" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="535" y="58" fill="#e6edf3" font-size="13" text-anchor="middle" font-family="sans-serif">Parse &amp; set cursors</text>
  <text x="535" y="76" fill="#8b949e" font-size="11" text-anchor="middle" font-family="sans-serif">NotFound -&gt; 0, -1, 0</text>

  <line x1="618" y1="62" x2="658" y2="62" stroke="#56d364" stroke-width="2"/>
  <rect x="658" y="34" width="138" height="56" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="727" y="58" fill="#e6edf3" font-size="13" text-anchor="middle" font-family="sans-serif">Enqueue prompt</text>
  <text x="727" y="76" fill="#8b949e" font-size="11" text-anchor="middle" font-family="sans-serif">&amp; wait if requested</text>

  <line x1="306" y1="90" x2="306" y2="162" stroke="#ffa657" stroke-width="2"/>
  <text x="364" y="130" fill="#ffa657" font-size="11" text-anchor="middle" font-family="sans-serif">error after 3 tries or abort</text>
  <rect x="200" y="162" width="212" height="62" rx="6" fill="#161b22" stroke="#ffa657"/>
  <text x="306" y="187" fill="#e6edf3" font-size="13" text-anchor="middle" font-family="sans-serif">Rethrow before enqueue</text>
  <text x="306" y="207" fill="#8b949e" font-size="11" text-anchor="middle" font-family="sans-serif">Zero side effects; caller retries</text>

  <rect x="452" y="162" width="344" height="62" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="624" y="187" fill="#e6edf3" font-size="13" text-anchor="middle" font-family="sans-serif">resumeSession() catch stays best-effort</text>
  <text x="624" y="207" fill="#8b949e" font-size="11" text-anchor="middle" font-family="sans-serif">wait() requires send(); every send resyncs strictly</text>
</svg>

### 1. Strict Retry-Then-Throw in `_syncTurnCursors`

1. If `this.duroxideClient` is missing or has no `getStatus` method, return early. This keeps partial test doubles working without changing existing tests.
2. Check `signal` before starting and during retry sleeps via `sleepWithAbort`.
3. Call `this.duroxideClient.getStatus(orchestrationId)` up to 3 times using fixed retry delays `[50, 150]` milliseconds.
4. Reject a non-object return value inside the retry loop so empty transport responses also retry and fail closed.
5. If `this.duroxideClient` disappears mid-retry because `stop()` ran, throw immediately instead of returning silently.
6. After `getStatus` resolves, parse `orchStatus.customStatus` before updating the three maps. That avoids partial cursor updates if `JSON.parse` throws.

### 2. Why `resumeSession` Cannot Return a Stale Reply

Every reader of `lastSeenStatusVersion`, `lastSeenIteration`, and `lastSeenResponseVersion` was audited across `packages/`. Only `_waitForTurnResult` reads those three maps. Its only public entry points are:

| Public Method | Precondition Before `_waitForTurnResult` | Can `resumeSession` Catch Cause a Stale Reply? |
|---|---|---|
| `session.sendAndWait()` | Calls `_syncTurnCursors` strictly before enqueue and wait. | No. Cursors are overwritten strictly or the call throws. |
| `session.send()` then `session.wait()` | `_startTurn` calls `_syncTurnCursors` strictly before enqueue and before setting `lastOrchestrationId`. | No. Failed sync throws and leaves `lastOrchestrationId` unchanged (unset on a fresh handle). |
| `session.wait()` alone | Throws `No pending turn. Call send() first.` when `lastOrchestrationId` is undefined. | No. Fresh handles from `resumeSession` start with `lastOrchestrationId = undefined`. |
| `session.on()` / `getMessages()` | Reads CMS `session_events` via `lastSeenSeq`. | No. Does not use turn cursors. |

`resumeSession` calls `getInstanceInfo(orchestrationId)` in `Promise.all` with `getStatus(orchestrationId)`. Because `getInstanceInfo` throws not-found on pending sessions, `resumeSession` must keep its `try / catch` fallback to the catalog row. Its comments are updated to remove the outdated claim about stale responses on first poll.

## Worked Examples

### Example A: Transient Read Error on a Reused Handle

1. Client has `lastSeenResponseVersion = 0`. Durable status has `customStatusVersion: 9`, `iteration: 4`, `responseVersion: 4`.
2. Caller runs `session.sendAndWait("What changed?")`.
3. Attempt 1 of `getStatus` throws `Error("connection reset")`.
4. `_syncTurnCursors` waits `50 ms` and runs attempt 2.
5. Attempt 2 succeeds with `responseVersion: 4`. Client sets cursors to `(9, 4, 4)`.
6. Prompt enqueues. `_waitForTurnResult` ignores version `4` and returns version `5`.

### Example B: Persistent Database Outage

1. Caller runs `session.sendAndWait("What changed?")`.
2. `getStatus` throws on attempts 1, 2, and 3 (`0 ms`, `+50 ms`, `+150 ms`).
3. `_syncTurnCursors` rethrows the error. `_ensureOrchestrationAndSend` never runs.
4. No orchestration starts, no prompt enqueues, and no earlier reply returns.
5. Once the database recovers, the caller retries `sendAndWait` safely.

## Rejected Alternatives

| Alternative | Why Rejected |
|---|---|
| Throw from `resumeSession` on `getStatus` / `getInstanceInfo` error | `getInstanceInfo` throws not-found for pending sessions. Throwing would break valid `resumeSession` calls before the first send. |
| Remove `typeof duroxideClient.getStatus !== "function"` guard | Three existing SDK tests stub `duroxideClient` with only `startOrchestrationVersioned` and `enqueueEvent` to test non-status behavior. Compatibility rules prohibit editing existing tests. |
| Add configurable retry-count or delay options to `PilotSwarmClientOptions` | Unasked configuration surface. Fixed `[50, 150] ms` delays keep the fix minimal and predictable. |
| Change `WebPilotSwarmSession._seedTurnCursors` in the same PR | Issue #435 names only `client.ts`. `getSessionStatus` wraps the same `NotFound`-returning `getStatus`, so the web client carries the same defect and is tracked as a follow-up. |

## Compatibility and Risks

- **Public surface:** Zero changes to SDK exports, method signatures, return types, options, events, or stored state.
- **Orchestration and storage:** Zero SQL migrations and zero orchestration version changes.
- **Latency impact:** Zero overhead on healthy reads and `NotFound` reads. At most `200 ms` total wait before failing on a persistent `getStatus` outage.
- **Risk of partial mocks:** Guarding on `typeof this.duroxideClient.getStatus !== "function"` preserves compatibility with existing unit-test doubles that omit `getStatus`. Every real `duroxide` client exposes `getStatus`.

## Source References

| Claim | Repository | Location | Commit |
|---|---|---|---|
| `_syncTurnCursors` catches all `getStatus` errors | `pilotswarm` | `packages/sdk/src/client.ts:603-623` | `f7e250c36` |
| `resumeSession` catches `getInstanceInfo` + `getStatus` | `pilotswarm` | `packages/sdk/src/client.ts:551-601` | `f7e250c36` |
| `_startAndWait` and `_startTurn` call `_syncTurnCursors` before enqueue | `pilotswarm` | `packages/sdk/src/client.ts:1170-1204` | `f7e250c36` |
| `_waitForTurnResult` reads turn cursors and compares `responseVersion` | `pilotswarm` | `packages/sdk/src/client.ts:1500-1615` | `f7e250c36` |
| `PilotSwarmSession.wait` requires `lastOrchestrationId` from `send` | `pilotswarm` | `packages/sdk/src/client.ts:1722-1735` | `f7e250c36` |
| `duroxide` `getStatus` returns `NotFound` without throwing | `pilotswarm` | `packages/sdk/src/sweeper-tools.ts:54-69` | `f7e250c36` |
| Existing unit tests stubbing `duroxideClient` without `getStatus` | `pilotswarm` | `packages/sdk/test/unit/client-lineage-restoration.test.mjs:16-19` | `f7e250c36` |
| Existing unit test stubbing `duroxideClient` without `getStatus` | `pilotswarm` | `packages/sdk/test/unit/session-agent-binding-lifecycle.test.mjs:533-536` | `f7e250c36` |
| Existing local test stubbing `duroxideClient` without `getStatus` | `pilotswarm` | `packages/sdk/test/local/session-proxy-config.test.js:119-131` | `f7e250c36` |
