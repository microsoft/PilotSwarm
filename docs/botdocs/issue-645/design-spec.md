# Issue 645: Wait Between Tries of a Prompt That Could Not Be Sent

- **Status:** Implemented, reviewed in three rounds
- **Base commit:** `b3f31aa7f` (`origin/main`)
- **Owner:** `@affandar`

## (a) Summary

While the network is down, the portal sends a waiting prompt again about 100 times a second.
With this fix it waits 1 second after the first failure, then twice as long each time, up to 30 seconds.
The prompt goes out at once when the network is back, and a prompt that the server refuses for good is tried once.

## (b) Background

The portal puts each prompt in a list for its session and removes it when the chat shows it.

| Term | Meaning |
|---|---|
| Waiting prompt | A prompt that the portal holds because the server has not accepted it. |
| Try | One request that sends a waiting prompt. |
| Message id | An id that stays the same in each try. The server uses it to drop a second copy. |
| Receipt | The event in the chat that proves that the server took the prompt. |
| Pane | One chat in Master of Agents, the portal view that shows several chats. |

## (c) Repro

Ana is in a train, and her phone has no network for one minute.

| Step | Time | What happens today | Observed state |
|---|---|---|---|
| 1 | 0 s | The train enters a tunnel. Ana sends "Check the build". | The first try fails with `Failed to fetch`. The prompt waits. |
| 2 | 0.01 s | The portal tries again, 10 ms after the failure. | The prompt still waits. |
| 3 | 0.01 to 60 s | The portal repeats step 2 after each failure. | About 6,000 tries. Each try writes the list of waiting prompts twice. |
| 4 | 60 s | The train leaves the tunnel. | The next try succeeds. The prompt arrives once. |

A unit test with a controlled clock counts 6,001 tries on `main` when each send fails at once.
A failure that takes longer gives fewer tries.

## (d) Why it happens

First, `dispatchPendingOutbox` plans the next send when one ends and a prompt still waits.
This is meant for a new prompt that arrived during the send.
After a failure the same prompt still waits, so the portal sends it again.

Second, `scheduleOutboxDispatch` has one fixed delay of 10 ms, which joins prompts that are sent in quick succession.
It does not know that the last try failed.

Third, the portal treats each failure except 401 and 403 as temporary.
A session that is over answers 409 each time, so the tries have no end.
A prompt that was tried goes before all newer ones, so it also blocks each new prompt of that chat.

## (e) The fix

### Core rule

After a failed try, the session gets one waiting time and one timer.
Background reads of the list or the chat keep the planned time.
Only the network, the user or a settled prompt can bring the next try forward.

### Same repro with the fix

| Step | Time | What happens | Observed state |
|---|---|---|---|
| 1 | 0 s | The train enters a tunnel. Ana sends "Check the build". | The first try fails with `Failed to fetch`. The prompt waits. |
| 2 | 0 s | **Changed: the portal plans the next try for 1 second after the failure.** | **One timer runs for this chat.** |
| 3 | 1 to 60 s | **Changed: the portal tries again at 1, 3, 7, 15 and 31 seconds.** | **6 tries in 60 seconds. The next one is due at 61 seconds.** |
| 4 | 60 s | **Changed: the browser reports that it is online, and the portal sends the prompt within 10 ms.** | The prompt arrives once. |

### Which answer leads to which behaviour

The first row that fits applies.

| Answer to a try | Behaviour |
|---|---|
| Accepted | The prompt is queued on the server. The next waiting prompt goes out. |
| 401 or 403 | As before: a red mark, and the prompt is removed after 6 seconds. |
| `retryable: true`, 408, 429 or any 5xx | The portal waits and tries again. |
| `retryable: false`, 400 or 413 | One try. The prompt stays as "Not delivered" with the reason from the server and a Dismiss button. |
| The session is over, its version is retired, it is a Workflow session, or an attachment is not valid | The same as the row above. |
| No answer, or any other answer such as 404 | The portal waits and tries again. |

A prompt that is "Not delivered" blocks no other prompt.

### Rules for the waits

| Rule | Example |
|---|---|
| The waits are 1, 2, 4, 8 and 16 seconds, then 30 seconds each time. | Tries at 0, 1, 3, 7, 15, 31, 61 and 91 seconds. |
| A wait starts when the try fails, not when it starts. | A try that fails after 0.5 seconds is repeated 1 second after that. |
| Each session has its own waiting time. | A failure in chat A does not delay chat B. |
| A prompt that was never tried starts with 1 second. | The first prompt reached 16 seconds. The next prompt still starts with 1 second. |
| The list poll and the session sync keep the planned time. | A poll between two tries starts nothing. |
| The timer ends when the session is deleted or the portal stops. | No try follows. |

### Rules for the immediate tries

| Event | What goes out | Wait if it fails again |
|---|---|---|
| The browser is online again | Each waiting prompt, within 10 ms | Starts at 1 second again |
| The tab is visible again | Each waiting prompt, within 10 ms | Starts at 1 second again |
| The user sends another prompt in that session, or presses Enter in an empty composer | The prompt that was tried before, then the new one | Goes on from the last wait |
| The waiting prompt is confirmed, cancelled or refused | The prompt behind it, within 10 ms | Starts at 1 second |

