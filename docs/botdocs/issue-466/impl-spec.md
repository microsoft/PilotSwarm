# Implementation Spec: Issue #466 and Part of #402

> **Base:** `microsoft/PilotSwarm@bb54dcfc2` (`origin/main`)  
> **Branch:** `waldemort/issue-466-exhausting-max-retries-in-handlegenericr`  
> **Worktree:** `/workspace/tasks/pilotswarm-issue-466`

This plan lists the exact files, functions, and ordered steps for the `1.0.88` retry-exhaustion fix. It also covers the client status-read fix, formal model update, and regression tests.

## Ordered implementation steps

| Step | Files | Exact change |
|---|---|---|
| 1. Write RED regression tests | `packages/sdk/test/local/retry-exhaustion-state.test.js` (new), `packages/app/ui/core/test/session-warning-stability.test.mjs` (append) | Add failing SDK tests for exhaustion `blockedError`, parked `customStatus = "error"`, `writeLatestResponse`, durable `session.error`, and parent `[CHILD_UPDATE]`. Also cover FIFO recovery clearing `blockedError`, `_getSessionInfo` preserving `error` CMS rows, and UI reload + later-success + quiet system-turn checks. |
| 2. Freeze orchestration `1.0.87` | `packages/sdk/src/orchestration_1_0_87/*` (new copy of `bb54dcfc2` `orchestration/*`) | Copy `packages/sdk/src/orchestration/` to `packages/sdk/src/orchestration_1_0_87/`. Set literal `CURRENT_ORCHESTRATION_VERSION = "1.0.87"` in `orchestration_1_0_87/runtime.ts`. Keep `durableSessionOrchestration_1_0_87` and `./proxy-contract.js`. |
| 3. Open orchestration `1.0.88` | `packages/sdk/src/orchestration-version.ts`, `packages/sdk/src/orchestration-registry.ts`, `packages/sdk/src/orchestration.ts`, `packages/sdk/src/orchestration/index.ts`, `docs/developer/legacy-orchestration-build.md` | Bump `DURABLE_SESSION_LATEST_VERSION` to `"1.0.88"`. Rename live export to `durableSessionOrchestration_1_0_88`. Register `1.0.87` frozen and `1.0.88` live. Update supported range in `legacy-orchestration-build.md`. |
| 4. Fix `handleGenericRetry` and `blockedError` clear | `packages/sdk/src/orchestration/turn.ts` | When `state.retryCount >= MAX_RETRIES`, set `state.blockedError = { message: exhaustedMessage }` and yield `writeLatestResponse` (`type: "error"`). Update CMS to `"error"`, drop converted messages, and yield `recordSessionEvent` with one `session.error` carrying `clientMessageIds`. If `parentSessionId` is set, send `[CHILD_UPDATE ... type=failed ... verdict=failed state=failed]` and set `reportedFirstCompletionToParent = true`. Reset `retryCount = 0` and yield `oweWorkflowTurnFailure`. In `processPrompt`, clear `state.blockedError = undefined` on non-error turn results (except workspace-gate waits). |
| 5. Fix client stale-row recovery | `packages/sdk/src/client.ts` | Import `resolveStaleRunningRowRecovery` from `./session-status.js`. Replace the inline stale-row `else if` block in `_getSessionInfo` with `resolveStaleRunningRowRecovery(...)`, matching `management-client.ts`. Update `effectiveError` to fall back to `customStatus?.error ?? cmsRow?.lastError ?? undefined`. |
| 6. Add `1.0.87` freeze test and update version pins | `packages/sdk/test/unit/orchestration-freeze-1-0-87.test.mjs` (new) + 14 version-pin test files listed in `design-spec.md` §(i) | Pin all 13 `orchestration_1_0_87/` file SHA-256 hashes, imports, proxy contract, registry entry, and a replay test comparing `1.0.87` vs `1.0.88` on retry exhaustion. Update only the latest-version / registry-list / frozen-tree-list / next-unregistered-version pins in the 14 existing pin files. |
| 7. Update formal model and run TLC | `docs/formal/session-orchestration/OwnedRetry.tla`, `cases.json`, `cases.tsv`, `CORRESPONDENCE-latest-1088.md` (new), `README.md`, `SHA256SUMS` | Extend `OwnedRetry.tla` with exhaustion persistence (`blockedError`, `customStatus`, `cmsState`, `durableEvent`, `parentNotified`, `parked`, `recovered`) and `StatusRead`. Add positive, comparison (`1.0.87`), deliberate-fault, and witness cases. Install JDK 21 + `tla2tools.jar` v1.7.4 under `/workspace/toolchains` if missing, run `check-packet.sh`, and run TLC on all `OwnedRetry` cases. |
| 8. Build, verify, and seal diff | All targeted suites + `npm run build` + privacy check | Confirm all targeted tests pass, confirm git author is `waldemort-auto[bot]`, and seal `issue-466-review-r1.diff`. |

## Exact payload contracts

### Durable `session.error` event in `handleGenericRetry`

```ts
yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
    eventType: "session.error",
    data: {
        message: exhaustedMessage,
        retriesExhausted: true,
        attempts: MAX_RETRIES,
        phase: rc.phase,
        ...(rc.clientMessageIds?.length ? { clientMessageIds: rc.clientMessageIds } : {}),
    },
}]);
```

### Parent failure notice in `handleGenericRetry`

```ts
if (runtime.options.parentSessionId) {
    try {
        yield runtime.manager.sendToSession(
            runtime.options.parentSessionId,
            `[CHILD_UPDATE from=${runtime.input.sessionId} type=failed iter=${state.iteration} verdict=failed state=failed]\n${exhaustedMessage.slice(0, 2000)}`,
        );
        state.reportedFirstCompletionToParent = true;
    } catch (err: any) {
        runtime.ctx.traceInfo(`[orch] sendToSession(parent) retry exhaustion failed: ${err.message} (non-fatal)`);
    }
}
```

## File ownership

| Area | Files |
|---|---|
| Frozen orchestration | `packages/sdk/src/orchestration_1_0_87/*.ts` |
| Live orchestration | `packages/sdk/src/orchestration/index.ts`, `packages/sdk/src/orchestration/turn.ts` |
| Version & registry | `packages/sdk/src/orchestration-version.ts`, `packages/sdk/src/orchestration-registry.ts`, `packages/sdk/src/orchestration.ts` |
| Client status read | `packages/sdk/src/client.ts` |
| Formal packet | `docs/formal/session-orchestration/OwnedRetry.tla`, `cases.json`, `cases.tsv`, `CORRESPONDENCE-latest-1088.md`, `README.md`, `SHA256SUMS` |
| Developer docs | `docs/developer/legacy-orchestration-build.md` |
| New tests | `packages/sdk/test/local/retry-exhaustion-state.test.js`, `packages/sdk/test/unit/orchestration-freeze-1-0-87.test.mjs`, appended tests in `packages/app/ui/core/test/session-warning-stability.test.mjs` |
| Relaxed pin edits | 14 existing version-pin test files enumerated in `design-spec.md` §(i) |
