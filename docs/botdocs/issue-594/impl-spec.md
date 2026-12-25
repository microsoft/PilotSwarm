# Implementation spec: a session that was told to end, ends (issue \#594)

All code is in `packages/sdk/src/orchestration/`. "In a shutdown" means that `pendingShutdown` is set.

| Step | File, function | Change |
|---|---|---|
| 1 | `queue.ts`, `FifoRefusalReason`, `reportUnstoredItems` | Add the reason `session-ending`, and name it in the error trace. |
| 2 | `queue.ts`, `drain` and `sweepMessagesBeforePromptDispatch` | In a shutdown, a prompt or an answer takes the path of a message that is too large: report it, store nothing. The checks for a withdrawn message and for a second copy stay before it. |
| 3 | `queue.ts`, `decide` | In a shutdown, start no turn. Run the poll when no poll timer is armed. Do the same when the pre-dispatch sweep found the command. |
| 4 | `queue.ts`, `shutdownPollGoesFirst` (new), called in `drain` and in the sweep before each message | In a shutdown, end the pass when the poll is due or has no timer, so that `decide` polls first. Do not put a fired poll in the queue: `decide` runs it itself. |
| 5 | `queue.ts`, `dropQueuedMessages` (new), called at the start of `drain`, and in `drain` and the sweep after each command | In a shutdown, take the queued prompts and answers out of the queue in one scan. Write one report for them, and one record for all withdrawn ones. |
| 6 | `queue.ts`, `drain` and the sweep | Return at once when a sub-agent's report ended the session. |
| 7 | `queue.ts`, `drain`, and `runtime.ts`, `runLoop` | In a shutdown, do not advance a context regeneration. |
| 8 | `turn.ts`, `processTimer`, case `agent-poll` | At the deadline call `finalizePendingShutdown`, not `failPendingShutdown`. |
| 9 | `runtime.ts`, `runLoop` | Before the loop, clear a `pendingShutdown` that has no agent wait. |
| 10 | `runtime.ts`, `restoreActiveTimer` | After a continue-as-new, a shutdown's poll is never later than the shutdown's deadline. |
| 11 | `docs/formal/session-orchestration/OwnedRetry.tla`, `TurnLoop.tla` and their case files | `OwnedRetry`: the shutdown, its end and the start states of 1.0.88. `TurnLoop`: what the command does to the queue. Add `TLA+:` comments at steps 2 to 6 and 8 to 10. |
| 12 | `docs/architecture/orchestration/design.md` | Sections 4, 5, 6 and 8. |

Not changed: `versionedContinueAsNew`, the archive code, every frozen version, and `beginGracefulShutdown`.
