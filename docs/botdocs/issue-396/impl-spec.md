# Issue #396 Implementation Specification

**Issue:** microsoft/PilotSwarm#396  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

This specification lists every file, function, and ordered edit required to implement `design-spec.md`. All changes stay within two SDK source files and one new unit test file.

---

## File Ownership

| File | Change Type | Purpose |
|---|---|---|
| `packages/sdk/src/session-manager.ts` | Modify | Add pool-key lookup helpers, bound all teardown disconnects, stop cold resets from creating clients, and fix cold workspace vision lookups. |
| `packages/sdk/src/session-proxy.ts` | Modify | Pass resolved `workspaceRoot` into `sessionManager.getModelVisionInfo`. |
| `packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs` | Create | Add targeted regression tests covering hung disconnects, dehydrate retry budgeting, cold resets, and cold workspace vision lookups. |

---

## Ordered Implementation Steps

### Step 1: Add Pool-Key and Read-Only Pool Lookup Helpers in `SessionManager`

Add six small private helpers inside `packages/sdk/src/session-manager.ts` near `ensureClient` and `ensureClientForKey`:

1. `_resolveDefaultGitHubToken(): string | undefined`: Extract the default-token resolution block from `ensureClient` so `ensureClient` and read-only lookups share one implementation.
2. `_parsePoolKey(key: string)`: Parse `key` into `{ byokOpenAi, token, workspaceRoot }`, extracting `WORKSPACE_ROOT_CLIENT_SEPARATOR` and `BYOK_CLIENT_PREFIX`.
3. `_lookupPooledClient(key: string): CopilotClient | undefined`: Look up `this.clients.get(key)`. If absent, canonicalize empty `token` with `_resolveDefaultGitHubToken()` and check `this.clients` again. Return `undefined` if missing, lost, or retiring.
4. `_leasedPooledClientForSession(sessionId: string, preferredClient?: CopilotClient)`: If `preferredClient` is pooled, non-lost, and non-retiring, lease and return it. Otherwise look up `sessionClientKeys.get(sessionId) ?? ""` via `_lookupPooledClient`. Return `null` when absent.
5. `_workspaceRootForSession(sessionId: string): string | undefined`: Return the working folder root from `sessionConfigs`, `clientSessionConfigs`, or `heldWorkspaceFolders(sessionId)` (the entry without `attachment`).
6. `_findStartedClientForCredential(key: string)`: Scan `this.clients` for an active, non-lost, non-retiring, already-started client matching the canonical `(byokOpenAi, effectiveToken)` of `key`. Prefer a client whose pool key holds a fresh `modelCatalogCaches` entry.

### Step 2: Extend `_cancelAndDisconnect` and Wire All Non-Dehydrate Teardowns

Update `_cancelAndDisconnect` in `packages/sdk/src/session-manager.ts`:

```ts
private async _cancelAndDisconnect(
    sessionId: string,
    managed: ManagedSession,
    reason: string,
    deadlineMs = WORKSPACE_RELEASE_DEADLINE_MS,
    options?: { rethrowDisconnectError?: boolean },
): Promise<void> {
    const deadline = Date.now() + deadlineMs;
    await this._cancelSessionShells(sessionId, managed, reason, deadlineMs);
    let disconnectFailed = false;
    const disconnecting = Promise.resolve()
        .then(() => managed.destroy({ deadline }))
        .catch((error: unknown) => {
            disconnectFailed = true;
            throw error;
        });
    try {
        await withWorkspaceDeadline(disconnecting, "disconnect", Math.max(0, deadline - Date.now()));
    } catch (error: unknown) {
        disconnecting.catch(() => {});
        emitSessionManagerTrace(sessionId, `disconnect before ${reason} not confirmed: ${normalizeError(error).message}`, { level: "warn" });
        if (options?.rethrowDisconnectError && disconnectFailed) throw error;
    }
}
```

Replace the inline cancel-then-unbounded-destroy pairs at all nine non-dehydrate sites:

| Method / Branch | Replacement Call |
|---|---|
| `destroySession` | `if (existing) await this._cancelAndDisconnect(sessionId, existing, "a destroy", WORKSPACE_RELEASE_DEADLINE_MS, { rethrowDisconnectError: true });` |
| `_resetSessionState` | `await this._cancelAndDisconnect(sessionId, existing, "a state reset");` |
| `_resetSessionStateForEpoch` | `await this._cancelAndDisconnect(sessionId, existing, "an epoch reset");` |
| `getOrCreate` client change | `await this._cancelAndDisconnect(sessionId, existingWarm, "a client change");` |
| `getOrCreate` runtime loss | `await this._cancelAndDisconnect(sessionId, existing, "a runtime loss");` |
| `getOrCreate` epoch start | `await this._cancelAndDisconnect(sessionId, existing, "an epoch start");` |
| `getOrCreate` rebind | `await this._cancelAndDisconnect(sessionId, existing, "a rebind");` |
| `dropWarmSession` | `await this._cancelAndDisconnect(sessionId, existing, "a hydrate");` |
| `invalidateWarmSession` | `await this._cancelAndDisconnect(sessionId, session, "an invalidation", deadlineMs && deadlineMs > 0 ? deadlineMs : WORKSPACE_RELEASE_DEADLINE_MS);` |