### One timer for all panes

Each pane of Master of Agents has its own controller and its own copy of the list.
A timer in each pane would try one prompt several times, and a pane that closes would lose its try.
So the main chat holds the timer and the waiting time of each session.
A pane asks the main chat to plan a try, also after the pane is hidden.

A pane now shares the list of the main chat from the start, not only after its chat has loaded.
Until that load ends, the pane settles a prompt only by its message id, never by the same text.

The old code also handed prompts from one pane to another through a separate store.
A copy in that store could be old: a late load brought back a settled prompt, and the portal sent it again.
The main chat now always has the prompts, so that store is removed.

## (f) What the fix does not cover

| Case | Behaviour |
|---|---|
| Terminal | It has no online event and no browser tab. Only the waits and a new prompt start a try there. |
| The browser comes online during a try that then fails | The next try waits 1 second. |
| The user sends a prompt during a try that then fails | The next try comes after the normal next wait. |
| An image still uploads when the portal stops | The prompt is sent after the upload, as on `main`. |
| The first send of a pane is slow | With this change alone, the main chat can send the same prompt too, with the same message ids. Together with #634 it goes out once. See below. |
| The tab is reloaded while a prompt is "Not delivered" | The prompt is gone, as for a full queue. It is not sent again. |
| Formal models | The models in `docs/formal` do not cover the waiting prompts of the portal. |

The second send of a slow pane prompt also exists on `main`, when the main chat reads that session itself.
With the shared timer, a new event that the pane reads can start it too.
Pull request 634 shares the sends under way between the panes and the main chat, so the joined version has no second send.
The tests "while the slow first send of a pane is under way" in `outbox-retry-wait.test.mjs` prove it.

## (g) Alternatives that were not taken

| Alternative | Reason |
|---|---|
| Port a part of pull request 634 | Pull request 634 holds prompts for a new sign-in and is a separate change. This fix works without it. |
| One timer in each pane | Two panes would double the tries. A pane that closes would lose the waiting try. |
| Keep the handover between panes and repair it | The review found the same fault on a second path. Sharing the list from the start removes both. |
| Remove a refused prompt after 6 seconds, as for 401 | The user would lose the text and the reason. |

## (h) Compatibility and risks

| Area | Effect |
|---|---|
| Normal send | Unchanged. It still starts within 10 ms. |
| Order and message ids | Unchanged. A prompt that was tried goes first, alone, with the same ids. |
| Prompts kept for a reload | The stored form is unchanged. A refused prompt is not stored. |
| 404 | The prompt waits like after other failures. The timer ends when the portal learns that the session is gone. |
| Start files of the portal | 1,828,288 bytes before and 1,829,564 bytes after. The limit of 1,850,000 bytes is unchanged. |

## (i) Rules relaxed for this change

None.

## What this adds

| Surface | Addition |
|---|---|
| `PilotSwarmUiController` | `retryOutbox`, the map `_outboxWaits`, and an optional `wait` on `scheduleOutboxDispatch`. |
| Waiting prompt | `refusedReason` on a prompt in the phase `undelivered`. |
| Portal text | "Not delivered" with the reason from the server, for a prompt that is refused for good. |
| Browser events | One listener for `online`, added at the start and removed at the stop. |

## Source References

| Claim | Location | Commit |
|---|---|---|
| Next send after each failure | `packages/app/ui/core/src/controller.js:2831-2958` | `b3f31aa7f` |
| Fixed delay of 10 ms | `packages/app/ui/core/src/controller.js:2817-2829` | `b3f31aa7f` |
| Handover of prompts between panes | `packages/app/web/src/moa/MoaWorkspace.jsx:18-35`, `277-306` | `b3f31aa7f` |
| Refusal for good | `packages/app/ui/core/src/controller.js:799-807` | `00587bf46` |
| Immediate tries after online and visible | `packages/app/ui/core/src/controller.js:2023-2026`, `3295-3308` | `00587bf46` |
| Prompt behind a settled one | `packages/app/ui/core/src/controller.js:2196-2209` | `00587bf46` |
| Timer and waits | `packages/app/ui/core/src/controller.js:2839-2856`, `2938-2989` | `00587bf46` |
| Enter in an empty composer, new prompt | `packages/app/ui/core/src/controller.js:13178-13183`, `13299-13305` | `00587bf46` |
| Shared timer of the panes | `packages/app/web/src/moa/session-outbox-link.js:22-29` | `00587bf46` |
| Shared list from the start | `packages/app/web/src/moa/MoaWorkspace.jsx:264-313` | `00587bf46` |
| Reason and Dismiss button | `packages/app/ui/core/src/selectors.js:4375`, `packages/app/ui/react/src/web-app.js:8422-8430` | `00587bf46` |
| Second copy dropped by message id | `packages/sdk/src/orchestration/queue.ts:539-566` | `00587bf46` |
