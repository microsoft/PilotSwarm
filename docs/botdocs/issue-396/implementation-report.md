# Issue #396 Implementation Report

**Issue:** microsoft/PilotSwarm#396  
**Branch:** `waldemort/issue-396-teardowns-outside-the-sweep-still-wait-o`  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)  
**Review Outcome:** Approved after 2 rounds (0 blockers, 0 important findings remaining)

This report summarizes the implementation of PilotSwarm issue #396. Every remaining session teardown disconnect now shares one 20 s deadline with shell cancellation. Cold state resets create no unused client, and cold vision lookups for workspace sessions start no throwaway runtime.

---

## What Changed and Why

| Area | Files Modified / Added | Summary |
|---|---|---|
| **Bounded teardown disconnects** | `packages/sdk/src/session-manager.ts` | Wired all nine non-dehydrate teardown paths through `_cancelAndDisconnect` under one 20 s deadline (`WORKSPACE_RELEASE_DEADLINE_MS`). Preserved pre-deadline disconnect error propagation in `destroySession` via `rethrowDisconnectError: true`. Bounded `_dehydrateUnlocked` Phase 1 under one shared 20 s budget across shell cancel, destroy retries, retry resume, and sleep. Disposed any late-resumed handle on timeout. |
| **Cold state resets and bounded `deleteSession`** | `packages/sdk/src/session-manager.ts` | Replaced `_leasedClientForSession` in `_resetSessionState` and `_resetSessionStateForEpoch` with `_deleteSessionFromPooledClient` and `_leasedPooledClientForSession`. Cold resets create no `CopilotClient`, and warm resets share the same 20 s deadline for `deleteSession`. |
| **Cold vision lookup for workspace sessions** | `packages/sdk/src/session-manager.ts`, `packages/sdk/src/session-proxy.ts` | Added optional `workspaceRoot?: string` on `getModelVisionInfo` options and passed it from `session-proxy.ts` using `getOrCreate`'s exact `workspace \|\| workspaceAttach?.homeIsWorkingFolder` condition. Added `_workspaceRootForSession` and `_findStartedClientForCredential` with isolated `try` blocks for model normalization, token lookup, and BYOK detection. |
| **Specifications and regression tests** | `docs/botdocs/issue-396/*.md`, `packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs` | Added design, implementation, test, and report documents plus 10 deterministic unit regression tests using mocked timers and `CopilotClient` methods. |

---

## Deviations From the Specs

| Spec | Deviation | Reason |
|---|---|---|
| `design-spec.md`, `impl-spec.md` | Expanded reset teardown bounding to include `deleteSession` (`_deleteSessionFromPooledClient`) and disposed late-resumed handles in `_dehydrateUnlocked` | Added during Round 1 review to close a session-leak blocker and a hung-runtime reset gap. Both specs were updated to match. |
| `impl-spec.md` | Kept existing `lastDestroyError` behavior on retried `dehydrate` success | Reverted an unrequested `lastDestroyError = undefined` clearing flagged in Round 1 review. |
| `test-spec.md` | Ran Vitest from `packages/sdk` (`cd packages/sdk`) and added Tests 8–10 | `packages/sdk/vitest.config.js` resolves relative test paths from `packages/sdk`. Tests 8–10 cover Round 1 review findings. |

---

## Test Results

All 7 initial regression tests failed on `origin/main` before the fix (TDD red phase). All 10 regression tests and all existing covering suites pass on the final merged head.

| Command | Result | Counts / Detail |
|---|---|---|
| `npm run build --workspace=pilotswarm-sdk` | Passed | `tsc` exited 0 |
| `npm run lint --workspace=pilotswarm-sdk` | Passed | `tsc --noEmit` exited 0 |
| `node scripts/check-repository-privacy.mjs` | Passed | 3,222 indexed files; 0 findings |
| `node --test packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs` | Passed | 10 passed, 0 failed (7/7 initial cases failed before fix) |
| `node --test packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs packages/sdk/test/unit/copilot-runtime-idle-stop.test.mjs packages/sdk/test/unit/session-workspace-release.test.mjs packages/sdk/test/unit/session-workspace-binding.test.mjs packages/sdk/test/unit/byok-vision-declaration.test.mjs` | Passed | 105 passed, 0 failed |
| `(cd packages/sdk && GITHUB_TOKEN=placeholder node ../../node_modules/vitest/vitest.mjs run test/local/tool-binding-reads.test.js test/local/session-manager-dehydrate.test.js test/local/prompt-attachments.test.js test/local/stop-turn.test.js)` | Passed | 4 test files passed; 107 passed, 0 failed |

