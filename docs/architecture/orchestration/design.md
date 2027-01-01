# Orchestration Design

This document is the canonical reference for the durable session orchestration:
its module layout, runtime model, control flow, and replay invariants.

The orchestration is the durable coordinator for a session. It dequeues client
and child events, decides when to run an LLM turn, manages timers and
hydration, and bounds duroxide history with continue-as-new.

It does **not** own tool implementations or Copilot SDK session state. Those
live in worker activities and the session manager.

Primary source: [`packages/sdk/src/orchestration/`](../../../packages/sdk/src/orchestration).
The current latest version is `1.0.83`: 1.0.82 plus the durable workflow
intake (design `docs/proposals/workflow-durable-intake.md`; its turns are
workflow request turns). The intake ships switched off: no worker sets the
`workflowIntake` capability, so no send creates a durable exchange, and a
Workflow's messages reach a session through the session queue as before. Frozen prior versions live as siblings (single files
`packages/sdk/src/orchestration_1_0_47.ts` … `_1_0_51.ts`, then directories
`orchestration_1_0_52/` … `orchestration_1_0_82/`) and run unchanged for any
in-flight execution that started against them. The sections below describe
1.0.82's queue and turn behaviour, which 1.0.83 keeps; the intake's additions
are in the intake design.

In 1.0.81, Stop and Steer are handled inside the worker's turn activity through
the session catalog. The orchestration yields that activity directly; it no
longer races `runTurn` against `stopTurn.<n>`. Version 1.0.80 and older keep
their original Stop path.

In 1.0.82, queued work no longer waits behind a timer (issue 192): `drain` runs
queued prompts and answers at once whatever timer is armed, and `decide` merges
every queued prompt past timer items into one turn. The KV FIFO compacts
instead of dropping items. Version 1.0.81 and older keep the old queue.

---

## 1. Module Layout

```text
src/orchestration/
  index.ts       durable entrypoint (5 lines: createRuntime then runLoop)
  runtime.ts     createRuntime, runLoop, startup gates, versioned tracing
  state.ts       DurableSessionState, DurableSessionRuntime, createInitialState, constants
  utils.ts       pure helpers — prompt parsing, context-usage reducer, error classifiers
  lifecycle.ts   status, response/command writers, affinity release, summarize,
                 child digest, cron action, cancellation tombstones, continueAsNew, handleCommand
  queue.ts       KV FIFO primitives, drain, decide, processAnswer, processPendingChildDigest
  turn.ts        processPrompt, handleTurnResult, processTimer, retry / lossy-handoff
  agents.ts      sub-agent tracking, tool actions (spawn/message/check/etc.), shutdown cascade
```

### Dependency direction

```text
index.ts ──► runtime.ts
              │
              ├─► state.ts ──► utils.ts
              ├─► lifecycle.ts
              └─► queue.ts ──► turn.ts ──► lifecycle.ts ──► agents.ts ──► lifecycle.ts
                                            │                              │
                                            └─► agents.ts ─────────────────┘
```

Cycle between `lifecycle.ts ↔ agents.ts` is intentional: `handleCommand` calls
into `beginGracefulShutdown`, and shutdown writers call back into
`writeCommandResponse` / `publishStatus`. ES module function references resolve
at call time, so this is safe.

---

## 2. Runtime And State

Every helper takes a single `runtime: DurableSessionRuntime`:

```ts
interface DurableSessionRuntime {
    ctx:      DuroxideOrchestrationCtx;   // duroxide primitives
    input:    OrchestrationInput;          // wire input for this execution
    versions: { currentVersion; latestVersion };
    manager:  SessionManagerProxy;
    session:  SessionProxy;                // mutable — replaced when affinity rotates
    state:    DurableSessionState;         // mutable orchestration state
    options:  DurableSessionOptions;       // immutable per-execution thresholds
}
```

`state` is the durable control state. Helpers mutate `runtime.state.*` directly
— there is no closure of `let`s and there are no adapter shapes.

`options` holds per-execution thresholds derived from input
(`idleTimeout`, `inputGracePeriod`, `isSystem`, `parentSessionId`,
`nestingLevel`, `baseSystemMessage`). These do not change inside an execution.
Legacy `dehydrateThreshold` and `checkpointInterval` inputs are accepted but
ignored.

### Key state fields

| Field | Carried across CAN | Notes |
|---|---|---|
| `iteration` | yes | LLM-turn counter |
| `loopIteration` | no | resets each execution; bounded by `MAX_ITERATIONS_PER_EXECUTION` |
| `config` | yes | session config; mutated by `set_model`, agent merge, task-context injection |
| `affinityKey` | yes | rotates on affinity release or legacy hydration |
| `needsHydration` / `preserveAffinityOnHydrate` | yes | legacy (≤1.0.56) hydration flags |
| `pendingPrompt` / `pendingSystemPrompt` / `pendingRequiredTool` / `bootstrapPrompt` | yes | dispatch on next turn |
| `pendingToolActions` | yes | replay queue for multi-action turns |
| `carriedSteers` | yes, when non-empty | ordered `{ seq, text }` guidance accepted too late for an earlier turn; retained until consumed or closed on give-up/termination |
| `subAgents` | yes | child tracking table |
| `cronSchedule`, `taskContext`, `nextSummarizeAt` | yes | recurring task / summarization |
| `contextUsage` | yes | last context-window snapshot |
| `activeTimer` | yes (as `activeTimerState`) | wait/cron/idle/agent-poll/input-grace |
| `pendingInputQuestion`, `waitingForAgentIds` | yes | suspension points |
| `interruptedWaitTimer`, `interruptedCronTimer` | yes | auto-resume state |
| `pendingChildDigest`, `pendingShutdown` | yes | batched updates / shutdown cascade |
| `lastResponseVersion`, `lastCommandVersion`, `lastCommandId` | reread from KV at start | monotonic counters in KV |
| `cancelledMessageIds`, `emittedCancelledMessageIds` | no | tombstone sets, replay-rebuilt |
| `legacyPendingMessage` | no | one-shot legacy carry-forward |
| `orchestrationResult` | no | sentinel — when non-null, runLoop returns it |

The full type is in [state.ts](../../../packages/sdk/src/orchestration/state.ts).

---

## 3. The Main Loop

```ts
// index.ts
function* durableSessionOrchestration_1_0_81(ctx, input) {
    const runtime = yield* createRuntime(ctx, input, {
        currentVersion: CURRENT_ORCHESTRATION_VERSION,
        latestVersion:  DURABLE_SESSION_LATEST_VERSION,
    });
    if (runtime.state.orchestrationResult !== null) return runtime.state.orchestrationResult;
    return yield* runLoop(runtime);
}
```

`createRuntime` builds the runtime, restores the active timer from CAN input,
applies legacy pending-message carry-forward, runs creation-policy and
top-level agent-config gates, and returns the runtime. If a gate sets
`orchestrationResult`, the entrypoint returns it without entering the loop.

`runLoop`:

```ts
function* runLoop(runtime) {
    while (true) {
        state.loopIteration++;

        // CAN trigger 1: per-execution iteration cap (10).
        if (state.loopIteration > MAX_ITERATIONS_PER_EXECUTION) {
            yield* versionedContinueAsNew(runtime, continueInput(runtime));
            return "";
        }

        // CAN trigger 2: duroxide history-size cap (every 3 iterations, > 800 KB).
        if (state.loopIteration % HISTORY_SIZE_CHECK_INTERVAL_ITERATIONS === 0) {
            const stats = yield manager.getOrchestrationStats(input.sessionId);
            if (stats.historySizeBytes >= MAX_HISTORY_SIZE_BEFORE_CONTINUE_AS_NEW_BYTES) {
                yield* versionedContinueAsNew(runtime, continueInput(runtime));
                return "";
            }
        }

        yield* drain(runtime);                   // queue + timer fires → KV FIFO
        if (state.orchestrationResult !== null) return state.orchestrationResult;

        const turnsBefore = turnsStarted(runtime);
        const didWork = yield* decide(runtime);  // pop one unit, dispatch
        if (state.orchestrationResult !== null) return state.orchestrationResult;
        // 1.0.82: re-arm a timer released for work that ran no turn
        settleQueuedWorkAfterDecide(runtime, turnsBefore);

        if (didWork)                  continue;
        if (state.activeTimer)        continue;  // drain will race the timer next iteration
        if (state.pendingInputQuestion) continue; // drain will block waiting for an answer

        // CAN trigger 3: idle.
        yield* versionedContinueAsNew(runtime, continueInput(runtime));
        return "";
    }
}
```

