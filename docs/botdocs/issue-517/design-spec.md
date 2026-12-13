# Design Spec: Issue #517 — Drop Resolved Interrupted Wait Timers

| Field | Value |
|---|---|
| Status | Implemented |
| Issue | microsoft/PilotSwarm#517 |
| Base Branch | `waldemort/issue-515-spawn-agent-the-50-child-limit-counts-di` (`c9685df308`) |
| Main Commit | `origin/main` (`e72cfe00e2`, ancestor of base) |
| Orchestration | `1.0.88` modified in place (stacked on PR #522; `1.0.87` frozen) |

## Summary

When a child agent or child Workflow finishes during a parent session's `wait`, the orchestration interrupts the wait and runs a turn. After the session gives its final answer, the orchestration always resumes the leftover wait timer. That resumed timer later fires a second turn that repeats the same answer and wastes tokens.

This fix drops the leftover wait when the interrupting turn finishes with a final answer and no active child or Workflow remains.

## Background

A durable session orchestration manages one agent session's turn loop, timers, and child notifications. Clients, child agents, and Workflows send messages into the session's event queue.

| Name | Meaning |
|---|---|
| `activeTimer` | The timer currently armed on the session, such as a `wait` timer. |
| `interruptedWaitTimer` | Saved remaining seconds, reason, and `interruptKind` of an interrupted `wait` timer. |
| `interruptKind` | Marks whether a `"child"` update or `"user"` prompt interrupted the `wait`. |
| `subAgents` | Direct non-system children (both sub-agents and Workflows) refreshed after every turn. |
| `isAgentWaitSettledStatus` | True for `completed`, `failed`, `cancelled`, `idle`, or `input_required` child states. |

## Repro

A session starts one Workflow run and calls `wait` for 45 seconds. The Workflow ends after 10 seconds and sends its `ended` notice.

| Step | Time | What happens | `activeTimer` / `interruptedWaitTimer` |
|---|---|---|---|
| 1 | 03:59:44 | Session calls `wait(45, "Workflow run in progress")`. | `activeTimer`: 45s wait; saved: none |
| 2 | 03:59:47 | Turn completes with result `"wait"`. | `activeTimer`: 45s wait; saved: none |
| 3 | 03:59:55 | Workflow ends and sends `[WORKFLOW_UPDATE ... type=ended]`. | `activeTimer`: none; saved: 35s (`"user"`) |
| 4 | 04:00:02 | Model gives its final answer (`completed`). | `activeTimer`: 35s wait resumed; saved: none |
| 5 | 04:00:42 | Resumed wait expires and logs `session.wait_completed`. | `activeTimer`: none; saved: none |
| 6 | 04:00:43 | Orchestration starts a second turn for the expired wait. | Second turn running |
| 7 | 04:00:47 | Model repeats the same final answer (about 168,000 input tokens). | User sees the answer twice (wrong) |

The user observes two identical answers separated by 40 seconds, and the session pays for an extra model turn.

## Why it happens

Two gaps combine to cause the extra turn.

First, a Workflow `ended` notice arrives as a normal queued prompt rather than a child digest. The queue drain treats every prompt interrupt as a `"user"` interrupt and appends a note stating the timer will resume automatically.

Second, post-turn continuation resumes any non-gate `interruptedWaitTimer` with `remainingSec > 0`. It never checks whether the interrupt came from a child or Workflow update, nor whether any child or Workflow is still active.

Because the session already refreshes `subAgents` from live child sessions after every turn, the live child and Workflow states are already available before continuation runs. See the Source References table below for exact file and line locations.

## The fix

Classify runtime `[WORKFLOW_UPDATE ... type=ended]` notices as `interruptKind: "child"`, alongside buffered `CHILD_UPDATE` digests. When a `completed` turn finishes with `interruptKind === "child"`, drop `interruptedWaitTimer` if the post-turn child listing succeeded. Keep the wait if any child, Workflow, or queued child action remains active.

### Trace 1: Single Workflow ends during a 45-second wait

| Step | Time | What happens | `activeTimer` / `interruptedWaitTimer` |
|---|---|---|---|
| 1 | 03:59:44 | Session calls `wait(45, "Workflow run in progress")`. | `activeTimer`: 45s wait; saved: none |
| 2 | 03:59:47 | Turn completes with result `"wait"`. | `activeTimer`: 45s wait; saved: none |
| 3 | 03:59:55 | **Workflow `ended` notice interrupts wait with `interruptKind: "child"`.** | `activeTimer`: none; saved: 35s (`"child"`) |
| 4 | 04:00:02 | **Model answers (`completed`). Refresh shows Workflow `completed`. Continuation drops saved wait.** | `activeTimer`: idle hold; saved: none |
| 5 | 04:00:02+ | **No `session.wait_completed` event and no second model turn occur.** | User sees one answer (right) |

### Trace 2: Two Workflows, first ends while second still runs

| Step | Time | What happens | `activeTimer` / `interruptedWaitTimer` |
|---|---|---|---|
| 1 | 03:59:44 | Session starts Workflow A and Workflow B, then calls `wait(45)`. | `activeTimer`: 45s wait; saved: none |
| 2 | 03:59:55 | Workflow A sends `type=ended`, interrupting wait (`interruptKind: "child"`). | `activeTimer`: none; saved: 35s (`"child"`) |
| 3 | 04:00:02 | **Model notes A finished (`completed`). Refresh shows A `completed`, B `running`.** | `activeTimer`: 35s wait resumed (right) |
| 4 | 04:00:12 | Workflow B sends `type=ended`, interrupting the resumed wait (`interruptKind: "child"`). | `activeTimer`: none; saved: 25s (`"child"`) |
| 5 | 04:00:18 | **Model gives final answer (`completed`). Refresh shows A and B `completed`. Saved wait dropped.** | `activeTimer`: idle hold; no extra turn |

## What the fix does not cover

| Case | Behavior | Example |
|---|---|---|
| Human user prompt interrupts a `wait` | Wait still resumes (`interruptKind: "user"`). | Session waits 20s on a timer; user asks "hey are you there?". |
| User clicks Stop during an interrupting turn | Wait stays preserved (`stopped` does not drop). | Child update starts a turn; user stops it before completion. |
| Model switch (`set_model`) interrupts a `wait` | Wait still resumes (`interruptKind` omitted). | Operator switches session model mid-wait. |
| Non-ended Workflow message or intake interrupts a `wait` | Wait still resumes (`"user"` for prompt messages, unset for durable intake). | Unrelated Workflow sends a `message` or `request` during a timer. |
| Live child listing activity throws an error | Fail safe: wait resumes (`childListingVerified` is false). | Transient database timeout during post-turn child refresh. |
| Session wants an extra wait after all children end | Model calls `wait()` explicitly in that turn. | Child finishes; model needs a 60s delay before polling an external API. |
| Queued child/Workflow end notice releases an external `wait` | Wait drops silently without adding an interrupt note to the prompt. | A user turn arms an external `wait`, then a queued `ended` notice runs and settles all children. |

## Rejected alternatives

| Alternative | Why rejected |
|---|---|
| New tool or tool argument to cancel remaining wait | Adds a new primitive even though the orchestration already knows child and Workflow states. |
| Resume timer, then skip the model turn if nothing arrived | Breaks external timers and deadline waits for silent children, and leaves status stuck in `waiting`. |

## Compatibility and risks

| Area | Assessment |
|---|---|
| Public API / SDK / Web / MCP / CLI | No surface, tool, or event schema changes. |
| Empty reply on Workflow `ended` notice | No synthetic "I'm here. Resuming the timer." message is emitted (`interruptKind` is now `"child"`). |
| Wire compatibility (`OrchestrationInput`) | Adds optional `interruptKind?: "child" \| "user"` to `types.ts` matching existing `state.ts`. |
| Orchestration versioning | Modifies unreleased `1.0.88` in place; frozen `1.0.82`–`1.0.87` remain untouched. |
| Stale-state risk | Mitigated by checking `childListingVerified` (true only when `refreshTrackedSubAgents` succeeded) and pending `spawn_agent` / `message_agent` / `wait_for_agents` actions. |
| Formal verification | Extends `TimerInterrupt.tla` with interrupt kinds, turn results, active children, listing failures, fault cases, and witnesses. |

## Rules relaxed for this change

| Rule | Why needed | Exactly what was touched | Approval |
|---|---|---|---|
| `orchestration-version` | Changes `1.0.88` post-turn wait continuation and interrupt classification without opening `1.0.89`. | `packages/sdk/src/orchestration/queue.ts`, `packages/sdk/src/orchestration/turn.ts`, `packages/sdk/src/types.ts`; zero frozen versions touched. | Owner approval (Affan Dar, 2026-12-12 21:09 PST), stacked on `waldemort/issue-515-spawn-agent-the-50-child-limit-counts-di`. |
| `existing-test-edit` | Pre-approved if existing tests asserted unconditional resume of child-interrupted waits. | None: zero existing tests needed edits because user, Stop, `set_model`, and active-child waits still resume. | Owner approval (Affan Dar, 2026-12-12 21:09 PST). |

## Source References

| Claim | Repo | File and Line | Commit |
|---|---|---|---|
| Workflow `ended` notice uses `workflowRuntimeSender("ended")` | `pilotswarm` | `packages/sdk/src/workflow/runtime.ts:3212-3215` | `c9685df308` |
| Runtime sender check `parseWorkflowUpdateHeader` and `isWorkflowRuntimeSender` | `pilotswarm` | `packages/sdk/src/workflow/parent-messages.ts:110-151` | `c9685df308` |
| Drain marks prompt interrupts on `wait` as `"user"` | `pilotswarm` | `packages/sdk/src/orchestration/queue.ts:1189-1222` | `c9685df308` |
| Queued-work timer release sets `interruptKind` | `pilotswarm` | `packages/sdk/src/orchestration/queue.ts:683-732` | `c9685df308` |
| Child digest interrupts `wait` with `interruptKind: "child"` | `pilotswarm` | `packages/sdk/src/orchestration/queue.ts:1905-1930` | `c9685df308` |
| Post-turn refresh lists direct children and Workflows | `pilotswarm` | `packages/sdk/src/orchestration/turn.ts:825-839` | `c9685df308` |
| `listChildSessions` includes both agent and workflow rows | `pilotswarm` | `packages/sdk/src/session-proxy.ts:7568-7597` | `c9685df308` |
| `workflowOwnsTerminalRow` returns terminal status on end | `pilotswarm` | `packages/sdk/src/session-status.ts:39-51` | `c9685df308` |
| `schedulePostTurnContinuation` unconditionally resumes wait | `pilotswarm` | `packages/sdk/src/orchestration/turn.ts:849-899` | `c9685df308` |
| Existing TLA+ wait-interrupt model | `pilotswarm` | `docs/formal/session-orchestration/TimerInterrupt.tla:1-69` | `c9685df308` |
