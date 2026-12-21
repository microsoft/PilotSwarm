# Issue #396 Design Specification: Bounded Teardown Disconnects and Idle-Stop Residuals

**Status:** Proposed  
**Issue:** microsoft/PilotSwarm#396  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

This design bounds every session teardown disconnect under one shared deadline with background-shell cancellation. It also stops cold state resets from creating unused clients and prevents cold vision lookups for workspace sessions from starting throwaway runtimes. All changes stay internal to the SDK worker runtime and preserve every public surface and existing test.

---

## Glossary

Each term below keeps one meaning across all three specifications.

| Term | Definition |
|---|---|
| **Teardown** | Dropping an in-memory `ManagedSession` handle after cancelling its background tasks and disconnecting its SDK session. |
| **Shared teardown deadline** | One wall-clock budget (`WORKSPACE_RELEASE_DEADLINE_MS`, 20 s) shared across shell cancellation and SDK disconnect. |
| **Pooled client** | A `CopilotClient` stored in `SessionManager.clients`, keyed by transport, token, and optional workspace root. |
| **Pool key** | The composite string key `"[byok-openai\0]<token>[\0workspace-root:<root>]"` used in `SessionManager.clients`. |
| **Cold state reset** | Calling `_resetSessionState` or `_resetSessionStateForEpoch` after idle-stop removed the session's pooled client. |
| **Cold vision lookup** | Calling `getModelVisionInfo` for a session whose pool key is not yet recorded in `sessionClientKeys`. |

---

## Problem Before vs After

Three gaps remain after the idle-runtime stop work on `SessionManager`.

| Area | Current Behavior (`origin/main`) | Target Behavior |
|---|---|---|
| **Teardown disconnects** | Ten teardown paths bound shell cancellation at 20 s, then await `destroy()` with no timeout. A hung runtime blocks the session lock forever. | Every teardown path shares one 20 s deadline across cancellation and disconnect. Past the deadline, the manager forgets the handle and detaches the pending disconnect. |
| **Cold state resets** | `_resetSessionState` and `_resetSessionStateForEpoch` call `_leasedClientForSession`, which creates and pools an unused `CopilotClient` before skipping `deleteSession`. | Both resets look up an active pooled client without creating one. If none exists or none started, both skip `deleteSession` with zero client allocation. |
| **Cold vision lookups** | `getModelVisionInfo` resolves only the credential token when `sessionClientKeys` has no entry. A workspace session starts a bare-token runtime that turns never use. | `getModelVisionInfo` resolves the same pool key `getOrCreate` uses, including the workspace root. If no client exists for that key, it reuses any started pooled client for the same credential. |

---

## Architecture and Teardown Flow

Every session teardown runs under the per-session lock. Sharing one deadline across shell cancellation, disconnect, and reset `deleteSession` bounds the teardown step to one 20 s budget.