Three CAN triggers: iteration cap, history-size cap, idle (no buffered work,
no timer, no pending input). The loop never returns a non-empty string itself
— termination strings (`"done"`, `"cancelled"`, `"deleted"`, `"failed"`,
policy-rejection strings) come from `state.orchestrationResult` set by command
handlers and shutdown.

```mermaid
flowchart TD
    A[runLoop start] --> B{iteration cap?}
    B -- yes --> CAN[continueAsNew]
    B -- no --> C{history-size cap?}
    C -- yes --> CAN
    C -- no --> D[drain]
    D --> E{orchestrationResult?}
    E -- yes --> Z[return result]
    E -- no --> F[decide]
    F --> G{orchestrationResult?}
    G -- yes --> Z
    G -- no --> H{didWork?}
    H -- yes --> B
    H -- no --> I{activeTimer?}
    I -- yes --> B
    I -- no --> J{pendingInputQuestion?}
    J -- yes --> B
    J -- no --> CAN
    CAN --> Y[return ""]
```

---

## 4. drain — Queue + Timer → KV FIFO

`drain` greedily moves durable queue events and fired timers into a KV-backed
FIFO buffer. It loops up to `MAX_DRAIN_PER_TURN = 50` times. Each iteration
picks one of the dequeue modes below:

| Mode | When | Behavior |
|---|---|---|
| **legacy carry-forward** | `state.legacyPendingMessage !== undefined` | replay one already-dequeued message from a pre-v1.0.32 input |
| **shutdown poll** (1.0.89) | a graceful shutdown is pending and its `agent-poll` timer is due, or a model switch cleared it. Checked before every other mode, and in the pre-dispatch sweep too | end the pass without a dequeue: `decide` polls before another message is taken, so no stream of messages and no earlier intake write holds the deadline back. A fired poll is not put in the FIFO. A pending regeneration does not advance meanwhile |
| **queued work** (1.0.82) | the FIFO or the stash holds a prompt or an answer while a timer is armed or a digest window is open; or it holds a timer item while the armed timer is idle, cron, cron_at or an ungated wait; never during a graceful shutdown | release the armed timer as a new message would (a cron or wait keeps its remaining time; a cron_at keeps its next fire; an agent wait ends, even when its poll is due; input-grace ends, the question stays open; a gate is asked again by the turn; a due cron, cron_at or plain wait becomes a timer item), then `race(dequeueEvent, scheduleTimer(10ms))`. Checked before carried guidance, so queued work that carries steers keeps its timer's time |
| **carried guidance** | carry exists and there is no unanswered question, pending shutdown, or gate wait | a pending prompt or queued tool actions take priority; otherwise a non-blocking dequeue collects queued messages (1.0.82: until the queue is empty) and, only when nothing else is queued, an internal carried-only wake |
| **active-timer race** | `activeTimer` set, OR pending child digest waiting to ripen | `race(dequeueEvent, scheduleTimer(remainingMs))`. Timer-side wins push a `{kind:"timer", timer, firedAtMs}` into the stash |
| **blocking dequeue** | nothing else to do (no timer, no FIFO, no pending prompt/tool actions) and nothing collected yet in this pass | `dequeueEvent` blocks; only allowed on the first drain iteration. In 1.0.82 a pass that has collected a message takes the non-blocking dequeue instead, so every message already queued is collected |
| **non-blocking dequeue** | otherwise | `race(dequeueEvent, scheduleTimer(NON_BLOCKING_TIMER_MS=10ms))`; timer-side breaks the loop |

Each dequeued message is routed by shape:

| Shape | Action |
|---|---|
| `{cancelPending: ["id1", …]}` | add ids to `state.cancelledMessageIds`; drop matching prompts already in stash |
| `{type: "cmd", …}` | flush stash to FIFO, then `handleCommand` |
| `{prompt: "[CHILD_UPDATE from=… type=…]\n…"}` | `applyChildUpdate` (deduped per drain pass), maybe `bufferChildUpdate`, maybe resolve `wait_for_agents` |
| `{answer, wasFreeform}` | stash `{kind:"answer", answer, wasFreeform}` |
| `{prompt, bootstrap?, requiredTool?, clientMessageIds?}` | possibly augment with timer-interrupt context, then stash `{kind:"prompt", …}` |
| else | log and skip |