---

## Review Rounds

### Round 1 — `changes_required` (Head `9e5c94cd9`)

| # | Severity | Finding | Resolution |
|---|---|---|---|
| 1 | Blocker | Dehydrate retry resume could leak an attached `CopilotSession` if the deadline fired during `_skillCatalogForSession` or `getSession`. | Fixed: re-checked `resumeTimedOut` before returning `{ managed, client }`, chained late cleanup on timeout, and added Test 8. |
| 2 | Important | `_resetSessionState` and `_resetSessionStateForEpoch` awaited `deleteSession` with no deadline on the same runtime. | Fixed: added `_deleteSessionFromPooledClient` sharing the reset's 20 s deadline (skipping if spent) and added Test 9. |
| 3 | Minor | Clearing `lastDestroyError` on a retried `dehydrate` success changed existing retry behavior. | Fixed: removed `lastDestroyError = undefined` and updated `impl-spec.md`. |
| 4 | Minor | Stale `Never throws` doc comment on `_cancelAndDisconnect`. | Fixed: updated comment to document `_cancelSessionShells` and `rethrowDisconnectError` propagation. |
| 5 | Minor | A BYOK-detection throw inside a shared `try` block discarded an already-resolved per-user token. | Fixed: isolated `normalizeModelRef` (with raw-ref fallback), token lookup, and BYOK detection in separate `try` blocks; covered in Test 10. |
| 6 | Minor | Vision gate workspace-root condition differed from `getOrCreate`. | Fixed: aligned `session-proxy.ts` and `_workspaceRootForSession` with `workspace \|\| workspaceAttach?.homeIsWorkingFolder`. |
| 7 | Minor | Stale comment on `getModelVisionInfo` regarding same-credential reuse alongside workspace-root resolution. | Fixed: updated both the comment and `design-spec.md`. |
| 8 | Minor | Runtime-loss teardown row lacked a test; late `session.detach` residual risk was undocumented. | Fixed: added runtime-loss test coverage in Test 10 and documented late-detach risk in `design-spec.md`. |

### Round 2 — `approved` (Head `e963b83f0`)

| # | Severity | Finding | Resolution |
|---|---|---|---|
| 1 | Minor | `_resetSessionState` and `_resetSessionStateForEpoch` pass `WORKSPACE_RELEASE_DEADLINE_MS` rather than `Math.max(0, deadline - Date.now())` to `_cancelAndDisconnect` (microsecond difference). | Deferred as a minor follow-up; review approved without another round. |
| 2 | Minor | Test 10 checks both runtime-loss teardown and BYOK-throw token preservation in one test block. | Deferred as a minor follow-up; review approved without another round. |

---

## Compatibility

No existing test, fixture, snapshot, or test helper was edited or deleted. No existing public SDK export, management-client method, API route, MCP tool, CLI flag, configuration knob, event payload, database schema, or orchestration version changed. The only public signature change is adding the optional `workspaceRoot?: string` property to `SessionManager.getModelVisionInfo`'s second parameter. `CHANGELOG.md` was not edited.

Verification commands run against `origin/main`:

```bash
git diff --stat origin/main...HEAD
git diff --name-status origin/main...HEAD -- packages/sdk/test
```

Observed results:

- `packages/sdk/test` contains only one newly added file: `A packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs`.
- Zero existing files under `packages/sdk/test`, `packages/app`, or `packages/horizon-store` were modified or deleted.
- `CHANGELOG.md` has zero diff.

---

## Changelog entry

- **SDK (`pilotswarm-sdk`):** Bound all remaining session teardown `disconnect()` calls and `dehydrate` retries under one shared 20 s deadline with shell cancellation (#396).
- **SDK (`pilotswarm-sdk`):** Stop cold state and epoch resets from creating an unused `CopilotClient` after idle stop (#396).
- **SDK (`pilotswarm-sdk`):** Resolve the workspace pool key or reuse a started same-credential client on cold vision lookups instead of starting a throwaway runtime (#396).

---

## Follow-ups

1. Bound post-teardown `resumeSession` and `createSession` calls on a live hung runtime during `getOrCreate` rebind, epoch start, and turn-0 reset.
2. Pass `Math.max(0, deadline - Date.now())` into `_cancelAndDisconnect` from `_resetSessionState` and `_resetSessionStateForEpoch` for exact single-timestamp alignment.
3. Split Test 10 in `teardown-deadlines-and-idle-residuals.test.mjs` into two separate tests for clearer failure attribution.