### Step 3: Bound `_dehydrateUnlocked` Phase 1 Under One Shared Deadline

In `_dehydrateUnlocked` inside `packages/sdk/src/session-manager.ts`:

1. Record `const teardownDeadline = Date.now() + WORKSPACE_RELEASE_DEADLINE_MS;` before calling `_cancelSessionShells`.
2. Pass `WORKSPACE_RELEASE_DEADLINE_MS` to `_cancelSessionShells`.
3. On each attempt in `1..DESTROY_MAX_RETRIES`:
   - Start `disconnecting = Promise.resolve().then(() => session.destroy({ deadline: teardownDeadline }))`.
   - Await `withWorkspaceDeadline(disconnecting, "disconnect", Math.max(0, teardownDeadline - Date.now()))`.
   - On success, forget the warm session and break (keeping existing `lastDestroyError` retry semantics intact).
   - On error or timeout, attach `disconnecting.catch(() => {})`, set `lastDestroyError`, and forget the warm session.
   - If `Date.now() >= teardownDeadline`, break out of the retry loop immediately.
4. Before retrying resume from local files:
   - Compute `remaining = teardownDeadline - Date.now()`. If `remaining <= 0`, break.
   - Bound the retry resume operation with `withWorkspaceDeadline(..., "dehydrate retry resume", remaining)` and release the client lease in `finally`.
   - If timeout occurs during any await inside `resumeWork`, destroy the late-resumed `ManagedSession` (or raw `copilotSession`) so no runtime attachment leaks.
   - Bound retry backoff with `const pauseMs = Math.min(500 * attempt, Math.max(0, teardownDeadline - Date.now()))`; sleep only if `pauseMs > 0`.

### Step 4: Stop Cold State Resets From Creating Unused Clients and Bound `deleteSession`

In both `_resetSessionState` and `_resetSessionStateForEpoch` inside `packages/sdk/src/session-manager.ts`:

1. Record `const deadline = Date.now() + WORKSPACE_RELEASE_DEADLINE_MS;` before `_cancelAndDisconnect`.
2. Capture `const warmClient = this.warmSessionClients.get(sessionId);` before `_forgetWarmSession(sessionId)`.
3. Call `_deleteSessionFromPooledClient(sessionId, warmClient, reason, deadline)`, which uses `_leasedPooledClientForSession` without creating a client.
4. If the deadline already expired, skip `deleteSession`; otherwise bound `deleteSession` by the remaining deadline and release the lease in `finally`.
5. Leave `sessionClientKeys.delete(sessionId)`, local directory removal, and `sessionStore.delete(...)` unchanged.

### Step 5: Fix Cold Vision Lookup for Workspace Sessions

In `getModelVisionInfo` inside `packages/sdk/src/session-manager.ts`:

1. Extend the `opts` type to `opts?: { sessionId?: string; workspaceRoot?: string }`.
2. When `opts?.sessionId` is provided and no warm client is active:
   - If `key == null` (or `opts.workspaceRoot` is supplied and the recorded key has no active pooled client):
     - Resolve `normalizedRef = this.normalizeModelRef(modelRef || undefined) || ""`.
     - Resolve `token` via `_resolveSessionGitHubToken(opts.sessionId, {} as ManagedSessionConfig, normalizedRef)`.
     - Compute `byokOpenAi = needsByokRequestCompatibility(this._resolveProviderConfig(normalizedRef).provider)`.
     - Resolve `workspaceRoot = opts.workspaceRoot || this._workspaceRootForSession(opts.sessionId)`.
     - Build `key = (byokOpenAi ? BYOK_CLIENT_PREFIX : "") + (token || "") + (workspaceRoot ? WORKSPACE_ROOT_CLIENT_SEPARATOR + workspaceRoot : "")`.
   - If `!this._lookupPooledClient(key)`:
     - Check `const existing = this._findStartedClientForCredential(key);`.
     - If found, set `client = existing.client` and `cacheKey = existing.key`.
   - Otherwise call `ensureClientForKey(key)` as before.

In `packages/sdk/src/session-proxy.ts`:

1. Compute `const runWorkspaceAttach = runConfig.workspace || runConfig.workspaceAttach?.homeIsWorkingFolder ? runConfig.workspaceAttach : undefined;`.
2. Pass `{ sessionId: input.sessionId, ...(runWorkspaceAttach?.root ? { workspaceRoot: runWorkspaceAttach.root } : {}) }` to `sessionManager.getModelVisionInfo`.

---

## Verification Checklist

| Check | Requirement |
|---|---|
| TDD red phase | Write `teardown-deadlines-and-idle-residuals.test.mjs` first and verify every new test fails on `origin/main`. |
| Build and typecheck | `npm run build --workspace=pilotswarm-sdk` and `npm run lint --workspace=pilotswarm-sdk` exit 0. |
| Privacy check | `node scripts/check-repository-privacy.mjs` exits 0. |
| Targeted tests | All new tests and existing covering tests in `test-spec.md` pass with zero edits to existing test files. |
