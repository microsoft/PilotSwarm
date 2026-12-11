# Issue 433 Implementation Specification

- **Status:** Ready for Implementation
- **Issue:** [microsoft/PilotSwarm#433](https://github.com/microsoft/PilotSwarm/issues/433)
- **Branch:** `waldemort/issue-433-the-workflow-memory-loss-fence-skips-a-f`
- **Pinned Base SHA:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378`

This implementation touches one production file (`packages/sdk/src/session-proxy.ts`) and adds one new local regression test file (`packages/sdk/test/local/workflow-memory-loss-foreign-cancelled.test.js`). No existing tests, helpers, database migrations, or orchestration versions are changed.

## File Ownership

| File | Action | Purpose |
|---|---|---|
| `packages/sdk/src/session-proxy.ts` | Edit (`registerActivities` → `runTurn` commit postamble) | Allow `foreign_cancelled_winner` in the memory-loss fence and map it to `session_lost`. |
| `packages/sdk/test/local/workflow-memory-loss-foreign-cancelled.test.js` | Create | Add TDD regression tests for `foreign_cancelled_winner` and same-turnKey adoption on decided Workflow visits. |
| `docs/botdocs/issue-433/*.md` | Create | Document design, implementation steps, test plan, and final report. |

## Ordered Implementation Steps

1. **Create the regression test file.** Add `packages/sdk/test/local/workflow-memory-loss-foreign-cancelled.test.js` using `registerActivities`, `FilesystemSessionStore`, and `SqliteProvider.inMemory()`.
2. **Confirm RED before editing production code.** Run the new test file with Vitest. Verify the three `foreign_cancelled_winner` tests fail with zero recorded loss events, while the two guard tests pass.
3. **Update the memory-loss fence in `packages/sdk/src/session-proxy.ts`.** Edit the block around lines `6205-6218` to match the exact snippet below.
4. **Build and confirm GREEN.** Run `npm run build` and execute all targeted tests listed in `test-spec.md`.
5. **Run repository safety checks.** Run `node scripts/check-repository-privacy.mjs` and verify `git diff` touches no existing tests or public surfaces.

## Exact Production Change

In `packages/sdk/src/session-proxy.ts` inside `registerActivities` (post-commit memory-loss fence):

```ts
            const lossFence = memoryLossFence as { store: WorkflowStore; visit: () => WorkflowTurnVisit | null } | null;
            const lossVisit = lossFence?.visit() ?? null;
            const cancelledAttempt = committed.unpublishedReason === "cancelled";
            const foreignCancelledWinner = committed.unpublishedReason === "foreign_cancelled_winner";
            if (!committed.published && (!committed.alreadyCommitted || foreignCancelledWinner)
                && lossFence && lossVisit?.nodeExecutionId
                && !(cancelledAttempt && !lossVisit.inherited)) {
                const decidedThisAttempt = visitDecidedThisTurn || notRunAgainRan || (notRunAtAdmission && !lossVisit.inherited);
                const visit = lossVisit.nodeExecutionId;
                const decidedByRacer = !decidedThisAttempt && foreignCancelledWinner
                    && await cmsRetryBestEffort(`runTurn.memoryLost.visitDecided session=${input.sessionId}`,
                        () => lossFence.store.readNodeStateAfterWriters(visit, WORKFLOW_VISIT_READ_LOCK_MS),
                        (msg) => activityCtx.traceInfo(msg)) === "completed";
                if (decidedThisAttempt || decidedByRacer) {
                    const reason: WorkflowAgentMemoryLossReason = replyLimitHit ? (runForcedSettled ? "forced_stop" : "reply_limit")
                        : notRunAgainRan || notRunAtAdmission || cancelledAttempt || foreignCancelledWinner
                            || committed.unpublishedReason === "transport_loss" ? "session_lost"
                            : committed.unpublishedReason === "stopped" ? "stopped" : "not_committed";
                    await cmsRetryBestEffort(`runTurn.memoryLost session=${input.sessionId}`,
                        () => lossFence.store.recordAgentCycleMemoryLost({ nodeExecutionId: visit, childSessionId: input.sessionId, reason }),
                        (msg) => activityCtx.traceInfo(msg));
                }
            }
```

### Code Comment Update

Update the comment above the block in `packages/sdk/src/session-proxy.ts`. Note that `foreign_cancelled_winner` records `session_lost` for both direct and inherited prompts because the turn returns without retrying.

## Verification Checklist

| Check | Expected Result |
|---|---|
| New regression tests before fix (RED) | 3 `foreign_cancelled_winner` cases fail (`lost` is `[]`); 2 guard cases pass. |
| New regression tests after fix (GREEN) | All 5 cases pass. |
| Existing targeted local suites | All 116 existing tests pass without edits. |
| TypeScript build (`npm run build`) | Exits `0` with zero type errors. |
| Privacy check (`check-repository-privacy.mjs`) | Exits `0`. |
| Author/committer check | Only `waldemort-auto[bot]`, no `root@` addresses. |

## Source References

| Reference | Repository | Location | Pinned SHA |
|---|---|---|---|
| Memory-loss fence target block | `pilotswarm` | `packages/sdk/src/session-proxy.ts:6197-6218` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| `WORKFLOW_VISIT_READ_LOCK_MS` constant | `pilotswarm` | `packages/sdk/src/session-proxy.ts:3076` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| `cmsRetryBestEffort` helper | `pilotswarm` | `packages/sdk/src/cms-retry.ts:135-146` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