<svg viewBox="0 0 820 220" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Shared teardown deadline flow">
  <rect width="820" height="220" rx="10" fill="#0d1117" stroke="#30363d"/>
  <text x="24" y="34" fill="#e6edf3" font-family="ui-sans-serif,system-ui" font-size="15" font-weight="600">Shared Teardown Deadline (20 s Budget)</text>
  <rect x="24" y="56" width="175" height="62" rx="8" fill="#161b22" stroke="#79c0ff"/>
  <text x="40" y="82" fill="#79c0ff" font-family="ui-sans-serif,system-ui" font-size="13" font-weight="600">1. Compute deadline</text>
  <text x="40" y="102" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11">now + 20_000 ms</text>
  <line x1="199" y1="87" x2="229" y2="87" stroke="#8b949e" stroke-width="2"/>
  <rect x="229" y="56" width="185" height="62" rx="8" fill="#161b22" stroke="#79c0ff"/>
  <text x="245" y="82" fill="#79c0ff" font-family="ui-sans-serif,system-ui" font-size="13" font-weight="600">2. Cancel shells</text>
  <text x="245" y="102" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11">_cancelSessionShells</text>
  <line x1="414" y1="87" x2="444" y2="87" stroke="#8b949e" stroke-width="2"/>
  <rect x="444" y="56" width="180" height="62" rx="8" fill="#161b22" stroke="#56d364"/>
  <text x="460" y="82" fill="#56d364" font-family="ui-sans-serif,system-ui" font-size="13" font-weight="600">3. Bounded destroy</text>
  <text x="460" y="102" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11">remaining = max(0, dl-now)</text>
  <line x1="624" y1="87" x2="654" y2="87" stroke="#8b949e" stroke-width="2"/>
  <rect x="654" y="56" width="142" height="62" rx="8" fill="#161b22" stroke="#ffa657"/>
  <text x="670" y="82" fill="#ffa657" font-family="ui-sans-serif,system-ui" font-size="13" font-weight="600">4. Forget handle</text>
  <text x="670" y="102" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11">_forgetWarmSession</text>
  <rect x="24" y="140" width="772" height="58" rx="8" fill="#161b22" stroke="#30363d"/>
  <text x="40" y="164" fill="#ffa657" font-family="ui-sans-serif,system-ui" font-size="12" font-weight="600">Past deadline:</text>
  <text x="138" y="164" fill="#e6edf3" font-family="ui-sans-serif,system-ui" font-size="12">Attach disconnecting.catch(() =&gt; {}), emit warning trace, drop handle, and release session lock.</text>
  <text x="40" y="185" fill="#79c0ff" font-family="ui-sans-serif,system-ui" font-size="12" font-weight="600">Pre-deadline error:</text>
  <text x="166" y="185" fill="#e6edf3" font-family="ui-sans-serif,system-ui" font-size="12">Swallowed on recovery teardowns; rethrown on destroySession so existing callers keep error visibility.</text>
</svg>

---

## Detailed Design

### 1. Bounded Teardown Disconnects

Every teardown in the issue table moves onto `_cancelAndDisconnect` or shares one wall-clock `teardownDeadline` in `_dehydrateUnlocked`.

| Teardown Path | Current Behavior | New Behavior | Error Handling |
|---|---|---|---|
| `destroySession` | Unbounded `existing?.destroy()` | `_cancelAndDisconnect(..., { rethrowDisconnectError: true })` | Rethrows pre-deadline disconnect error; resolves after forgetting handle on timeout. |
| `_resetSessionState` | `try { await existing.destroy(); } catch {}` | `_cancelAndDisconnect` plus bounded `deleteSession` on one 20 s deadline | Swallows error and timeout; skips `deleteSession` if deadline expired; forgets handle. |
| `_resetSessionStateForEpoch` | `try { await existing.destroy(); } catch {}` | `_cancelAndDisconnect` plus bounded `deleteSession` on one 20 s deadline | Swallows error and timeout; skips `deleteSession` if deadline expired; forgets handle. |
| `getOrCreate` client change | `try { await existingWarm.destroy(); } catch {}` | `_cancelAndDisconnect(sessionId, existingWarm, "a client change")` | Swallows error and timeout; forgets handle. |
| `getOrCreate` runtime loss | `try { await existing.destroy(); } catch {}` | `_cancelAndDisconnect(sessionId, existing, "a runtime loss")` | Swallows error and timeout; forgets handle. |
| `getOrCreate` epoch start | Uncaught `await existing.destroy()` | `_cancelAndDisconnect(sessionId, existing, "an epoch start")` | Swallows error and timeout; always forgets handle. |
| `getOrCreate` rebind | Uncaught `await existing.destroy()` | `_cancelAndDisconnect(sessionId, existing, "a rebind")` | Swallows error and timeout; always forgets handle. |
| `dropWarmSession` | `try { await existing.destroy(); } catch {}` | `_cancelAndDisconnect(sessionId, existing, "a hydrate")` | Swallows error and timeout; forgets handle. |
| `invalidateWarmSession` (no deadline) | `_cancelSessionShells` + unbounded `destroy()` | `_cancelAndDisconnect(..., deadlineMs > 0 ? deadlineMs : WORKSPACE_RELEASE_DEADLINE_MS)` | Propagates `_cancelSessionShells` throw; swallows disconnect error/timeout; forgets handle in `finally`. |
| `_dehydrateUnlocked` Phase 1 | `_cancelSessionShells` + 3 unbounded `destroy()` retries | One `teardownDeadline` over cancel, destroy retries, retry resume, and retry sleep | Retries fast failures up to 3 attempts while budget remains; stops immediately when deadline expires; proceeds to Phase 2 store persistence. |

