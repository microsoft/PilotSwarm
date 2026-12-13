# Implementation Spec: Issue #517 — Drop Resolved Interrupted Wait Timers

| Field | Value |
|---|---|
| Base Branch | `waldemort/issue-515-spawn-agent-the-50-child-limit-counts-di` (`c9685df308`) |
| Target Branch | `waldemort/issue-517-an-interrupted-wait-is-always-resumed-so` |
| Orchestration | `1.0.88` in place (`packages/sdk/src/orchestration/`) |

## Ordered Implementation Steps

1. Add optional `interruptKind?: "child" | "user"` to `OrchestrationInput["interruptedWaitTimer"]` in `packages/sdk/src/types.ts`.
2. Add `isChildWorkflowEndedPrompt(prompt, sender)` in `packages/sdk/src/orchestration/queue.ts` using `parseWorkflowUpdateHeader` and `isWorkflowRuntimeSender`.
3. Update `drain` in `packages/sdk/src/orchestration/queue.ts` so a runtime `[WORKFLOW_UPDATE ... type=ended]` prompt interrupting a `wait` sets `interruptKind: "child"` and uses an accurate conditional-resume note.
4. Update `releaseTimerForQueuedWork` in `packages/sdk/src/orchestration/queue.ts` to refine `interruptKind`. Set `"user"` for user prompts or answers, `"child"` for workflow-ended-only prompts, and unset for non-interactive work.
5. Update `processPendingChildDigest` in `packages/sdk/src/orchestration/queue.ts` so its system note states that the remaining wait resumes automatically only if other children or workflows remain active.
6. Add `hasActiveChildrenOrWorkflows(state)` in `packages/sdk/src/orchestration/turn.ts` checking `waitingForAgentIds`, pending `spawn_agent`/`message_agent`/`wait_for_agents` actions, and `!isAgentWaitSettledStatus(agent.status)` on `state.subAgents`.
7. Pass `childListing !== null` from `processPrompt` to `handleTurnResult` (defaulting to `true` for direct callers), and pass `{ dropResolvedChildWait: childListingVerified }` to `schedulePostTurnContinuation` in `case "completed"` only (never in `case "stopped"`).
8. In `schedulePostTurnContinuation`, drop `state.interruptedWaitTimer` when `dropResolvedChildWait` is true, `interruptKind === "child"`, and `!hasActiveChildrenOrWorkflows(state)`.
9. Update `TimerInterrupt.tla` and its packet files under `docs/formal/session-orchestration/`. Add `// TLA+:` comments on the covered lines in `queue.ts` and `turn.ts`, then run TLC on all `TimerInterrupt` and `TimerHandoff` cases.

## File Ownership

| File | Symbol / Scope | Exact Change |
|---|---|---|
| `packages/sdk/src/types.ts` | `OrchestrationInput.interruptedWaitTimer` (`types.ts:1504-1511`) | Add optional `interruptKind?: "child" \| "user"` field. |
| `packages/sdk/src/orchestration/queue.ts` | `isChildWorkflowEndedPrompt`, `releaseTimerForQueuedWork` (`queue.ts:683-732`), `drain` (`queue.ts:1189-1222`), `processPendingChildDigest` (`queue.ts:1905-1930`) | Classify child-workflow `ended` prompts as `"child"`, refine queued-work `interruptKind`, update child/workflow interrupt note, add `TLA+:` comments. |
| `packages/sdk/src/orchestration/turn.ts` | `hasActiveChildrenOrWorkflows`, `schedulePostTurnContinuation` (`turn.ts:849-899`), `processPrompt` (`turn.ts:825-839`), `handleTurnResult` (`turn.ts:1345-1420`) | Drop `interruptKind === "child"` wait on `completed` when listing succeeded and no child/Workflow/action is active; keep on `stopped`; add `TLA+:` comments. |
| `docs/formal/session-orchestration/TimerInterrupt.tla` | `Handle`, `FinishReply`, invariants | Add `InterruptKinds`, `DropMode`, `turnResult`, `activeChildren`, `listingOk`, `pendingChildAction`, user-promise invariants, fault cases, and witnesses. |
| `docs/formal/session-orchestration/cases.json` | `TimerInterrupt` cases | Keep all 5 existing cases and add 1.0.88 fix, old-code repro, fault, and witness cases. |
| `docs/formal/session-orchestration/cases.tsv` | Case table | Register new `TimerInterrupt` cases. |
| `docs/formal/session-orchestration/tlc-templates.json` | `TimerInterrupt` template | Add new `TimerInterrupt` constants. |
| `docs/formal/session-orchestration/CORRESPONDENCE-latest-1088.md` | 1.0.88 correspondence | Document issue #517 mapping and TLC results. |
| `docs/formal/session-orchestration/README.md` | Module summary | Update `TimerInterrupt` row and line bindings. |
| `docs/formal/session-orchestration/SHA256SUMS` | Packet checksums | Refresh checksums and verify with `check-packet.sh`. |
| `packages/sdk/test/local/interrupted-wait-drop.test.js` | New regression suite | Cover all drop and keep scenarios end-to-end through the real `1.0.88` orchestration generator. |
