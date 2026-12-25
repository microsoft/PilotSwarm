# Design spec: a session that was told to end, ends (issue \#594)

Status: implemented.
Base: `origin/main` at `30def7c3e`.

## (a) Summary

A person ends a session with done, cancel or delete, and the session first waits for its sub-agents.
A message during that wait makes the session go on. The command never gets an answer, and two later errors can break the session for good.
With the fix the session always ends as asked, within about 60 seconds, and the sender sees that the message was not delivered.

## (b) Background

A PilotSwarm session is a durable program that runs one agent turn at a time. Before it ends, it passes the command on to its sub-agents and waits for them.

| Name | Meaning |
|---|---|
| `pendingShutdown` | The flag that the session was told to end. It holds the command and a deadline 60 seconds later. |
| Agent wait | The wait for the sub-agents. A poll looks at them every 5 seconds, and it also checks the deadline. |
| `ownedRetry` | A failed turn that the session must run again. There is room for one. |
| `session.fifo_overflow` | The existing event for a message that was not stored. The portal shows that message as "Not delivered". |

## (c) Repro

A session has a schedule that runs every 10 minutes and one sub-agent that never ends. Times are seconds after the start.

| Step | Time | What happens | `pendingShutdown` | `ownedRetry` |
|---|---|---|---|---|
| 1 | 10 | The person sends `done`. The session waits for the sub-agent. | set | none |
| 2 | 15 | The person sends "one more thing". The agent wait ends and a turn runs. The flag stays. | set | none |
| 3 | 615 | The scheduled turn returns an error. It must run again. | set | scheduled turn |
| 4 | 630 | The person sends "report". Its turn runs before the owed retry, and returns an error too. | set | scheduled turn |
| 5 | 645 | The second retry has no room. The session fails for good. | failed | failed |

The person never gets an answer to `done`. Later the session is dead, with an internal error text.

## (d) Why it happens

A message ends the wait, but not the shutdown. After that, nothing looks at the deadline, and the flag stays set.
While the flag is set, the session does not run its owed retry. But it does run other turns, and one of them can fail.

Three more defects are in the same code:

- At 60 seconds the session is marked failed. A `delete` deletes nothing.
- A model switch during the wait clears the poll's timer, and the session restarts again and again without a pause.
- When the last sub-agent's report ends the session, the same pass still reads later commands. A model switch then makes a session go on that already answered "completed".

The Source References table at the end gives the code lines.

## (e) The fix

A session that has read done, cancel or delete ends. No turn starts. A new prompt or answer is dropped and reported, and so is one that still waited in the queue. It ends when its sub-agents have ended, or at 60 seconds.

The same repro with the fix. Bold marks each step that differs.

| Step | Time | What happens | `pendingShutdown` | `ownedRetry` |
|---|---|---|---|---|
| 1 | 10 | The person sends `done`. The session waits for the sub-agent. | set | none |
| 2 | 15 | **"one more thing" is dropped. The portal shows it as "Not delivered". No turn runs.** | set | none |
| 3 | 70 | **The deadline passes. The session ends completed, and `done` gets the answer "Session completed".** | ended | none |

The other parts of the rule:

| Case | What happens now |
|---|---|
| All sub-agents ended before the deadline | The session ends as asked, as before. |
| `cancel` or `delete` at the deadline | The session ends cancelled, or it is deleted with its descendants. |
| A sub-agent is busy at the deadline of `done` or `cancel` | It keeps the command in its queue and ends after its turn. |
| A sub-agent is busy at the deadline of `delete` | It is stopped in its turn and deleted. This follows from the rule that `delete` deletes the session and its descendants. The delete step is the existing one. |
| Prompts and answers that waited in the queue when the command was read | They leave the queue and are reported as not delivered, once each. Before, the session ran them during the wait. |
| Schedules, follow-ups or an owed retry from before the command | They do not run. They end with the session. |
| The session restarts its program during the wait, and that takes long | The time between counts. The next poll is at the 60-second limit at the latest. |
| Many messages or model switches, or a context regeneration, during the wait | A due poll runs before the next message is read, so no number of messages holds the deadline back. The regeneration stops. |
| A session from release 0.8.27 that a message interrupted | People have used it since. The flag is cleared, the owed retry runs first, and the session goes on. |

## (f) What the fix does not cover