**Why `destroySession` preserves pre-deadline disconnect errors:** An existing contract test verifies that `destroySession` rejects when `disconnect()` throws an error, while still clearing caches in `finally`. Tracking a boolean `disconnectFailed` flag inside `_cancelAndDisconnect` distinguishes a pre-deadline rejection from a deadline expiration without message matching.

**Worked example — hung disconnect during `getOrCreate` rebind:**
1. Session `s1` is warm on model `A`.
2. Turn 1 requests model `B`, triggering the rebind branch inside `getOrCreate`.
3. `_cancelAndDisconnect` sets `deadline = t0 + 20_000`.
4. Shell cancel finishes at `t0 + 50 ms`.
5. `existing.destroy({ deadline })` hangs on `session.disconnect()`.
6. At `t0 + 20_000`, `withWorkspaceDeadline` fires, detaches `disconnecting.catch(() => {})`, and logs a warning.
7. `_forgetWarmSession("s1")` drops the old handle, and `getOrCreate` resumes `s1` on model `B`.

**Worked example — `dehydrate` with fast failure vs hung disconnect:**
1. Fast failure: attempt 1 rejects at `t0 + 20 ms`. Because `19_980 ms` remain, `_dehydrateUnlocked` resumes from local files, sleeps `500 ms`, and retries attempt 2 inside the same `teardownDeadline`.
2. Hung disconnect: attempt 1 hangs until `t0 + 20_000`. `withWorkspaceDeadline` fires, detaches the pending promise, records `lastDestroyError`, forgets the warm handle, sees `Date.now() >= teardownDeadline`, skips attempts 2 and 3, and proceeds to Phase 2 persistence.

### 2. Cold State Reset Without Creating a Client

`_resetSessionState` and `_resetSessionStateForEpoch` replace `_leasedClientForSession` with a read-only pool lookup helper, `_leasedPooledClientForSession`.

| Condition | Lookup Result | Action |
|---|---|---|
| Warm handle ran on a live, pooled, non-retiring client | Returns `{ client, release }` | Leases client, awaits `_clientStarted(client)`, calls `deleteSession` if started, releases lease. |
| `sessionClientKeys` (or default token) maps to a live, pooled, non-retiring client | Returns `{ client, release }` | Leases client, awaits `_clientStarted(client)`, calls `deleteSession` if started, releases lease. |
| Pooled client is absent (idle-stopped or cold worker), lost, or retiring | Returns `null` | Skips `deleteSession` without calling `ensureClient`. Local files and store state still delete. |

**Key canonicalization rule:** `sessionClientKeys` stores `userGithubToken || ""`, while `this.clients` stores the resolved worker default token when `userGithubToken` is absent. `_lookupPooledClient(key)` checks `this.clients.get(key)` first, then canonicalizes an empty token to `_resolveDefaultGitHubToken()` before checking `this.clients` again.

### 3. Cold Vision Lookup for Workspace Sessions

`getModelVisionInfo(modelRef, opts)` adds an optional `workspaceRoot?: string` field on `opts` and updates client selection for cold sessions.

| Priority | Source | Pool Key / Client Chosen |
|---|---|---|
| 1 | Session has an active warm client (`warmSessionClients`) | Use that warm client and its pool key. |
| 2 | Session has a recorded key in `sessionClientKeys` (and no explicit `opts.workspaceRoot` override for a cold session) | Use the recorded pool key. |
| 3 | Cold session (`sessionClientKeys` missing) | Resolve token via `_resolveSessionGitHubToken`, `byokOpenAi` via `_resolveProviderConfig`, and `workspaceRoot` from `opts.workspaceRoot`, `sessionConfigs`, `clientSessionConfigs`, or `workspaceHeld`. |
| 4 | Target key has no pooled client yet, and another started pooled client exists for the exact same credential and transport | Reuse that started pooled client and its catalog cache without starting a new runtime. |
| 5 | No matching started pooled client exists | Call `ensureClientForKey(key)` so the started runtime matches the exact key `getOrCreate` will use. |

In `session-proxy.ts`, the vision gate computes `workspaceRoot` with the exact same condition as `getOrCreate`: `runConfig.workspace || runConfig.workspaceAttach?.homeIsWorkingFolder ? runConfig.workspaceAttach?.root : undefined`.