While a graceful shutdown is pending, a prompt or an answer is not stashed but
dropped and reported ([§8](#8-graceful-shutdown-cascade)).

After the loop, any items still in the stash are appended to the FIFO via
`appendToFifo`. In 1.0.82 a stashed timer item whose kind (type, and gate for
waits) is already queued is not added: one fire runs the schedule once.

### Settling a released timer (1.0.82)

A timer that `drain` releases for queued work, or that a newly arrived prompt
releases, is recorded on the runtime (`releasedForQueuedWork`). After every
`decide`, and before every regeneration stage (which bypasses `decide`), the
run loop calls `settleQueuedWorkAfterDecide`. "A turn was attempted" means
`processPrompt` started one (`runtime.turnsStarted` moved), whatever its
outcome: completed, gate-refused, a returned error or a thrown failure.

| After decide | What happens |
|---|---|
| a turn was attempted | the record is dropped: the turn path owns the timers (its continuation re-arms the released timer as before; a terminal error parks for outside input). Queued `idle` and `input-grace` items are removed: the turn restarted the hold window, so they would only release the worker or replace the timer the turn armed |
| no turn, and decide armed a newer timer | the newer timer stays; the record is dropped |
| no turn, and a follow-up (not held by an agent wait) or queued tool actions are now pending | the record is kept, so that work runs next instead of waiting behind the old timer; its turn settles the record |
| no turn otherwise (the prompt was cancelled, or the timer item ran no turn) | the released timer is armed again exactly as it was; the remaining time the release saved, and an agent wait it ended, are restored |

While a record exists, `decide` drops a queued `idle` or `input-grace` item,
and an `agent-poll` item when no agent wait is live, instead of running it:
the live timer was released for it, and running it would release the worker
or arm its own timer in place of the live one. While an agent wait is live, a
queued poll still runs: it is what resolves the wait or arms its next poll.
The record lives in one execution only; continue-as-new never carries it.

In 1.0.82 a model switch or a regeneration flip that clears an `agent-poll`
timer also ends the agent wait (outside a graceful shutdown). Before, the
wait ids rode the continue-as-new without a poll, so the new execution held
its own continue or grounding prompt and continued as new without running it.

### KV FIFO buckets

`FIFO_BUCKET_COUNT = 20` keys (`fifo.0` … `fifo.19`), each capped at
`MAX_BUCKET_BYTES = 14 KB`. Items are appended to the highest non-empty bucket;
when serialized size would exceed the cap, a new bucket is allocated.
`popFifoItem` pulls from the lowest non-empty bucket; `popNextDispatchFifoItem`
takes the first prompt or answer anywhere (interactive work goes ahead of
queued timer fires) and reports how many items preceded it.

In 1.0.82, when an append reaches a full last bucket, the FIFO is compacted:
every item is re-packed from bucket 0, in order. Only when all 20 buckets are
full after compaction does an item not fit; the stash then records a
`session.fifo_overflow` event with the lost items' client message ids and
does not mark those ids as seen, so a resend runs. 1.0.81 and older dropped
such items with an info line.

An item larger than a bucket is stored in a bucket of its own, but the runtime
fails the whole orchestration on a KV value above duroxide's
`MAX_KV_VALUE_BYTES` (64 KiB), and the Web API accepts prompts up to 2 MB. In
1.0.81 and older one prompt or answer over 64 KiB therefore failed the session
for good. In 1.0.82 no item whose bucket value would exceed
`MAX_FIFO_ITEM_BYTES` (60 KiB, in UTF-8 bytes) is written:

| Item | What happens |
|---|---|
| A prompt or answer that is too large as sent | Refused when it arrives, before anything changes: no timer is released, no child digest is taken, and its client message id is not pending, so a resend that fits runs. An armed timer keeps running to its own deadline, and the pass goes on collecting the messages behind the refused one. Reported in `session.fifo_overflow` (reason `too-large`) with an error trace. |
| A prompt that fits, but not with drain's timer note | Queued without the note; the released timer keeps its saved time. |
| A prompt that fits, but not with the buffered child digest | Queued without the digest; the digest stays buffered for a later turn. |
| A fired timer item (a wait's copy of the turn's text, an input question) | Never refused for size: a compact copy without the unused text is queued. Timer items that fit are queued unchanged. |
| Any item when all 20 buckets are full | Reported as before (R8), reason `full`. A compact timer copy that fits the item cap but finds no room is also `full`. |
| A prompt that took the child digest or the rehydration note, then is not queued (the FIFO is full, or a tombstone cancels it in the same pass) | The digest and the note are given back. A given-back digest is merged with the pending one by arrival order (per child the newer entry wins, but a completion is not replaced by a later note; a restored digest that another prompt takes again keeps its age) and runs once, later. If the given-back digest was ready, the merged one is ready: owed updates run as soon as the queue allows. |

The event names each lost item's reason, and a refused item's client message
id is not marked as seen. The session keeps running. Items that fit take
exactly the same path as before. Other KV values the orchestration writes (the
latest response, command responses) are not covered by this cap.

### Regeneration activities carry the request's mode (1.0.91)

1.0.91 schedules `runRegenSpawnDistiller` with `requestedMode: "llm"` (reached only for an llm request) and
`runRegenDistill` with the mode of the request it accepted (`"llm"` or `"deterministic"`). The activities use a
model only for an explicit `"llm"`; an unmarked input, as every frozen handler (1.0.82–1.0.90) schedules it, gets the
deterministic package and no distiller session. Duroxide compares each durable call's input on replay, so 1.0.89
(main's signals release) is frozen in `orchestration_1_0_89/` exactly as main deployed it and in-flight 1.0.89
sessions keep replaying on it. PR 457 builds had frozen a different 1.0.89 (the queued-message recheck, now in 1.0.91);
an environment that ran one must be drained or reset before the merged build (`docs/developer/deploy/aks.md`).

### Queued session messages are rechecked (1.0.91)

A session message (`send_session_message`, `reply_session_message`) is checked
when it is sent, and it carries its admission in a client message id: its
operation (`send`, `request` or `response`), the identity configuration
fingerprint that admitted it, and the sending session
(`session-message-admission.ts`). It is sent only to a session whose
orchestration is 1.0.91 or later; an older or unknown version gets nothing, so
no worker drains it without the check. A Workflow send state's message and a
request state's request are checked when they are queued
(`store.deliveryReleaseRefusal`); their outbox row is their admission.

What a queued item is comes from the stored item only: its stamped sender (a
client cannot claim an agent or system sender) and its ids, never from a header
in its text (`queuedMessageClassOf`). An item is admitted (it carries an
admission), a Workflow message (its Workflow id and the runtime's Workflow
sender), legacy (no admission, one session-message header and the agent sender
that header names), or quarantined: anything else that looks like a session or
Workflow message without being a person's own words, such as a header with no
sender or two messages merged into one item by an older execution. A
quarantined item is never released and never treated as ordinary input.

Readable text is queued only for a recipient that rechecks it at its release: a
session message is sent only to a 1.0.91 session, and a Workflow send outside
the durable intake or a request state's request fails `unsupported_contract` for
an older or unknown recipient, before anything is queued (`releaseCheckedVersion`).
Nothing is added to such an item's text on arrival (no timer note, resume note or
child digest), so the item's decision covers all of it.

In 1.0.91 the recipient rechecks each such item in the `recheckSessionMessage`
activity, each time a fresh call, so an earlier allow is never reused:

- at its arrival (drain and the pre-dispatch sweep), before anything is taken
  or attached for it and before duplicate suppression;
- at its release: the FIFO dispatch and every owed retry;
- at the final release, in `processPrompt`, after the last wait of the turn's
  preparation and immediately before the turn is dispatched. This covers the
  turn's own prompt (also a carried pending prompt) and each prompt the budget or
  workspace gate held (`budgetStash`), at every dispatch that would fold them in.
  They are decided together at one release boundary (`releaseSessionMessages`,
  `decideQueuedRelease`), each with its own allow or deny: every party is read in
  one statement before and after the Workflow messages' outbox checks, a change in
  between decides again, and the decisions are then made synchronously on that
  read, so no allow waits on another item's check. Reporting a refusal to its
  sender reads and writes that session, so after any report the items still
  allowed are decided again; the release returns only on a decision that refused
  nothing new, and nothing waits between that decision and the return.

The check reads the catalog then: both sessions live, the configuration the
same as the admitting one, and the interaction rule for the message's
operation (for a legacy message, the operations it can be, and only when an
older execution is proven to have carried it, or when both sessions run as the
ambient default identity). A Workflow message is rechecked
against its outbox row: the same run, recipient and mode, and
`deliveryReleaseRefusal` now. A refused item is dropped alone (it never merges
with another prompt): nothing enters the recipient's duplicate window, nothing
is recorded on the recipient, its carried work is given back, and the sending
session (a Workflow's own session for a Workflow message), when known from
trusted data and live, gets `session.message_undelivered` with only the fixed
reason and stage. A quarantined item has no trusted sender, so it is only
traced on the worker. A follow-up queued behind a carried message
(`queueFollowup`, a workspace wake) is kept as the next turn's note instead of
being merged into the message, so a refusal at the final release drops only
the message's text: the turn still runs once for the note, the held prompts and
any invocation it carries, as a system-only turn. Every note derived from a
refused item (a `[SYSTEM: ...]` block in its text) is dropped with it, and a
queued item's text is never traced. A queued message an older execution carried
(an input without `queuedMessagesSeparated`) may hold merged follow-ups. Between
two sessions of the ambient default identity (the only one an older release
knew) it is released whole under the interaction rule, so an upgrade loses no
message that was in flight; otherwise it is quarantined, and one fixed wake
(`OLDER_CARRY_WAKE_PROMPT`) runs in place of a pending one. Two session messages
merged into one item have no single sender and stay quarantined. A failed check refuses. TLA+:
`docs/formal/session-messaging/QueuedSessionMessage.tla`.

### Prompt timer-interrupt augmentation

When a user prompt arrives while `activeTimer` is set, drain captures the
timer's remaining time, saves it to `interruptedWaitTimer` /
`interruptedCronTimer`, clears `activeTimer`, and appends a `[SYSTEM: …]`
context block to the prompt explaining the interrupt. `handleTurnResult` later
auto-rearms the saved timer once the LLM responds.

For an `idle` timer the prompt simply cancels the timer. For `agent-poll`,
drain also clears `waitingForAgentIds` so the wait-for-agents resumes
naturally.

---

## 5. decide — Pop One Unit Of Work

```ts
function* decide(runtime) {
    // 1.0.89 — a pending shutdown starts no turn; only its poll runs (section 8).
    if (state.pendingShutdown) {
        if (state.activeTimer?.type !== "agent-poll") yield* processTimer(runtime, agentPoll);
        return true;
    }

    drainLeadingQueuedScheduleActions(runtime);

    // Priority 1 — replay queued tool actions (multi-action turn carry-forward).
    if (state.pendingToolActions.length > 0) {
        const action = state.pendingToolActions.shift();
        yield* handleTurnResult(runtime, action, "");
        return true;
    }

    // Priority 2 — pendingPrompt (CAN carry-forward or queueFollowup output).
    // Held while waiting on agents so confirmations can merge with agents-done.
    if (state.pendingPrompt && !state.waitingForAgentIds) {
        const prompt = state.pendingPrompt;  // capture
        state.pendingPrompt = undefined;
        // …
        yield* processPrompt(runtime, prompt, isBootstrap, requiredTool);
        return true;
    }

    // Priority 3 — FIFO item (interactive prompt/answer prioritized over timers).
    const picked = popNextDispatchFifoItem(runtime);  // { item, before }
    if (picked) {
        switch (picked.item.kind) {
            case "prompt":      // (with predispatch sweep + prompt batching)
            case "answer":      yield* processAnswer(runtime, item); break;
            case "timer":       // 1.0.82: other queued items of this kind are removed
                                yield* processTimer(runtime, item);  break;
            case "agents-done": queueFollowup(runtime, item.summary); break;
        }
        return true;
    }

    // Priority 4 — buffered child digest (if ripe and not waiting on agents).
    if (state.pendingChildDigest?.ready && state.pendingChildDigest.updates.length > 0
        && !state.waitingForAgentIds) {
        yield* processPendingChildDigest(runtime);
        return true;
    }

    return false;
}
```

### Prompt batching

When a `prompt` FIFO item with `clientMessageIds` is popped, decide first runs
`sweepMessagesBeforePromptDispatch` (a 100ms tombstone sweep). If still alive,
it merges the prompts queued after it into one combined turn (joined with
`\n\n`, ids concatenated, bootstrap kept equal on both sides, requiredTool
first-wins). Bootstrap and ordinary prompts do not merge. This collapses
rapid-fire user messages into a single LLM turn.

In 1.0.82 (`collectMergeablePrompts`) the merge reads the FIFO in place, from
the position the dispatched prompt held: timer items (and `agents-done` items
left by older versions) are stepped over and stay where they are; an answer
or another item kind ends the merge, and so do a bootstrap mismatch and a
carried-steers wake; there is no size limit; only the merged and the
cancelled prompts are removed. Up to 1.0.81 the merge
popped the FIFO head to peek and put a non-prompt back at the head, so a timer
item at the head stopped every merge and never ran while prompts were queued.

A carried-only wake is separate from ordinary and bootstrap prompts. It never
merges with another FIFO prompt. Guidance still rides with an ordinary prompt
that was already pending when the earlier turn ended.

### Pending child digest

A child update buffered into `pendingChildDigest` is held for
`CHILD_UPDATE_BATCH_MS = 30s` (the digest "ripens"). When ripe and decide
reaches priority 4, `processPendingChildDigest`:

- if `activeTimer.type === "wait" | "cron"`, save the remaining time as
  `interruptedWaitTimer` / `interruptedCronTimer` (kind `"child"`) and dispatch
  the digest as a system-only turn; the timer auto-rearms after the turn
- if `activeTimer.type === "idle" | "agent-poll"`, just clear the timer
- otherwise dispatch the digest immediately as a system-only turn

---

## 6. Turn Lifecycle

### processPrompt

```mermaid
sequenceDiagram
    participant Decide as queue.decide
    participant Turn as turn.processPrompt
    participant Life as lifecycle
    participant Session as session-proxy
    participant Manager as manager proxy
    participant Result as turn.handleTurnResult

    Decide->>Turn: prompt, bootstrap?, requiredTool?, clientMessageIds?
    Turn->>Life: wrapWithResumeContext for legacy hydration input
    Turn->>Turn: normalize prompt and trailing system context
    Turn->>Session: hydrate (with retry) if needed
    Turn->>Manager: loadKnowledgeIndex (best-effort)
    Turn->>Life: publishStatus("running")
    Turn->>Session: runTurnV4 / runTurnEpochV4(prompt, bootstrap, iteration, carriedSteers)
    Note over Turn,Session: yield the turn directly; no Stop dequeue, race, or abortTurn
    alt throws
        Turn->>Turn: classify error → fatal / auth / connection / generic
        Turn->>Life: release affinity + durable backoff + CAN if retryable
    else result
        Turn->>Turn: clear consumed carry unless error; append lateSteers
        Turn->>Turn: updateContextUsageFromEvents
        Turn->>Life: maybeSummarize, refreshTrackedSubAgents
        Turn->>Turn: drainLeadingQueuedScheduleActions, push queuedActions
        Turn->>Result: handleTurnResult(result, prompt)
    end
```

### Error / retry classification

| Error | Action |
|---|---|
| Contains `SESSION_STATE_MISSING_PREFIX` | publishStatus failed, updateCmsState failed, **throw** (fatal — duroxide will mark execution failed) |
| `isAuthFailureError` | publishStatus error with `authFailure: true`; write CMS `error` with `closeControls: true`, clear carry, **return** without retry |
| Returned error with `retryable: false` | write CMS `error` with `closeControls: true`, clear carry, **return** without retry |
| `isCopilotConnectionClosedError` and `retryCount ≤ COPILOT_CONNECTION_CLOSED_MAX_RETRIES (3)` | release affinity when persistence is enabled, scheduleTimer 15s, CAN with incremented retry count and carry |
| `isCopilotConnectionClosedError` and retries exhausted, persistence enabled | record `session.lossy_handoff`, release affinity, CAN with `rehydrationMessage`, retained carry and `retryCount = 0` |
| Connection-loss retries exhausted without persistence | write CMS `error` with the existing give-up message and `closeControls: true`; clear carry and return |
| Legacy hydration retries exhausted | write CMS `error` with the existing exhaustion message and `closeControls: true`; clear carry and return without running the turn |
| Any other error and `retryCount < MAX_RETRIES (3)` | release affinity when persistence is enabled, scheduleTimer `15 * 2^(retryCount-1)` seconds, CAN with incremented retry count and carry |
| Any other error and retries exhausted | persist CMS `error` with `closeControls: true`, clear carry, publishStatus error with `retriesExhausted: true`, **return** (waits for next user input) |

The same classifier handles both `runTurn` throws and `TurnResult` of type
`error` — phase tag distinguishes them in emitted events. Returned errors count
toward the same retry budget as thrown errors; returned authentication failures
stop immediately with the fix-your-key guidance rather than entering retry.

**The first message of a system agent (1.0.90)** has no last attempt, because the
agent sets its timer in this turn. While `state.firstMessageOwed` is set, every
failure of the table except the missing session state takes the "any other error"
way, also a sign-in error and an error with `retryable: false`: an admin can
correct the key or the model meanwhile. The pauses are 15 s, 30 s, 1, 2 and 4
minutes, then 5 minutes each. The attempt is the same turn, kept in
`state.ownedRetry`. The pause is a wait with the gate `first_message`, so commands
go on, and a message starts the next attempt at once. The row has the state
`error`, and its text gives the time of the next attempt. `session.error` comes
once, after the third attempt. A change of the model starts the next attempt, and
no other turn. A first message that began on an older version keeps its three
attempts.

A Stop of this turn is no answer to the message either. The message comes again
after 5 minutes in the same way, as a turn with a new name. The parent hears of
no failure, and the count of the attempts begins anew. The Stop of any other turn
is final.

**A schedule after a turn that failed for good (1.0.90, issue \#614).**
`scheduleGoesOn` is the last step of every such turn. If the session has a `cron`
or `cron_at` schedule, it arms the next wake-up as after a turn that worked: at
its normal time, or after the rest of an interrupted interval. A failed wake-up of
`cron_at` counts for `max_fires`. The status stays `error` until a turn works.
A sub-agent tells its parent once when it begins to fail (`state.failureTold`),
for every kind of failure but a sign-in error. It tells it again after a turn
worked, or when a message came.

**What a failed turn did (1.0.90).** An error result carries the schedule changes
(`cron`, `cron_at`, set and cancel) and the folder changes that the tools accepted
before the failure (`acceptedChanges` in `managed-session.ts`). They apply before
the next attempt. So a cancelled schedule does not come back, and a schedule that
the agent set is there. When a turn sets or cancels a schedule, a fire of the old
one that still waits in the queue goes with it.

#### Copilot runtime loss

When the Copilot runtime child of a pooled client exits during a turn (an OOM
kill, for example), the turn ends within moments, not at the 300 s inactivity
watchdog. The SDK has no public exit hook, so the worker watches each runtime it
starts through Node's `child_process` diagnostics channel (documented, but
marked experimental in Node) and the SDK's undocumented runtime arguments
(`--headless --stdio`), in `copilot-runtime-monitor.ts`, and races every turn
against that runtime's exit. If a stdio client start binds no runtime (a Node
or SDK change broke the binding), the worker warns once and counts it as
`pilotswarm.copilot_runtime.exits{outcome="unclaimed"}`: that client runs
unwatched, as before #329. `runtime-loss.test.js` kills a runtime found by its
process tree, not through the monitor, so it catches such a break. An exit
after startup is logged with its pid, exit code, signal, the `oom_score_adj`
the worker gave it (if `copilotRuntimeOomScoreAdj` is set) and the warm sessions
on that runtime, and counted on `pilotswarm.copilot_runtime.exits`. An exit
heard while the SDK is starting the same client is decided when the start
settles: the SDK's own restart stops the previous runtime first.

The turn returns `Copilot runtime exited (pid …, code …, signal …) during the
turn: Connection is closed.`; a disposed or not-connected connection, or a
session the SDK marked disconnected, gets the same `Connection is closed`
wording. Either way the turn takes the connection-closed retry above, without a
change to the orchestration. The worker decides the loss once, from typed
evidence: the runtime's recorded exit (waiting up to 1.5 s for it, because stdio
can close before the process's exit event) or the SDK's disconnect errors. The
result carries `transportLoss: true`; a provider error that merely quotes the
wording is not a loss and commits normally. A result the turn already had
before the exit keeps its type. Before it returns, the worker:

- removes the dead client from the client pool and force-stops it;
- drops the warm session (`invalidateWarmSession`, with a bounded destroy);
- skips the snapshot commit and leaves the turn sentinel dirty, emitting
  `session.snapshot_unpublished { reason: "transport_loss" }`.

A turn that ends with an error before its model ran (`notRun: true`, for example
because its sandbox gave no answer) has nothing to save. It skips the commit in
the same way, with the reason `not_run`. The orchestration keeps what came with
the prompt for the next attempt, as after a gate refusal: held prompts, their
images and the workspace notes (`modelGotPrompt` in `orchestration/turn.ts`).

Other warm sessions on the same runtime are dropped when they are next used, by
a turn or by a spawn or workflow capture. The idle eviction sweep, the one
live legacy publish path, never publishes a local dir whose turn sentinel is
dirty or whose turn was cut: it deletes the dir with a warning trace, and the
last committed snapshot stays authoritative.

At the exit, the worker kills the tool shells (sync or background) of every
session on that runtime that were still running at the session's last
listing (#385). It also kills the daemons left in a shell's own process
session or group, when that session or group could be bound at a listing.
Shells run in their own session, so they outlive the runtime, and no runtime
is left to cancel them. The worker lists each session's shells while the
runtime runs (on `session.background_tasks_changed`), because only then can a
shell's session be told apart from the runtime's. A list answered after the
exit, including a teardown's or a shutdown's, binds and cancels nothing. A
kill counts as done only when every process it had to check was signalled or
proven gone; otherwise the shell stays listed and is killed again at the
session's next teardown. When the handle is still open and the exit cannot
read the process table in full before it signals anything, it signals nothing
and leaves every bound shell to the next kill: the teardown, or the handle's
close when the teardown ran no kill after the exit. During a worker shutdown's
stop, it leaves the shutdown's kill only the shells that kill tries in full:
those the shutdown's list found with the handle's scope, when the handle has
one, and bound either to the handle's process or to no process (the
shutdown's kill then uses the handle's). It kills the others as far as the
table can be read. A child left out of the table would otherwise be lost once
its shell died and it was re-parented.
The shell also keeps the processes below it that the
kill could not read or signal; the next kill tries each by its own pid and
start time, so it is still reached after the shell died and it was
re-parented. Each process is walked once per shell, and once the deadline has
passed a kept process is kept without a walk. A process the worker cannot
read (a `/proc` that hides it) is not found. Each signal reads its target
again first (`/proc`, or `ps -p` elsewhere), so a pid that changed hands since
the table was read is spared. The kill of listed shells sweeps a shell's
session or group whose leader is gone only when it saw that leader, with its
recorded start, before it signalled anything (in its first table, or by a read
of that pid; a zombie leader counts). Otherwise the id may lead another
session or group by now: it skips that sweep, though it still kills the
shell's own tree, and when live processes remain there the shell stays
unconfirmed (#453). A kill with a deadline starts no read after it:
a `ps` read gives up at it, and a `/proc` table read finishes the file it is
reading and reads no more; rows left unread leave the kill unconfirmed. The
reads that bind a teardown's shells and a shutdown's listed shells, and the
checks that each still runs, have the same deadline. A shell is bound only
from a table whose read started in time, and a task that reports a new pid
loses its old binding until one is read. A shutdown list whose table is not
read in full by its deadline uses the shells listed earlier. On Linux, a
start becomes a time with the boot time (`/proc/stat`) and the clock tick
rate (`/proc/self/auxv`). Both are read once, before the first table or
process read in time whose starts are converted, and never after a deadline;
a kill compares raw starts and never reads them. A start that cannot be
converted in time leaves its shell unbound, and its task counts as
running. A
teardown's kill has the teardown's deadline, shared with its cancel, and a
kill at the handle's close has its caller's deadline when there is one; the
kill at the exit has none. A teardown is the session's last kill: it signals
what a partial table shows, and what it cannot confirm in time is logged as a
warning and not retried. A listed shell that
could not be bound is not signalled; the exit logs it as a warning. Shells on
a handle already closed (destroyed before the exit kill ran) are killed as far
as the table can be read, and what is left is logged as a warning and not
retried. At a worker shutdown, the
shutdown's own kill tries the shells its list before the stop found, with the
processes their handle kept since; a shell that list could not bind again
keeps its earlier process identity, not its earlier scope. The shutdown's kill
logs only what it ended.
Not covered: a shell started just before the exit, a daemon whose shell had
already ended, a daemon in a session or group whose leader ended and was
reaped before the kill (for example, an earlier kill ended it, or the shell led
it and ended after it was last listed), a session or group id that passes to a
new leader during one kill and whose new leader exits before the sweep, a
child that a kept process starts after the first kill, once that process dies,
a child left out of a partial process table at the session's last kill, and,
during a worker shutdown, a daemon in the scope of a shell the shutdown's list
bound differently when the exit cannot read that scope. Ending the whole
process tree on an exit belongs in the SDK. POSIX only.

With a versioned session store, the retry starts a fresh runtime and its
preamble resumes from the last committed snapshot on whichever worker takes
it. When the lost turn was the session's first, nothing was committed, so the
retry starts the conversation afresh instead of recording a lossy hand-off; a
worker reads that from the lost turn's `snapshot_unpublished` event
(`freshChain`). The turn after a stopped first turn starts fresh the same way.
A record from an older worker, or a failed read of the records, gives no
proof, and the lossy hand-off still runs. Without a versioned session store
there is no commit gate: a retry on the same worker resumes the dead runtime's
local dir. A runtime that stays alive but stops answering still ends at the
inactivity watchdog.

A tool call in flight when the runtime dies is not awaited. A worker tool's
`turnSignal` is aborted, and the inline control tools stop before their next
external step: sub-agent and agent-session management (`spawn_agent`,
`message_agent`, `complete_agent`, `manage_agent_session` and the like),
cross-session messages, model and context changes, the `check_agents` memo and
the canvas writes. Each check is made right before its write, after any await
that precedes it; a canvas draw whose event is recorded is published, and its
cache writes finish. Reads and the Workflow tools are not fenced. The retry
re-runs the turn from the last commit, so an effect completed before the loss
can run again: tool effects are at-least-once.

### handleTurnResult

The big switch on `result.type`. Two pre-passes:

1. `coerceChildQuestionToWait` — if a child returns `completed` with content
   beginning `QUESTION FOR PARENT:`, rewrite to a 60s `wait` so the child
   stays alive waiting for the parent's reply.
2. `synthesizeWaitInterruptReplyIfNeeded` — if a user-interrupt timer is
   pending and the LLM replied with empty content, synthesize
   `"I'm here. Resuming the timer."` as a visible assistant message.

| `result.type` | Behavior |
|---|---|
| `completed` | `writeLatestResponse`; if sub-agent, notify parent (system sub-agents return immediately); forgotten-timer safety check; auto-resume `interruptedWaitTimer` / `interruptedCronTimer`; else if `cronSchedule` set, arm cron timer; else if blob+idleTimeout enabled, arm idle timer; else fall through (loop will CAN) |
| `wait` | a workspace refusal holds the prompt and arms a workspace retry; a budget refusal stashes the prompt, then follows the normal wait path; the normal path clears `interruptedWaitTimer`, ensures `taskContext`, applies the parent wake policy, lets `planHoldRelease` decide affinity release, writes a response if `content`, and arms the wait timer |
| `cron` | `applyCronAction` — set or cancel `cronSchedule` in state |
| `cron_at` | `applyCronAtAction` — set or cancel the wall-clock schedule (`cronAtSchedule`) in state |
| `input_required` | write the question and set `pendingInputQuestion`; with persistence, arm input grace when positive or the idle hold directly when zero; no timer without persistence or with a negative grace; an answer within the hold lands warm |
| `cancelled` | trace and return. The worker saved nothing; the duroxide retry runs the turn again from the last saved snapshot, except a Workflow agent turn whose visit was already reported, which is not run and whose conversation is recorded as lost |
| `stopped` | record `session.turn_stopped` with the turn index and client message ids, write idle, reset retry count, and resume timers/cron; no automatic turn retry and no legacy system Stop message |
| `spawn_agent` / `message_agent` / `check_agents` / `list_sessions` / `wait_for_agents` / `complete_agent` / `cancel_agent` / `delete_agent` | `handleSubAgentAction(runtime, result)` |
| `error` | retry classifier (above) |

### Stop, Steer, and carried guidance (1.0.81)

All rebuilt proxies use the `turn-control-v1` activity contract. Ordinary turns
use `runTurnV4`; epoch-start turns use `runTurnEpochV4`. These tasks carry only
`pilotswarm.turn-control.v1`, so workers without that capability cannot execute
them, even if they register the activity names. Non-turn manager activities
retain the handoff contract. Workspace checks and releases retain workspace
routing.

The worker records accepted controls and their outcomes. The orchestration
receives `lateSteers` in the result and adds them to `state.carriedSteers` in
order. Each later turn receives a copy in its metadata. A non-error result
clears the old carry only when `carriedSteersConsumed === true`, before adding
any new late guidance. This includes an authorized stopped consuming turn:
the discarded guidance must not run again. A returned retryable error retains
the carry even after the model ran, because the retry re-sends the original
prompt and folds the same guidance again. Throws, provider-admission errors,
budget/workspace waits, and stale starts do not establish consumption.

An unanswered question holds guidance for the user's answer. Otherwise it runs
with pending ordinary work, or starts an internal carried-only turn using
`CARRIED_STEERS_WAKE_PROMPT`. The worker replaces that marker with guidance text;
it must not reach the model or become a second user message. Each carried-only
attempt is a bootstrap turn, including retries. Timer, hydration, and child
digest notes remain trailing system context rather than changing the marker.

The wake enters the same timer-interrupt path as a user message. It preserves
the remaining wait or recurring schedule. If an agent wait holds a follow-up,
the carry ends that wait and rides with the follow-up instead of spinning the
run loop. A pending graceful shutdown holds guidance for terminal closure.

There is no extra carried-steer closing activity. The worker's existing turn-end
write records `ran` or `stopped` once. Give-up CMS `error` writes pass
`closeControls: true` and close unresolved guidance as `gave_up`. Terminal writes
close controls in SQL without that option. Orchestration state clears on the
corresponding consuming, give-up, or terminal path. Control outcomes remain
immutable; the separate closing record identifies what happened to carried
guidance.

### The prompt envelope on a retry (1.0.81)

The retry of a failed turn continues as new with the turn's prompt. In 1.0.81
it also carries the prompt's envelope: its `clientMessageIds`, `sender` and
image `attachments` (input fields; state `pendingClientMessageIds`,
`pendingSender`, `pendingAttachments`), and the retried turn passes them to the
worker again. A retry that records the prompt (for example after a lossy
handoff) records it with the ids the sender's outbox waits for and the right
sender, and the model still gets the images. No new yields; frozen versions
keep the earlier carry.

### Converted queued messages and the cancel set (1.0.81)

A steer may replace a queued message (Steer now; session turn control design
4.14). A turn result carries `replacedClientMessageIds`: the queued messages
that the turn's delivered converted steers replaced. Right after the result is
parsed, before anything can be dequeued, the orchestration adds them to
`state.cancelledMessageIds` and records `pending_messages.cancelled` with
reason `converted_to_steer` (one `recordSessionEvent` yield, only when the
list is not empty). The existing drop paths then drop the message wherever it
waits: the duroxide queue (`drain-incoming`, `predispatch-incoming`), a drain
stash or the FIFO (`decide-fifo`, `decide-merge`). The give-up state writes
(`updateCmsState` with `closeControls`) return the same list for the given-up
turn, and the orchestration applies it the same way.

The cancel set is carried across continue-as-new (`cancelledMessageIds`
input, the newest 200 ids). An id leaves the set, and joins the 20-id
duplicate window, when its prompt is dropped. Before this, a retry's
continue-as-new lost the set, so a replaced or cancelled message could run.

### Rolling deployment and rollback

A turn cut by a lost activity lock is never saved, and a saved `cancelled`
result (from a build before this rule) is run again rather than adopted. If
an older worker saves a `cancelled` attempt after a newer one started the same
turn, the newer one returns its result unpublished
(`foreign_cancelled_winner`) and the retry runs on top of the older commit.
Stop every worker before an upgrade to rule this out.

The frozen 1.0.80 tree keeps its literal version and original Stop race. New
sessions use 1.0.81; old sessions move to the latest version only through the
existing continue-as-new mechanism. Disabling Steer is not an orchestration
rollback. Retain V4-capable workers until 1.0.81 sessions drain, unless a
separately authorized coordinated rollback restores both code and durable state.

1.0.83 (the durable workflow intake, released with the Workflow work and
switched off: no worker sets the `workflowIntake` capability) keeps the same
version pattern. 1.0.82 is frozen in `orchestration_1_0_82/` and
stays registered: in-flight 1.0.82 histories replay on it, and each such
session moves to 1.0.83 at its next continue-as-new, which carries its queued
prompts (the KV FIFO), its pending child digest, its rehydration notice and
its model.

Its deployment is not rolling (owner decision 2026-11-08): stop every worker,
deploy, then start them. Duroxide does not route orchestration items by
version. A worker of the previous image that fetches a 1.0.83 (or Workflow
controller) item has no such version registered and abandons it with
duroxide's unregistered-version backoff; after its maximum attempts (10 by
default) duroxide marks the item poison and the session fails. Nothing makes
a worker of the new image win that race, so no old worker may run once a
1.0.83 item can exist: that is, once a worker, portal, MCP server or terminal
UI of the new release has started. 1.0.83's turn and intake activities carry
the workflow-request capability tag, which the previous image does not
declare, so an old worker never fetches those activities. The commands are in
`deploy/scripts/README.md` ("Upgrading to this release: stop, deploy, start").
Run one image per database and leave no old workers in another namespace.

### processTimer

Fired timers reach decide as `{kind:"timer", timer, firedAtMs}`. `processTimer`
dispatches by `timer.type`:

| `timer.type` | Behavior |
|---|---|
| `wait` | record `session.wait_completed`; build resume system-prompt with original `waitReason` and `taskContext`; `processPrompt(systemPrompt + timerPrompt, bootstrap=false)` |
| `cron` | record `session.cron_fired`; `processPrompt(cronPrompt, bootstrap=true)` (with resume context if `shouldRehydrate`) |
| `cron_at` | record `session.cron_at_fired` for the scheduled occurrence; fire the wall-clock schedule and re-arm the next occurrence |
| `idle` | release workspace and worker affinity; the activity's committed snapshot remains authoritative |
| `agent-poll` | poll each non-terminal child via `getSessionStatus`; if all done, `maybeResolveAgentWaitCompletion`; else if shutting down past deadline, `finalizePendingShutdown`; else re-arm with shutdown-poll or 30s |
| `input-grace` | arm the input-required idle hold; its eventual expiry releases affinity |

---

## 7. Sub-Agents

Sub-agents are first-class orchestration state. The parent tracks them in
`state.subAgents: SubAgentEntry[]`.

### Spawn / message / control

`handleSubAgentAction` dispatches eight tool-shaped results:

| Action | Effect |
|---|---|
| `spawn_agent` | enforce nesting cap (`MAX_NESTING_LEVEL = 2`) and count cap (`MAX_SUB_AGENTS = 100`); resolve agent definition if `agentName` given; build child config (model / tools / system message); `manager.spawnChildSession`; push entry; queueFollowup `[SYSTEM: Sub-agent spawned…]` |
| `message_agent` | `manager.sendToSession(child, msg)` |
| `check_agents` | poll `getSessionStatus` for each tracked agent, update local status, return summary as followup |
| `list_sessions` | `manager.listSessions(filters)` and return as followup |
| `wait_for_agents` | set `waitingForAgentIds`; arm 30s `agent-poll` timer |
| `complete_agent` | send `done` cmd to child |
| `cancel_agent` | send `cancel` cmd to child |
| `delete_agent` | if child is terminal, `deleteSession` directly; else send `delete` cmd |

Each branch ends with `queueFollowup(...)` so the parent's next turn sees the
result of the action.

### Child update routing

When a child calls `wait` or `completed` it sends a
`[CHILD_UPDATE from=<sessionId> type=<update>]\n<content>` prompt to the
parent's `messages` queue. drain parses this, calls `applyChildUpdate` (which
updates the local `subAgents` entry and the agent's `getSessionStatus`), then
`bufferChildUpdate` (which adds it to `pendingChildDigest`).

In 1.0.82 an update that arrives while user work waits to run (a prompt or
answer collected in the same drain pass, or queued in the FIFO, and also in the
pre-dispatch sweep) is applied from its own fields at once, but its status
lookup is put off (`state.deferredChildProbes`, one entry per child, latest
update type, carried across continue-as-new):

| Situation | What happens |
|---|---|
| Until the lookup is settled | The child keeps the status its update gives: `completed`, `failed` or `cancelled` from those types, and `waiting` for a `wait` update, so a digest or a `wait_for_agents` never reads a stale `completed`. |
| The next turn | The listing of children every turn already takes (`refreshTrackedSubAgents`) settles the lookups with the same rules as a lookup, before the turn result is handled. No extra activity. |
| The listing fails | The lookups are done one by one after that turn. |
| The user work goes away (cancelled in the pass or at dispatch, or refused) | The lookups are done at once, before drain can wait for anything. |
| An agent wait is live, a `wait_for_agents` action is queued, or a shutdown is pending | The update is looked up at once, as before. |

In the issue 192 stress run, 10 updates behind a collected prompt cost 10 lookup
activities, 4.3 s, before its turn. Updates dequeued before the prompt in the
same pass are still looked up at once, as in 1.0.81.

`pendingChildDigest` batches updates for 30s before dispatching them as a
single system turn. This prevents N children producing N parent turns.

If the parent is in `wait_for_agents`, `maybeResolveAgentWaitCompletion`
checks whether all `waitingForAgentIds` are terminal and, if so, queues the
agents-done summary and clears the wait.

---

## 8. Graceful Shutdown Cascade

Three commands trigger graceful shutdown: `done`, `cancel`, `delete`. All
three flow through `beginGracefulShutdown(runtime, mode, cmdMsg)`.

```mermaid
flowchart TD
    A[handleCommand done/cancel/delete] --> B[beginGracefulShutdown]
    B --> C{pendingShutdown already?}
    C -- yes --> D[writeCommandResponse already-in-progress]
    C -- no --> E[refreshTrackedSubAgents]
    E --> F{any non-terminal children?}
    F -- no --> G[completeSession or cancelSession immediately]
    F -- yes --> H[send childCmd to each child]
    H --> I[set pendingShutdown, waitingForAgentIds, agent-poll timer]
    I --> J[publishStatus waiting]

    K[agent-poll timer fires] --> L[poll each child]
    L --> M{all terminal?}
    M -- yes --> N[finalizePendingShutdown]
    S[last child update arrives] --> N
    N --> O[completeSession or cancelSession]
    M -- no --> P{deadline reached?}
    P -- yes --> N
    P -- no --> R[re-arm agent-poll]

    T[prompt or answer arrives] --> U[drop it, record session.fifo_overflow]
```

`SHUTDOWN_TIMEOUT_MS = 60s`, `SHUTDOWN_POLL_INTERVAL_MS = 5s`.

A session that has read the command ends; nothing takes it back (1.0.89, issue \#594):

| While the shutdown is pending | What happens |
|---|---|
| A prompt or an answer arrives, in `drain` or in the pre-dispatch sweep | It is dropped and reported in `session.fifo_overflow` with the reason `session-ending`. The portal shows it as not delivered. |
| `decide` | It starts no turn: no queued prompt, timer, tool action, follow-up or owed retry. Only the poll runs. A message that was queued before the command stays in the FIFO and ends with the session. Nothing reports it. |
| The last child update ends the session | The pass returns at once, so no later command of the pass runs. |
| An execution starts with a live shutdown | Its poll is restored no later than the shutdown's deadline, so a slow continue-as-new does not move the deadline. |
| The deadline passes with a child still running | The session ends as asked: completed, cancelled, or deleted with its descendants. After `done` or `cancel`, the child has the command in its queue and ends after its turn. `delete` cancels the child's orchestration, and so its turn, and deletes it. |
| An execution starts with `pendingShutdown` and no agent wait | 1.0.88 left this state when a message interrupted the wait. `runLoop` clears the flag, and an owed retry goes first. |

`completeSession` / `cancelSession` set `state.orchestrationResult` to the
termination string (`"done"` / `"cancelled"` / `"deleted"` / `"failed"`).
`runLoop` returns it on the next check.

For `delete`, `cancelSession` additionally enumerates descendants via
`getDescendantSessionIds` and calls `deleteSession` on each (non-fatal) before
deleting self with `{ skipOrchestrationCancel: true }` (v1.0.88). The shared
`deleteSession` activity retries transient PostgreSQL faults under
`cmsRetryCritical`. On self-delete success, `cancelSession` writes the
`"Session deleted"` command response and sets `orchestrationResult = "deleted"`.
If self-delete still fails after retries, `cancelSession` writes an error
command response, publishes `customStatus.status = "failed"`, attempts
`updateCmsState(..., "failed", ...)`, and sets `orchestrationResult = "failed"`.

---

## 9. Continue-As-New

`versionedContinueAsNew(runtime, canInput)`:

1. Capture the active timer's remaining time into `canInput.activeTimerState`.
2. Stamp `canInput.sourceOrchestrationVersion = runtime.versions.currentVersion`.
3. Yield `ctx.continueAsNewVersioned(canInput, latestVersion)`.

No warm checkpoint is required: each turn commits its snapshot inside the turn
activity. The carry array is included when non-empty; old inputs default it to
an empty array.

`continueInput(runtime, overrides?)` builds the wire `OrchestrationInput`. It
includes every field in [§2](#2-runtime-and-state) marked "carried across
CAN". `pendingPrompt` and friends merge with overrides;
`continueInputWithPrompt` extracts any system context from the override prompt
before merging.

CAN happens in several places, principally:
- `runLoop` idle (no work, no timer, no pending input)
- `runLoop` iteration cap (>10 per execution)
- `runLoop` history-size cap (≥800 KB, checked every 3 iterations)
- `handleCommand("set_model")` after writing the response, so the new model
  takes effect on the next execution (plus the terminal model-switch
  `forceContinuePrompt` continuation paths in `turn.ts`)
- `processPrompt` retry / lossy-handoff paths after `scheduleTimer`

The latest handler must accept `OrchestrationInput` produced by every
registered prior version (down to
`DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION`). Wire-shape additions are
backward-compatible by default (older inputs simply lack the new fields).

---

## 10. Snapshot Recovery and Affinity

A warm session has an in-memory `CopilotSession` on a worker. The turn activity
commits its snapshot through the configured session store. The in-memory copy is
a cache, not the durable truth. Normal turns restore from the store in the
worker's preamble; they do not ask the orchestration for a hydration probe.
A warm session whose Copilot runtime has exited is never reused: the next turn
drops it and resumes on a fresh client (see Copilot runtime loss in section 6).

### When to release affinity

`releaseAffinity(runtime, reason, eventData?)`:

| Trigger | Reason tag |
|---|---|
| `wait`/`cron`/`cron_at` timer arming beyond the hold window | `"timer"` / `"cron"` / `"cron_at"` |
| `idle` timer fires | `"idle"` |
| Connection-closed error during retry | `"error"` |
| Connection-closed retries exhausted | `"lossy_handoff"` |
| Two or more consecutive workspace failures on one worker | `"workspace_unavailable"` |

Before rotating the recorded affinity GUID, workspace sessions release their
workspace through the worker activity, bounded by a durable cap. A cleared
workspace can also owe one release. The next turn can restore on another worker.
This protocol does not add a turn-control-specific workspace attach or release.

### Hold window

`packages/sdk/src/wait-affinity.ts` computes the hold/release decision from
persistence availability, wait duration, and `idleTimeout`. Short waits keep the
worker warm; longer waits release it. An input question enters the same hold
window after any configured grace period.

### Idle Copilot runtimes and tool shells

A worker keeps one Copilot client, and so one `copilot` runtime process, per
credential, transport and workspace root. A runtime is in use while a warm
session runs on it or a short-lived caller holds a lease on it: a model list,
a session delete, a session's open (its create or resume, with any hydration
or state reset), or the dehydrate retry. Leases are counted; the runtime stays
until the last one is released.

**Idle stop.** When a runtime has had no sessions and no leases for
`copilotClientIdleStopMs` (default 30 s; see
[configuration](../../developer/reference/configuration.md)), the worker
removes it from the pool, then calls `stop()`. If `stop()` fails or outlasts
the shutdown deadline, it calls `forceStop()`. The next session for that key
starts a fresh runtime and resumes from its committed snapshot.

- A session that moves to another key releases the old one.
- A client the caller supplied is never stopped for being idle.
- A model's vision lookup uses the session's runtime, or the key it last ran
  on, and skips a runtime that is stopping or has exited.
- The orchestration does not change. A runtime goes idle only after a
  teardown has dropped its last warm session, usually in the eviction sweep.

**Teardown.** Every teardown of a warm session cancels its background tasks
(`rpc.tasks.cancel`) before it destroys the session: a dehydrate, an idle
eviction, a destroy (complete, cancel or delete), the invalidation of a dead
or replaced session, a state reset, an epoch start and a model rebind.
Stopping a runtime does not end them, because a tool shell runs in its own
process session (`setsid`). So a detached shell no longer survives an
eviction, a dehydrate or a shutdown.

Except on Windows, the worker also kills what each shell left behind:

- Before the cancel, it records the shell's pid, the start time the kernel
  reports for it, and its process session (Linux) or process group.
- After the cancel, it sends `SIGKILL` to that session or group. If the
  runtime does not confirm the cancel (CLI 1.0.83 answers `cancelled: false`
  after an abort), it also kills the shell and its descendants.
- It signals a pid only while that pid has the recorded start time, and
  nothing when the start time cannot be read.
- A session's cancels are sent together, so one that never answers holds
  back neither the others nor the kills.
- One deadline covers a teardown's cancels and disconnect: 20 s, or 5 s when
  the runtime may be gone (after a lost connection) or a turn was dropped or
  stopped by force. A Stop's cancel has 1.5 s. Every cancel gets its caller's
  deadline, so nothing is signalled after the caller gives up.
- An eviction sweep tears down up to eight sessions at a time.

This also works when the worker runs as PID 1 of a custom container. The
deploy images (`deploy/Dockerfile.worker` and `deploy/Dockerfile.portal`)
install `tini` and run it as PID 1 (`ENTRYPOINT ["tini", "--", "node", ...]`),
so orphaned processes killed during teardown are reaped instead of staying as
zombies. In a custom container whose PID 1 does not reap, run it with
`docker run --init`, use a reaping init, or enable
`shareProcessNamespace: true`; otherwise a killed orphan stays a zombie and
holds only its PID slot.

**Shutdown.** A running turn must still be ended by `CopilotClient.stop()`,
which aborts it so the attempt saves nothing. Cancelling its shells first
would end the turn's tool call before that. So a shutdown lists and records
each warm session's shells (bounded at 5 s, its process reads included),
stops the runtimes, and kills each runtime's listed shells as soon as that
runtime has stopped. These kills have no deadline.

**Not covered.** These need support in the Copilot runtime:

- a shell started between the shutdown's list and the stop;
- a process that starts its own session;
- a daemon left by a shell that had ended before the teardown (the runtime
  reports the shell completed, so the worker never saw it run);
- a daemon in a listed shell's session or group whose leader had ended
  before the kill began, since that id may lead another session or group by
  then (#453);
- a session or group id that passes to a new leader between a teardown's
  record and its sweep, when that leader exits before the sweep.

### Lossy handoff

After connection-loss retry exhaustion, a persisted session records a lossy
handoff, releases affinity, and retries the prompt with a recovery note. A
storeless session cannot hand off: it writes the give-up error with
`closeControls: true`, clears carried guidance, and waits for new input.

### Affinity rotation

The rotation uses `yield ctx.newGuid()` and rebuilds `runtime.session` with the
turn-control routing contract. Workspace releases retain their capability tag.

### Hydrate retry

Legacy continue-as-new inputs can still request explicit hydration.
`processPrompt` retries it up to three attempts, with 10 s and 20 s backoffs
before the final attempt. If the snapshot is missing entirely (404 /
`BlobNotFound` / `Session archive not found`), hydrate is skipped and the
session starts fresh. On exhaustion, 1.0.81 writes the existing error message
with `closeControls: true`, clears carried guidance, and returns without a turn.

---

## 11. Cancellation Tombstones

The client can cancel pending messages by id. The cancel envelope is itself a
durable message: `{cancelPending: ["id1", "id2", …]}`.

```mermaid
flowchart LR
    Q[durable queue] --> drain
    drain -->|tombstone msg| Add[add ids to state.cancelledMessageIds]
    drain -->|drop matching prompts in stash| recordCancelledMessageIds
    drain -->|stash other prompts| FIFO[FIFO]
    decide -->|popped prompt with ids| Sweep[sweepMessagesBeforePromptDispatch<br/>100ms tombstone window]
    Sweep --> Check{any id tombstoned?}
    Check -- yes --> Drop[recordCancelledMessageIds; skip turn]
    Check -- no --> ProcessPrompt
    ProcessPrompt -->|merge peek| Merge{peek has tombstoned id?}
    Merge -- yes --> Drop2[recordCancelledMessageIds]
    Merge -- no --> Combine[append to merged prompt]
```

`state.cancelledMessageIds` is replay-deterministic: the cancel envelope is a
durable message processed in queue order. `state.emittedCancelledMessageIds`
suppresses duplicate `pending_messages.cancelled` events.

Both sets are not carried across CAN — they're rebuilt during replay.

---

## 12. Replay Invariants

The orchestration runs inside duroxide's deterministic replay engine. Every
running execution replays its history when a worker picks it up, and the new
worker's code must produce the same sequence of yields.

### A change requires a new orchestration version when

- adding, removing, or reordering `yield` statements
- changing the value yielded (different activity name or different args)
- adding or removing `setCustomStatus` calls (they're recorded in history)
- changing `ctx.setValue` / `ctx.clearValue` order or keys
- changing the `OrchestrationInput` shape in a way that breaks deserialization
  for in-flight handoffs
- changing CAN semantics so older carried state would resume incorrectly

### Safe changes — no version bump needed

- non-yielding logic (string formatting, classification helpers)
- changing activity bodies — they run as normal async code, not replayed
- changing `ManagedSession` / tool implementations
- changing CMS queries
- adding new helper functions, splitting/merging modules (this refactor)

### Versioning model

```
src/orchestration_1_0_47.ts   ┐
src/orchestration_1_0_48.ts   │
src/orchestration_1_0_49.ts   │ frozen — replay only
src/orchestration_1_0_50.ts   │
src/orchestration_1_0_51.ts   ┘
src/orchestration_1_0_52/     ┐
src/orchestration_1_0_53/     │ frozen — replay only (directory form)
src/orchestration_1_0_54/     │
src/orchestration_1_0_55/     │
...                          │
src/orchestration_1_0_82/     ┘
src/orchestration/            ← current latest (1.0.83: 1.0.82 plus the durable workflow intake)
```

All registered versions are listed in
[`orchestration-registry.ts`](../../../packages/sdk/src/orchestration-registry.ts).
The registry retains versions down to the compatibility floor (`1.0.82`).
Versions `1.0.26`..`1.0.81` are retired and registered only as fast-fail
sentinels; see `docs/developer/legacy-orchestration-build.md` for one-off drain builds.

A frozen version is replay-only. New starts and every CAN target the current
latest. The latest must accept `OrchestrationInput` produced by the oldest
retained version (the `DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION`).

---

## 13. Determinism Rules

Inside the orchestration generator (and any helper called from it) you MUST
NOT use:

- `Date.now()` — use `yield ctx.utcNow()`
- `Math.random()` / `crypto.randomUUID()` — use `yield ctx.newGuid()`
- direct I/O — fetch, fs, network — must go through activities
- non-deterministic branching before yields (`Map` iteration order over
  externally-derived keys, `Set` order, etc.)
- top-level async work — generators are sync between yields

Activities (`session.runTurn`, `manager.recordSessionEvent`, etc.) run as
normal async code on the worker. Their **inputs** are recorded in history so
replay can short-circuit them; their outputs are recorded the first time and
replayed verbatim afterwards.

---

## 14. Glossary

- **CAN** — `continueAsNew`. Re-enter the orchestration as a fresh execution
  with a snapshot of state, bounding history size.
- **FIFO** — the KV-backed work buffer in the current orchestration. Owned by
  `queue.ts`.
- **drain** — the phase that moves durable queue events and fired timers into
  the FIFO.
- **decide** — the phase that pops one item from the FIFO (or pendingPrompt /
  pendingToolActions / pendingChildDigest) and dispatches it.
- **affinity key** — a per-session GUID that pins the active session to a
  specific worker via duroxide affinity. Rotated on affinity release.
- **tombstone** — a recorded cancellation for a client message id that
  suppresses any prompt that arrives with that id.
- **digest** — a 30-second batched summary of child updates dispatched as a
  single parent turn.

---

## See Also

- [Architecture](../system.md) — system-wide layering
- [Component Interactions](../component-interactions.md) — runtime contracts
- [System Reference](../system-reference.md) — primitives reference
- [Implemented proposal: flat event loop](../../proposals-impl/orchestration-flat-event-loop.md)
- [Implemented proposal: directory refactor](../../proposals-impl/orchestration-directory-refactor.md)