| Case | Example |
|---|---|
| A command that is running at the deadline is finished first | A model switch that takes 20 seconds and starts at second 59 ends the session at second 79. |
| A running turn is not stopped | `done` during a 10-minute turn is read after that turn. Pressing Stop for these commands is a separate change. |
| A second command does not replace the first | `delete` during a pending `done` is answered "already in progress", and the session ends completed. This is as before. |
| Queued messages of a session with no live sub-agent are not reported | A prompt waits in the queue when `done` is read, and the session ends at once. The prompt never runs, and the portal does not show "Not delivered". This is as before. |
| An owed retry is not reported | A turn failed and waits for its next try when `done` is read. Its message was shown to the agent once, and it is in the transcript. |
| A message that a budget or folder limit holds is not reported | The limit refused its turn before `done` was read. It is in the transcript, but no agent answered it. |
| A message right behind the last report | The session has ended when it would be read. Nothing reports it. This is as before. |
| An interrupted session of 0.8.27 that waits for sub-agents again at the upgrade | It looks like a live shutdown, so it ends. 0.8.27 failed it at that wait's next poll. |
| The advice in the portal's notice | It says "Send the message again when ready", also for a session that ends. |

## (g) Rejected alternatives

| Alternative | Why not |
|---|---|
| A message cancels the shutdown | The owner decided that nothing takes the command back. It also needs code that gives back timers, waits and reports. |
| Room for two owed retries | It hides the cause. The command still gets no answer. |
| A new event for the dropped message | The existing event has a list of reasons, and the portal already shows it. |

## (h) Compatibility and risks

The orchestration version 1.0.89 is changed in place, because no release holds it:

```text
$ git tag --contains 30def7c3e                                              (no output)
$ git show v0.8.27:packages/sdk/src/orchestration-version.ts | grep LATEST   "1.0.88"
$ git show origin/main:packages/sdk/src/orchestration-version.ts | grep LATEST   "1.0.89"
```

A development server that already runs sessions on an earlier 1.0.89 must restart them. No frozen version changed.

Callers see one changed result: at 60 seconds the command succeeds, where it returned an error before. For `delete` this also means that busy sub-agents are stopped at 60 seconds. Before, it failed then and deleted nothing. The check for two owed retries in `versionedContinueAsNew` is as before.

### What this adds

| Kind | Addition |
|---|---|
| Event value | The reason `session-ending` in `reasons` of the existing event `session.fifo_overflow`. It is there for each message that a session drops because it was told to end. |
| Event value | The reason `shutdown-queue` in `reason` of the existing event `pending_messages.cancelled`. It is there when the sender withdrew a message and the command found that message still in the queue. |
| Status reads: the poll | It reads the status of each sub-agent that has not ended. Before, only its 5-second timer started it. Now it also runs right after a model switch, or at the start of an execution without that timer. So there is at most one extra poll for each of these. |
| Status reads: put-off lookups | A sub-agent's report that came behind queued prompts has its status read after their turn. During a shutdown those prompts leave the queue, so it is read at once. One read for each such sub-agent, and only once. |
| Event writes | For the messages that were queued when the command was read: one report, and one record that names all withdrawn ones. For each message that comes later: one report. |
| Clock reads | One before each message that the session takes during a shutdown, to see whether the poll is due. |
| Reads of the incoming message queue | None. In a shutdown, a due poll now ends the pass, where the session looked at that queue again before. |
| Reads and writes of the session's own stored queue | During a shutdown, one scan of its 20 buckets at the start of each pass and one after each command. These are local reads, not calls to a store. A bucket is written only when it holds a dropped message, so once. |
| Fields, flags, settings, exports, events, stored columns | None |

`failPendingShutdown` has no caller in the product now. The existing test `turn-control-orchestration.test.js` calls it, so it stays.

## (i) Rules relaxed for this change

| Rule | Why the fix cannot be made without it | What it touched | Approval |
|---|---|---|---|
| `existing-test-edit` | One test pins the failed end at 60 seconds, which the owner's rule replaces | `packages/sdk/test/local/child-update-batching.test.js`, one test, see below | @affandar, 2026-12-24 |

| Line of that test | Before | After |
|---|---|---|
| Name | "fails the parent when graceful completion exceeds the shutdown timeout" | "completes the parent when …" |
| Result | `"failed"` | `"done"` |
| Stored state | `state: "failed"`, `lastError` contains "Graceful done timed out after 60s" | `state: "completed"`, `lastError: null` |
| Answer | `response.error` contains "Graceful done timed out after 60s" | `response.result` is `{ ok: true, message: "Session completed" }` |

## Source References

Lines are at `30def7c3e`, in `packages/sdk/src/orchestration/`.

| Claim | Code |
|---|---|
| A prompt ends the agent wait and leaves the flag | `queue.ts:1310` |
| The owed retry is skipped while the flag is set | `queue.ts:1725` |
| Two owed retries fail the session | `lifecycle.ts:746` |
| At 60 seconds the session fails | `turn.ts:2078` |
| A model switch clears the poll's timer and keeps the wait | `lifecycle.ts:1263` |
| The pass goes on after the last report | `queue.ts:1146`, `queue.ts:1519` |
| A regeneration runs in place of the poll | `runtime.ts:291` |
| The report for a message that was not stored | `queue.ts:338` |