**Why both paths exist:** On a cold worker with no running runtimes, workspace-root key resolution starts the exact runtime `getOrCreate` will use. If another runtime with the same credential is already started, same-credential reuse reads its catalog without starting a second runtime.

**Credential isolation rule:** Step 4 compares canonical `(byokOpenAi, effectiveToken)` pairs. Token resolution and BYOK detection run in separate `try` blocks so a BYOK lookup error never discards a per-user token. A session with a per-user GitHub token never reuses a worker-default runtime or another user's runtime.

---

## Rejected Alternatives

| Alternative | Reason Rejected |
|---|---|
| Swallow all errors in `destroySession` | Breaks the existing contract test in `tool-binding-reads.test.js` that expects `destroySession` to reject on disconnect failure while still clearing caches. |
| Share `modelCatalogCaches` across all workspace roots for warm sessions | Breaks an existing unit test in `copilot-runtime-idle-stop.test.mjs` asserting that a warm session on root `b` queries `listModels` on root `b`'s runtime. |
| Add a new timeout configuration knob for disconnect deadlines | Unasked knob; reusing `WORKSPACE_RELEASE_DEADLINE_MS` keeps one consistent 20 s teardown budget everywhere. |
| Drop `dehydrate` destroy retries completely | Issue #396 requires keeping `dehydrate` retry semantics inside the shared deadline budget. |

---

## Compatibility and Risks

- **Public surfaces:** No exported function signature breaks. Adding optional `workspaceRoot?: string` to `getModelVisionInfo`'s `opts` parameter is purely additive.
- **Existing tests:** Zero existing tests require modification.
- **Storage and orchestrations:** Zero SQL migrations, zero orchestration version bumps, and zero wire-format changes.
- **Residual risk — background disconnect and late detach:** After a deadline expires, the detached `disconnect()` promise stays pending until that runtime exits or stops. Attaching `.catch(() => {})` prevents unhandled rejections. A rebind, epoch start, or turn-0 reset re-attaches the same session ID on the same runtime immediately. A late `session.detach` can still reach that new attachment.
- **Residual risk — post-teardown RPCs on the same hung runtime:** This change bounds teardown cancellation, disconnect, and reset `deleteSession`. Subsequent `resumeSession` or `createSession` calls issued on the same hung runtime remain a separate follow-up.

---

## Source References

| Claim / Current Code | Repository | Location | Commit |
|---|---|---|---|
| `ManagedSession.destroy` awaits unbounded `disconnect()` | `pilotswarm` | `packages/sdk/src/managed-session.ts:5643-5647` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| `_cancelAndDisconnect` shared deadline helper | `pilotswarm` | `packages/sdk/src/session-manager.ts:4303-4318` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| `_resetSessionState` and `_resetSessionStateForEpoch` | `pilotswarm` | `packages/sdk/src/session-manager.ts:2418-2492` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| `getOrCreate` client-change, runtime-loss, epoch-start, rebind teardowns | `pilotswarm` | `packages/sdk/src/session-manager.ts:3188-3200`, `3960-4002` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| `dropWarmSession` unbounded disconnect | `pilotswarm` | `packages/sdk/src/session-manager.ts:4208-4215` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| `_dehydrateUnlocked` Phase 1 cancel and destroy retries | `pilotswarm` | `packages/sdk/src/session-manager.ts:4442-4505` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| `destroySession` and `invalidateWarmSession` | `pilotswarm` | `packages/sdk/src/session-manager.ts:4869-4938` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| `getModelVisionInfo` pool-key resolution | `pilotswarm` | `packages/sdk/src/session-manager.ts:1633-1748` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| Vision gate call in `runTurn` | `pilotswarm` | `packages/sdk/src/session-proxy.ts:5396-5406` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| Existing `destroySession` disconnect-error contract test | `pilotswarm` | `packages/sdk/test/local/tool-binding-reads.test.js:746-753` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| Existing `invalidateWarmSession` cancel-error contract test | `pilotswarm` | `packages/sdk/test/unit/session-workspace-release.test.mjs:551-557` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| Existing vision lookup and idle-stop unit suite | `pilotswarm` | `packages/sdk/test/unit/copilot-runtime-idle-stop.test.mjs:480-522` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
