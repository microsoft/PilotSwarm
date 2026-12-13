# Turn consistency in plain English

A session keeps its state in five places. A turn changes all five, one after the other, and any step can fail.
This document says, in plain words, what the model `TurnConsistency.tla` checks and what it found.
It follows the model action by action. Section 9 pairs every step here with its action name.

| Item | Value |
|---|---|
| Code | `microsoft/PilotSwarm` at `9c9f6f01`: issue 520's change on main `e5785173` (after PR 505 and PR 455) |
| Model | `docs/formal/session-consistency/TurnConsistency.tla` |
| Checked by | TLC, a tool that tries every order of the steps within small bounds |
| A pass means | No order of steps within the bounds breaks the promise. It is not a proof. |

## 1. Words

| Word | Meaning |
|---|---|
| Turn | One prompt and the work the model does for it |
| Attempt | One run of the activity that executes a turn. A turn can have several attempts. |
| Worker | One worker process. The model has two: worker a and worker b. |
| Activity lock | The right of one attempt to run the turn. The orchestration hears only the attempt that holds it. |
| Stale attempt | An attempt whose lock is gone. It can still be running, and it may not know. |
| Turn index | The number that an attempt's CMS calls carry. It grows after every result that the orchestration hears. Index 0 is a session's first turn. |
| Turn key | The identifier of a turn's save. A retry after a thrown attempt sends the same key again. A retry after a returned error sends a new key. |
| Lossy replay | The last resort when a session cannot be resumed. The attempt opens the session as a first turn, on an empty conversation. |
| Head | What the snapshot store holds for the session |
| Versioned head | A head written by a version-checked commit. It has a version number and a turn key. |
| Old-format head | A head written by the legacy upload. It has no version. |
| Marker | A file in the session folder. It says which version the folder holds. |
| Sentinel | A file in the session folder. It says that a turn is in progress there. |
| Clean folder | A session folder that exists and has no sentinel |
| Junk | Part of a turn that no result accounts for: a cut, stopped, crashed or torn run |

## 2. The five copies of state

| Copy | Where it lives | What it holds | Who writes it |
|---|---|---|---|
| Runtime memory | The Copilot runtime child of one worker | The warm session: the conversation in memory | The model run |
| Worker disk | The session folder on one worker | The conversation files, the marker and the sentinel | The model run, a restore, the commit |
| Snapshot store | Blob storage, or a shared folder | One head per session | The commit, the legacy upload and the first-turn discard, which deletes with conditions. Before issue 520 the first-turn reset and the lossy replay deleted, with no condition. |
| CMS | The `sessions` row and its control rows | The state, the active turn, the turn high mark, the attempt id, one Stop | The activity, the orchestration, a client |
| Orchestration history | The durable orchestration | Which turn is current, its turn index, which attempt holds the lock, how many attempts failed | The orchestration |

The store is the only copy that every worker reads. The model treats it as the truth about the conversation.

## 3. The steps of a turn, in order

| No. | Step | What happens | Copies that change |
|---|---|---|---|
| 1 | Take the turn | The orchestration gives the turn to one worker as an attempt. The attempt holds the activity lock. | Orchestration |
| 2 | Probe | The attempt asks the store what it holds. One request. | None |
| 2a | Decide: already saved | If the head bears this turn's key, the attempt goes to step 4. | None |
| 2b | Decide: nothing stored | If the folder is clean, the turn runs on it. If not, the attempt deletes the folder. A first turn then starts fresh. A later turn goes to step 2e. | Disk, memory |
| 2c | Decide: warm | If the folder is clean and its marker equals the head, the turn runs on it. An old-format head needs only a clean folder. | None |
| 2d | Decide: restore | In every other case the attempt goes to step 3. | None |
| 2e | Proof that nothing was saved | A later turn that found nothing stored looks for proof that the session never saved a turn. The proof is the deleted folder's sentinel, if another turn wrote it on a fresh conversation. Or it is the record of the turn just before, read from the CMS. With proof the attempt goes to step 5c. Without proof, and when the read fails, it goes to step 5d. A marker with a saved version is never proof. | None |
| 3 | Restore | The attempt drops the warm session, downloads the head and replaces the folder. It writes the marker and removes the sentinel. | Memory, disk |
| 4 | Recover a saved turn | The attempt restores the head. If it is this turn's commit, the attempt takes the saved result and goes to step 13. If the head moved on, the turn runs on what was restored. | Memory, disk |
| 5 | Open the session | The attempt reuses the warm session or resumes from the folder. It drops a warm session whose runtime died. It writes the sentinel, with the turn's key and a mark for a conversation that was created fresh. | Memory, disk |
| 5a | First-turn discard and reset | On a session's first turn (turn index 0), a snapshot that the preamble found is not this session's conversation: an earlier use of the session id left it. The attempt deletes it in the store if three conditions hold. It is not a save of this turn's key. The row shows no later turn and no delete. The store still holds exactly that snapshot. The attempt removes the folder before it reads the row. A failed read of the row or a failed delete fails the attempt. Then the open discards what exists on the worker: the warm session and the folder. The open deletes nothing in the store. Before issue 520 the open deleted the stored snapshot, with no condition. | Memory, disk, store |
| 5b | Open with no folder | With no folder and a stored snapshot, the attempt first restores the snapshot. That restore extracts in place and writes no marker. | Memory, disk |
| 5c | Fresh by design | A later turn with proof that the session never saved a turn creates a fresh session. It leaves the store alone. | Memory, disk |
| 5d | Refused resume | The Copilot SDK refuses to resume the folder. Or there is no folder and nothing stored. The attempt goes to step 5e. | Memory |
| 5e | Store recovery | The attempt probes the store, restores the snapshot with its marker and opens the session again. If nothing is stored, the attempt goes to step 5f. If the recovery fails, or if that second open fails, the attempt fails with the snapshot kept, and the orchestration retries the prompt. Before issue 520 both failures went to step 5f. | Memory, disk |
| 5f | Lossy replay | The attempt opens the session as a first turn. The turn runs on an empty conversation. That reset deletes nothing in the store: another attempt can have saved a snapshot since the recovery's probe. The replay is no first turn, so it never runs the first-turn discard. Before issue 520 the reset deleted the stored snapshot. | Memory, disk |
| 5g | Lossy replay: no session | The replay cannot create the session, after its reset. The failure comes before the SDK made the folder, or after. | Disk |
| 5h | Record the lost session | The attempt writes state `failed` to the row, best effort, and returns a fatal error. That write has no fence. If the folder exists, step 11 still commits the fatal error as a snapshot. No turn started, so steps 10 and 13 do not run. | CMS, store |
| 6 | Pre-turn update | The attempt writes state `running` to the row. A failure does not stop the turn. | CMS |
| 7 | Turn start | The row names this turn index as active and names this attempt. A failure fails the attempt. The row refuses the start of an older turn index. | CMS |
| 7b | Turn start of a cancelled attempt | A stale attempt that knows it is stale sends nothing and returns `cancelled`. | None |
| 7a | Stop before the run | The turn ends as stopped if a Stop of its turn index is open, or was recorded as stopped. It has no model run and no writeback. It goes to step 12a. | None |
| 8 | Model run | The runtime runs the model. A completed run adds the turn to memory and to the folder. | Memory, disk |
| 8a | Model run: the runtime died | The attempt drops the warm session. It returns a lost runtime and goes to step 10. Or it throws: then nothing is written back or recorded. | Memory |
| 9 | Last cancellation check | A stale attempt that knows it is stale returns `cancelled` here and saves nothing. | None |
| 10 | Writeback | The row gets its end state and loses its active turn. A failure does not stop the turn. | CMS |
| 10a | Writeback: refused | The row refuses the write when a newer turn index started, or when another attempt of this turn index named itself. | None |
| 11 | Commit | A conditional write puts the folder into the store as the next version, under the turn key. A turn that returned an error is committed too. | Store |
| 11a | Commit: already there | If this key already holds that version, the attempt restores it and takes its saved result. If the head moved to another key before the download, the attempt keeps its own result. | Memory, disk |
| 11b | Commit: conflict | If the head moved to something else, the turn stays unpublished. | None |
| 12 | Marker and sentinel | After a commit the attempt writes the marker and removes the sentinel. | Disk |
| 12a | Record an unpublished turn | A stopped turn, a turn whose runtime died and a conflicted turn are not committed. The attempt records that. The record also says whether the turn's conversation was created fresh with nothing saved: step 2e of the next turn reads it. | CMS |
| 13 | Turn end | Each open Stop of the turn gets its outcome. The row loses its active turn. A stale attempt that knows it is stale throws here. | CMS |
| 14 | Return | The orchestration hears the attempt that holds the lock. It ends the turn or retries. | Orchestration |
| 15 | Orchestration's own write | After a stopped turn the orchestration writes `idle`. After a give-up it writes `error` and closes the controls. After a fatal error it writes `failed` and ends on purpose. If this write fails after its retries, the orchestration fails. | CMS, orchestration |

Step 13 is skipped when the writeback answered that no control is open.
Step 13 always runs after a saved result was taken at step 4 or at step 11a.

At step 14 the orchestration acts on the result of the attempt that holds the lock.

| Result of the attempt | What the orchestration does |
|---|---|
| Completed | It ends the turn. The next turn is current. |
| Stopped | It ends the turn and writes `idle` (step 15). |
| A returned error | It retries the turn with a new turn key and a higher turn index. At the limit it gives up (step 15). |
| A lost runtime | It retries the turn with a new turn key and a higher turn index. Past the limit the count starts again: it does not give up. |
| The attempt threw | It retries the turn with the same turn key and the same turn index. At the limit it gives up. |
| The attempt threw a lost runtime | It retries the turn with the same turn key and the same turn index. Past the limit the count starts again, with a new turn key. It does not give up. |
| A fatal error (step 5g) | It writes `failed` and ends. No later prompt runs. |
| Cancelled | Nothing. Only a stale attempt returns it, and the orchestration does not hear a stale attempt. |

The limit is three failed attempts in the code and two in the model.

Other actors change the same copies between these steps.

| Actor | What it does | Copies that change |
|---|---|---|
| The user | Sends a Stop. The row accepts it only for the turn it names as active. | CMS |
| The user or an admin | Deletes the session. The delete closes the open controls and clears the active turn. An attempt that runs goes on until it reads its cancellation. | CMS, orchestration |
| A client, reading the row | Reads the session's row first. | None |
| A client, reading the status | Reads the orchestration's status at a later moment. If the row said `error` and the orchestration is running, the client decides a repair. | None |
| A client, writing | Its repair lands at any later time, with no condition. It writes the status that the client saw. `idle` clears the active turn. | CMS |
| The eviction sweep | Drops an idle warm session and deletes its folder. It first uploads a clean folder that has no marker. | Memory, disk, store |

## 4. The failures

Each failure has a budget in a configuration. TLC tries each failure at every point where it can happen.

| Failure | What it means | Where it can happen |
|---|---|---|
| A store call fails | The call returns an error after its retries | The probe, a download, the commit, the sweep's probes, the delete of a reset (steps 5a, 5f and 5g) |
| A write loses its reply | The store applied the write, and the caller saw an error | The commit, the legacy upload |
| A stale probe answer | The probe answers with the head before the last write | The probe |
| A CMS call fails | The call returns an error after its retries. The write was applied, or it was not. A failed read is no proof. | Steps 2e, 5h, 6, 7, 10, 12a, 13 and 15 |
| A lost lock | The activity lock lapses while the attempt runs. The turn is given to another attempt. | Any step of an attempt |
| A late cancellation | The stale attempt reads its cancellation at some later step, or never | Any step after the lock is lost |
| A worker crash | The worker process dies between two steps. Its memory is gone. Its folder can be gone too. | Any step |
| A crash inside a restore | The process dies after the folder is replaced and before the marker is written, or before the folder is back. The restore of step 5b can leave part of the content. | Steps 3, 4, 5b, 5e and 11a |
| A runtime death | The Copilot runtime child dies, in a turn or between turns | Any time a warm session exists |
| A refused resume | The Copilot SDK answers "Session not found" for a folder that it cannot resume | Steps 5, 5b and 5e |
| A failed session setup | The setup throws after the folder exists and before the sentinel is written. The folder stays with no sentinel. | Steps 5, 5a, 5b, 5c, 5e and 5g |
| A client read | A client reads the session while the row says `error`. Its second read and its write come at any later time. | Any time |
| A model error | The run returns an error | Step 8 |
| A sweep | The eviction sweep runs on an idle worker. A pod drain is a sweep followed by a crash. | Any time the worker has no attempt |

## 5. The promises, each with one worked example

Each example is one order of steps that the model allows. "Base" is the conversation before turn 1.
The store starts with version 1, which holds the base.

### P1. A saved turn stays in the conversation, exactly once

The example is a crash after the commit. The retry must not run the turn again.

| Step | What happens | Memory | Disk | Store | CMS row | Orchestration |
|---|---|---|---|---|---|---|
| 1 | Worker a takes turn 1, restores version 1, opens the session and starts the turn | Base | Base, marker 1, sentinel | Version 1: base | `running`, active turn 1 | Attempt 1 holds the lock |
| 2 | The model run completes | Base and turn 1 | Base and turn 1, marker 1, sentinel | Version 1 | `running`, active turn 1 | The same |
| 3 | The writeback lands | The same | The same | Version 1 | `idle`, no active turn | The same |
| 4 | The commit writes version 2 under the turn key | The same | The same | Version 2: base and turn 1 | `idle` | The same |
| 5 | Worker a's process dies before it writes the marker | Gone | Base and turn 1, marker 1, sentinel | Version 2 | `idle` | Nobody holds the lock |
| 6 | Worker a starts again and takes turn 1 with the same key. Its probe finds that key on the head. | None | The same | Version 2 | `idle` | Attempt 2 holds the lock |
| 7 | The attempt restores version 2 and reads the saved result. No model run. | None | Base and turn 1, marker 2, no sentinel | Version 2 | `idle` | The same |
| 8 | The turn end runs and the attempt returns the saved result | None | The same | Version 2 | `idle` | Turn 1 is saved. Turn 2 is current. |

The store holds turn 1 once. Finding F1 shows an order where this promise breaks.
P1 also says that a later turn runs on a conversation that holds every earlier saved turn. Finding F6 breaks that part. So did finding F11 before issue 520.

### P2. The store never moves back

The example is a legacy upload that meets a versioned head. The upload must not replace it.

| Step | What happens | Memory | Disk | Store | CMS row | Orchestration |
|---|---|---|---|---|---|---|
| 1 | Worker a restores version 1 for turn 1. Its process dies before the marker write. | None | Worker a: base, no marker, no sentinel | Version 1 | `idle` | Nobody holds the lock |
| 2 | Worker a starts again and takes turn 1. Its probe fails, so the attempt throws. | None | The same | Version 1 | `idle` | One failed attempt |
| 3 | Worker b takes turn 1, runs it and commits version 2 | Worker b: base and turn 1 | Worker b: base and turn 1, marker 2 | Version 2 | `idle` | Turn 1 is saved |
| 4 | Worker a's sweep finds its folder with no marker. The sweep's probe fails. The sweep goes on. | The same | Worker a: base, no marker | Version 2 | `idle` | The same |
| 5 | The folder is clean, so the sweep starts a legacy upload. The upload's own probe answers version 2. | The same | The same | Version 2 | `idle` | The same |
| 6 | The upload stops. Only worker a's folder is removed. | The same | Worker a: no folder | Version 2, unchanged | `idle` | The same |

Before PR 505 a failed probe at step 5 let the upload go on. That was issue 317.
P2 also says that a commit over a versioned head has a higher version. Finding F5 shows an upload that races a commit.

### P3. No junk is stored, and no turn runs on junk

The example is a runtime death during the model run.

| Step | What happens | Memory | Disk | Store | CMS row | Orchestration |
|---|---|---|---|---|---|---|
| 1 | Worker a takes turn 1, restores version 1 and starts the turn | Base | Base, marker 1, sentinel | Version 1 | `running`, active turn 1 | Attempt 1 holds the lock |
| 2 | The runtime child dies during the run. It leaves part of the turn in the folder. | Dead | Base and junk, marker 1, sentinel | Version 1 | `running`, active turn 1 | The same |
| 3 | The run settles as a lost runtime. The attempt drops the warm session. | None | The same | Version 1 | The same | The same |
| 4 | The writeback lands | None | The same | Version 1 | `error`, no active turn | The same |
| 5 | The turn is not committed. The attempt records the unpublished turn and returns. | None | The same | Version 1 | The same, with the record | The retry gets a new key |
| 6 | Worker a takes the turn again. The folder has a sentinel, so the attempt restores version 1. | None | Base, marker 1, no sentinel | Version 1 | The same | Attempt 2 holds the lock |
| 7 | The run completes on a new runtime, and the commit writes version 2 | Base and turn 1 | Base and turn 1, marker 2 | Version 2: base and turn 1 | `idle` | Turn 1 is saved |

Before issue 329's fix, step 5 committed the folder with the junk.

### P4. The row tells the truth about a running turn

The example is a turn with no failure. Watch the row.

| Step | What happens | Memory | Disk | Store | CMS row | Orchestration |
|---|---|---|---|---|---|---|
| 1 | Worker a takes turn 1, restores version 1 and opens the session | Base | Base, marker 1, sentinel | Version 1 | `idle`, no active turn | Attempt 1 holds the lock |
| 2 | The pre-turn update lands | Base | The same | Version 1 | `running`, no active turn | The same |
| 3 | The turn start lands. From now on a Stop is accepted. | Base | The same | Version 1 | `running`, active turn 1, attempt 1 | The same |
| 4 | The model run completes | Base and turn 1 | Base and turn 1, marker 1, sentinel | Version 1 | The same | The same |
| 5 | The writeback lands. From now on a Stop is refused. | The same | The same | Version 1 | `idle`, no active turn | The same |
| 6 | The commit writes version 2. The marker is written. | The same | Base and turn 1, marker 2 | Version 2 | `idle` | The same |
| 7 | The attempt returns | The same | The same | Version 2 | `idle` | Turn 1 is saved |

Findings F3, F4 and F10b show orders where the row is wrong.
P4 also says that a Stop stops only the prompt that it was sent for. Finding F14 breaks that part.

### P5. A stale attempt changes nothing that a newer attempt wrote

The example is the attempt id fence of migration 0109 at work.

| Step | What happens | Memory | Disk | Store | CMS row | Orchestration |
|---|---|---|---|---|---|---|
| 1 | Worker a runs turn 1 as attempt 1. The model run is in progress. | Worker a: base | Worker a: base, sentinel | Version 1 | `running`, active turn 1, attempt 1 | Attempt 1 holds the lock |
| 2 | The lock of attempt 1 is lost. Attempt 1 goes on. | The same | The same | Version 1 | The same | Nobody holds the lock |
| 3 | Worker b takes turn 1 as attempt 2, restores version 1 and sends its turn start | Worker b: base | Worker b: base, sentinel | Version 1 | `running`, active turn 1, attempt 2 | Attempt 2 holds the lock |
| 4 | Attempt 1 finishes its run and sends its writeback. The row names attempt 2, so the write is refused. | Worker a: base and turn 1 | Worker a: base and turn 1 | Version 1 | Unchanged | The same |
| 5 | Attempt 1 commits version 2 under the turn key. It returns, and nobody hears it. | The same | Worker a: marker 2 | Version 2: base and turn 1 | Unchanged | The same |
| 6 | Attempt 2 finishes its run. Its writeback lands. | Worker b: base and turn 1 | Worker b: base and turn 1 | Version 2 | `idle`, no active turn | The same |
| 7 | Attempt 2 commits. The store answers that this key already holds version 2. | The same | The same | Version 2 | `idle` | The same |
| 8 | Attempt 2 restores version 2, takes its saved result and returns | Worker b: none | Worker b: base and turn 1, marker 2 | Version 2 | `idle` | Turn 1 is saved, once |

Between steps 3 and 6 the row names turn 1 as active the whole time. Before migration 0109, step 4 cleared it.
Findings F4 and F8 show writes of a stale attempt that no fence refuses.

### P6. A turn runs warm only on exactly the saved snapshot

The example is a warm session that fell behind the store.

| Step | What happens | Memory | Disk | Store | CMS row | Orchestration |
|---|---|---|---|---|---|---|
| 1 | Worker a is warm on version 1 | Worker a: base | Worker a: base, marker 1 | Version 1 | `idle` | Turn 1 is current |
| 2 | Worker b runs turn 1 and commits version 2 | Worker b: base and turn 1 | Worker b: base and turn 1, marker 2 | Version 2 | `idle` | Turn 1 is saved |
| 3 | Worker a takes turn 2. Its probe answers version 2. Its marker says version 1. | Worker a: base | Worker a: base, marker 1 | Version 2 | `idle` | Attempt 2 holds the lock |
| 4 | The two differ, so the attempt drops the warm session and restores version 2 | Worker a: none | Worker a: base and turn 1, marker 2 | Version 2 | `idle` | The same |
| 5 | The turn runs on version 2 and commits version 3 | Worker a: base, turn 1 and turn 2 | The same content, marker 3 | Version 3 | `idle` | Turn 2 is saved |

Finding F6 shows an order where the attempt runs warm on an older snapshot.
The check looks at the moment of the probe. The store can move between the probe and the run.
Before issue 520, findings F2 and F11 left the store empty, and a worker with a clean folder ran warm on it.

### P7. A reply whose memory was not saved has a record

The example needs a lost lock and a runtime death. They supersede the turn's commit.

| Step | What happens | Memory | Disk | Store | CMS row | Orchestration |
|---|---|---|---|---|---|---|
| 1 | Worker a completes the run of turn 1 as attempt 1. Its lock is lost. | Worker a: base and turn 1 | Worker a: base and turn 1, sentinel | Version 1 | `idle` | Nobody holds the lock |
| 2 | Worker b takes the turn as attempt 2. Its runtime dies in the run. | Worker b: dead | Worker b: base and junk, sentinel | Version 1 | `running`, active turn 1 | Attempt 2 holds the lock |
| 3 | Attempt 2 returns a lost runtime and records its unpublished turn. The orchestration retries with a new turn key. | Worker b: none | The same | Version 1 | `error`, with a record for attempt 2 | The retry has a new key |
| 4 | Worker b takes the turn as attempt 3, restores version 1 and completes the run | Worker b: base and turn 1 | Worker b: base and turn 1, sentinel | Version 1 | `idle` | Attempt 3 holds the lock |
| 5 | Attempt 1 commits version 2 under the old key | The same | The same | Version 2, old key | `idle` | The same |
| 6 | Attempt 3 commits. The head moved to another key, so the turn stays unpublished. | The same | The same | Version 2 | `idle` | The same |
| 7 | Attempt 3 writes the record of its unpublished turn and returns its reply | The same | The same | Version 2 | `idle`, with a record for attempt 3 | Turn 1 ended. Its snapshot was not published. |

The user has the reply of attempt 3. The store holds the turn as attempt 1 ran it. The record says so.
The check looks at the moment the orchestration hears the activity's result. The store must hold the turn then, or the reply's own attempt wrote a record.
A snapshot that is lost after that moment is not seen by this check.
Finding F9: the record is best effort, so a failed CMS write at step 7 leaves no record.
Finding F5 removes a saved turn from the store with no record at all. So did finding F2 before issue 520.

### P8. A deleted session leaves no open Stop and no active turn

| Step | What happens | Memory | Disk | Store | CMS row | Orchestration |
|---|---|---|---|---|---|---|
| 1 | Worker a runs turn 1. The model run is in progress. | Base | Base, sentinel | Version 1 | `running`, active turn 1 | Attempt 1 holds the lock |
| 2 | The user sends a Stop. The row names turn 1 as active, so the Stop is accepted. | The same | The same | Version 1 | The same, one open Stop | The same |
| 3 | The session is deleted | The same | The same | Version 1 | No active turn, the Stop is closed | The session is deleted |

Before migration 0107 the Stop stayed open after step 3. That was issue 175.
Finding F13 shows an order where the deleted row gets an active turn again.

### P9. A turn that failed for good stays shown as failed

| Step | What happens | Memory | Disk | Store | CMS row | Orchestration |
|---|---|---|---|---|---|---|
| 1 | Worker a runs turn 1. The model returns an error. | Base | Base, sentinel | Version 1 | `running`, active turn 1 | Attempt 1 holds the lock |
| 2 | The writeback lands. The error turn is committed as version 2. | Base | Base, marker 2 | Version 2: base, with the error result | `error`, no active turn | One failed attempt |
| 3 | The retry runs with a new key. The model returns an error again. | Base | Base, marker 3 | Version 3 | `error` | Two failed attempts: the model's limit |
| 4 | The orchestration gives up. It writes `error` and closes the controls. | Base | The same | Version 3 | `error` | Turn 1 failed for good |
| 5 | A client reads the session | Base | The same | Version 3 | On main: `idle`. With issue 466's change: `error`. | The same |

On main, step 5 breaks the promise. That is issue 466, finding F10 here.
Finding F10c shows a read during step 3 whose write lands after step 4. Issue 466's change does not stop it.

## 6. The findings

A finding is an order of steps that breaks a promise on main. The README gives every trace and the code lines.
Four findings have a regression test that runs the real code: F1, F2, F3 and F11.
Issue 520 fixed F2 and F11. Their rows and step lists below describe the code before that fix.
F5, F14, F15, F16 and F17 need no lost lock. F15 needs one failed CMS call.

| Id | What goes wrong | Verdict |
|---|---|---|
| F1 | A retry restores its own turn's commit and runs the turn again. The store holds the turn twice. | Real defect, medium |
| F2 | On a new session, a stale first attempt deletes the snapshot that the retry saved | Fixed by issue 520 (was: real defect, medium) |
| F3 | A failed writeback leaves the row in state `running` after the turn ended | Real defect, low |
| F4 | Six writes of a stale attempt have no fence. Four are a late turn start, a late turn end, a retry on an old worker and a late pre-turn update. Two more pass every proposed fence: a write after the orchestration gave up (F4e), and the write of `failed` after a failed lossy replay (F4f). | Known limits of migration 0109, and three new writes of the same class |
| F5 | A legacy upload replaces a commit made after its probe. On a new session it needs only one failed session setup and a sweep. | Real defect, medium; residual of issue 317 |
| F6 | A stale probe answer lets a turn run warm on an older snapshot | Design limit |
| F7 | A stale commit under the old key lands before a retry with a new key. The store holds the turn twice. The key changes after one returned loss, or after four thrown losses. | Design limit |
| F8 | A stale attempt saves a turn that was reported stopped. Or its turn end closes the Stop, and the retry runs the prompt to its end. | Design limit |
| F9 | The record of an unpublished turn is best effort | Design limit |
| F10 | A client read hides a final error. It writes `idle`, as issue 466 was filed, or on main `running`. | Known, issue 466 |
| F10b | The same client's write lands after the next prompt started and clears its active turn. Issue 466's change does not stop it. | Real defect, low |
| F10c | With issue 466's change, a read during a retry still hides the final failure | Real defect in the pending change, low |
| F11 | The lossy replay deletes a stored snapshot that was never missing. The session loses its saved conversation. If the delete fails, the snapshot is replaced by a higher version that holds less. That version is the replayed turn, or the fatal error of a replay that could not create the session. | Fixed by issue 520 (was: real defect, high impact, low likelihood) |
| F12 | A failed CMS write of the orchestration fails the orchestration. No later prompt runs. | Real defect, low |
| F13 | A turn start after the delete names an active turn on the deleted row | Real defect, low |
| F14 | The Stop of a prompt that gave up stops the next prompt. Both have the same turn index when every attempt threw. | Real defect, low |
| F15 | A crash inside the legacy restore of step 5b leaves part of the files. The next attempt trusts that folder beside an old-format head. The way in needs one failed CMS call: without proof from step 2e the attempt looks at the store. A bad run also needs the SDK to accept the partial folder. | Real defect in the trust decision, low |
| F16 | A first prompt saves its turn and then gives up with no result heard. The next prompt is a first turn again and starts fresh. What the first prompt saved leaves the store: before issue 520 by the reset's delete, since then by the first-turn discard. | Design limit, low; the same loss before and since issue 520 |
| F17 | A reused session id. A worker dies inside the first turn's restore of the earlier use's snapshot and leaves a clean folder. The first turn saves nothing. The next turn on that worker finds nothing stored, trusts the folder, and runs on the earlier use's conversation. | Real defect in the trust decision, low; the same before and since issue 520 |
| F18 | A stale first attempt finds a turn that was saved under a new key at the same turn index (after three thrown attempts). The row shows no later turn, and its first-turn discard deletes the saved turn. Before issue 520 its reset deleted that turn at any moment. | Real defect, low; narrower since issue 520 |

### F11 in steps

These are the steps of the code before issue 520. No lock is lost and no store call fails. The SDK refuses to resume the session twice.

| Step | What happens | Memory | Disk | Store | CMS row | Orchestration |
|---|---|---|---|---|---|---|
| 1 | Worker b takes turn 1 and restores version 1 | None | Base, marker 1 | Version 1: base | `idle` | Attempt 1 holds the lock |
| 2 | The SDK refuses to resume the folder | None | The same | Version 1 | `idle` | The same |
| 3 | The store recovery restores version 1 again. The SDK refuses again. | None | Base, marker 1 | Version 1 | `idle` | The same |
| 4 | The lossy replay opens the session as a first turn. Its reset deletes the stored snapshot. | Empty | Empty, sentinel | Nothing | `idle` | The same |
| 5 | The model run completes on the empty conversation | Turn 1 | Turn 1, sentinel | Nothing | `running`, active turn | The same |
| 6 | The writeback lands and the commit writes version 2 | Turn 1 | Turn 1, marker 2 | Version 2: turn 1, no base | `idle` | Turn 1 is saved |

The base is every turn that was saved before. It is gone, and the reply to turn 1 was written without it.
A failed store call at step 3 leads to the same step 4. So does a second open that fails for another reason.

With issue 520 the steps end differently:

| Step | What happens | Memory | Disk | Store | CMS row | Orchestration |
|---|---|---|---|---|---|---|
| 1 to 3 | As above | None | Base, marker 1 | Version 1: base | `idle` | Attempt 1 holds the lock |
| 4 | The attempt fails. Its error names the kept snapshot. No lossy replay runs. | None | Base, marker 1 | Version 1 | `idle` | One failed attempt |
| 5 | The orchestration retries the prompt under the same key. The SDK resumes the session. | Base | Base, sentinel | Version 1 | `running`, active turn | Attempt 2 holds the lock |
| 6 | The model run completes and the commit writes version 2 | Base and turn 1 | Base and turn 1, marker 2 | Version 2: base and turn 1 | `idle` | Turn 1 is saved |

If the SDK refuses every attempt, the orchestration gives up after its limit and writes `error`. The store still holds version 1.

### F1 in steps

| Step | What happens | Memory | Disk | Store | CMS row | Orchestration |
|---|---|---|---|---|---|---|
| 1 | Worker a completes the run of turn 1 as attempt 1 | Worker a: base and turn 1 | Worker a: base and turn 1, sentinel | Version 1 | `idle` | Attempt 1 holds the lock |
| 2 | The lock of attempt 1 is lost. Worker b takes the turn as attempt 2, with the same key. | The same | The same | Version 1 | `idle` | Attempt 2 holds the lock |
| 3 | Attempt 2 probes the store. The answer is version 1 under another key. | The same | The same | Version 1 | `idle` | The same |
| 4 | Attempt 1 commits version 2 under the turn key | The same | Worker a: marker 2 | Version 2: base and turn 1 | `idle` | The same |
| 5 | Attempt 2 downloads the head. It gets version 2, which holds turn 1. It does not compare the key. | Worker b: none | Worker b: base and turn 1, marker 2 | Version 2 | `idle` | The same |
| 6 | Attempt 2 runs the model again and commits version 3 | Worker b: base and turn 1 twice | The same content, marker 3 | Version 3: base and turn 1 twice | `idle` | Turn 1 is saved |

### F2 in steps

These are the steps of the code before issue 520. With issue 520, step 4 deletes nothing: attempt 1's preamble found nothing stored, so it has nothing to discard. Attempt 1's own commit then adopts version 1.

| Step | What happens | Memory | Disk | Store | CMS row | Orchestration |
|---|---|---|---|---|---|---|
| 1 | A new session. Worker a takes the first turn as attempt 1. Its probe finds nothing. | None | None | Nothing | `idle` | Attempt 1 holds the lock |
| 2 | The lock of attempt 1 is lost. Worker b takes the turn as attempt 2. | None | None | Nothing | `idle` | Attempt 2 holds the lock |
| 3 | Attempt 2 runs the turn and commits version 1 | Worker b: turn 1 | Worker b: turn 1, sentinel | Version 1: turn 1 | `idle` | The same |
| 4 | Attempt 1 goes on. It opens the session for a first turn and finds a stored snapshot. It deletes it. | Worker a: empty | Worker a: empty, sentinel | Nothing | `idle` | The same |
| 5 | Attempt 2 returns | The same | Worker b: turn 1, marker 1 | Nothing | `idle` | Turn 1 is recorded as saved |

### F3 in steps

| Step | What happens | Memory | Disk | Store | CMS row | Orchestration |
|---|---|---|---|---|---|---|
| 1 | Worker a starts turn 1 | Base | Base, sentinel | Version 1 | `running`, active turn 1 | Attempt 1 holds the lock |
| 2 | The model run completes | Base and turn 1 | Base and turn 1 | Version 1 | The same | The same |
| 3 | The writeback fails after its retry. The turn goes on. | The same | The same | Version 1 | `running`, active turn 1 | The same |
| 4 | The commit writes version 2 | The same | Marker 2 | Version 2 | The same | The same |
| 5 | The turn end clears the active turn. It does not write the state. | The same | The same | Version 2 | `running`, no active turn | The same |
| 6 | The attempt returns. The orchestration writes no state for a completed turn. | The same | The same | Version 2 | `running`, no active turn | Turn 1 is saved |

## 7. Known limits of the model

| Limit | What it means |
|---|---|
| One session, two workers, two turns | An effect that needs a third worker or a third turn is not checked. A lock-loss race cannot overlap a sweep on a third worker. |
| Small failure budgets | Each configuration allows zero to three failures of each kind. The README's result table gives each configuration's values. |
| Several configurations | No single run holds every failure kind. The README says which run checks which promise. |
| No time | A lost lock can stay unnoticed for any number of steps |
| Content is counted, not stored | The model knows how often each turn is in a conversation, whether junk is in it, and whether the base is in it |
| One Stop, no Steer | Steers, carried steers and the control cursor are not modelled |
| A drain is a sweep and a crash | The order of the shutdown steps is in another model, `WorkerShutdown.tla` |
| The legacy upload is one probe and one write | The branch of issue 317 models both uploads in detail |
| A cancelled result is never heard | The model assumes that the orchestration never receives the result of a stale attempt |
| No session regeneration | Transcript epochs are not modelled |
| Replies are not told apart | Two attempts of one turn can write different replies. The model cannot say which one the store holds. |
| A request dies with its sender | A commit or a CMS write that lands after its sender died is not modelled. A late commit opens the window of finding F1. |
| The orchestration's own write is one delivery | In the code it is an activity. A second, late delivery of it is not modelled. |
| The delete is one step | In the code the row's delete and the cancellation are two calls. One more result can be recorded between them. |
| The blob store's contract only | The filesystem store's probe reads two files with no lock. Between two processes it can answer "absent" beside a head. |
| No wait for the worker's session lock | In the code a waiting attempt gives up after a time and writes `error` with no fence. |
| A failed orchestration is the end | A client's read then shows the session as failed and repairs the row. That repair is not modelled. |
| The published status is derived | The model stores no published status. Between two attempts of a prompt that failed before, it allows both `error` and `running`. |
| The error text is not stored | Only one case is seen: a stale failed writeback that replaces a newer writer's error text. |
| The manager's own look at the store | Before a create, the session manager asks the store again, and reads a failure as absence. That read is not a separate step here. |
| A restore that throws half way | A legacy restore that fails without a process death leaves the same partial folder as finding F15. Only the crash is modelled. |
| One SDK version and one model per session | A rebind between turns drops the live warm session. The resume that follows can be refused. Since issue 520 the attempt then fails and is retried, with the stored snapshot kept. |
| P7 ends at the activity's result | What happens to a reply between that result and the user's screen is not modelled. |

## 8. Code versions that the model can switch

Each switch is the code before or after one change. With the old code, TLC must find the known bug.

| Switch | The change | With the old code TLC finds |
|---|---|---|
| `F520a` | Issue 520, the guard: the lossy replay starts only when the store recovery found nothing stored | The lossy replay over an intact stored snapshot (finding F11) |
| `F520b` | Issue 520, the reset: an open as a first turn deletes nothing in the store. A real first turn discards the snapshot that its preamble found, with conditions (step 5a). | The delete of a snapshot that another attempt of the same turn saved (finding F2), also by a stale lossy replay |
| `F317a`, `F317b` | Issue 317 items 1 and 2 (PR 505): a failed probe stops the upload; only "not found" means absent | An old-format upload over a versioned head |
| `F317c` | Issue 317 item 3, in progress: the sweep skips a session whose probe failed | Nothing at these bounds: the store's own probe stops the upload |
| `F376` | A folder with a sentinel is never uploaded | The upload of a dirty folder after two failed probes, as issue 317 was filed |
| `F386` | Migration 0109 (PR 505): the turn start records the attempt id and the writeback checks it; a cancelled attempt sends no turn start | A late writeback that clears the retry's active turn |
| `F329` | A turn whose runtime died is not committed; a dead warm session is dropped | A committed turn with junk, then the retry on the dead session |
| `F175` | Migration 0107 (PR 505): a delete closes the controls | An open Stop after a delete |
| `F466` | Issue 466, in progress: a read that sees status `error` writes nothing | A client read that hides the error. With the change, findings F10b and F10c remain. |

## 9. Every step and its action in the model

| Step in this document | Action in `TurnConsistency.tla` |
|---|---|
| 1 Take the turn | `Take` |
| 2 Probe, with its four decisions | `Probe` (its decisions are the definition `Decide`) |
| 2e Proof that nothing was saved | The definition `Decide` (the folder's sentinel) and `ProofRead` (the record) |
| 3 Restore | `Hyd` |
| 4 Recover a saved turn | `Rec` |
| 5 Open the session, 5a first-turn discard and reset, 5b open with no folder, 5c fresh by design, 5d refused resume | `Open`, `DiscardFail` |
| 5e Store recovery | `Recov` |
| 5f Lossy replay | `Lossy` |
| 5g Lossy replay: no session | `LossyFail` |
| 5h Record the lost session | `FailWrite`, then `Cas` when the folder exists |
| 6 Pre-turn update | `CmsRun` |
| 7 Turn start, 7a Stop before the run, 7b turn start of a cancelled attempt | `TStart` |
| 8 Model run: completed | `RunOk` |
| 8 Model run: error | `RunErr` |
| 8 Model run: stopped | `RunStop` |
| 8 Model run: cancelled | `RunCut` |
| 8a Model run: the runtime died, returned or thrown | `RunDead` |
| 9 Last cancellation check | `CutBeforeSave` |
| 10 Writeback | `Wb` |
| 11 Commit, 11b conflict | `Cas` |
| 11a Commit: already there | `Adopt` |
| 12 Marker and sentinel | `Cl` |
| 12a Record an unpublished turn | `Unp` |
| 13 Turn end | `TEnd` |
| 14 Return; a thrown attempt | `Ack`; the definitions `Thrown`, `FailedAttempt` and `TurnOver` |
| 15 Orchestration's own write | `OrchCms` |
| The user sends a Stop | `StopAdd` |
| The session is deleted | `Delete` |
| A client reads the row | `ClientReadRow` |
| A client reads the status and decides | `ClientReadStatus` |
| A client's repair write lands | `ClientWrite` |
| The sweep looks at a folder | `Sweep` |
| The legacy upload's probe | `SweepProbe` |
| The legacy upload's write | `SweepUpload` |
| A lost lock | `LockLoss` |
| A late cancellation | `ObserveCut` |
| A worker crash | `Crash` |
| A crash inside a restore | `RestoreCrash` |
| A runtime death | `RtDie` |
| A failed session setup | `OpenFail`; a branch inside `Recov`; `LossyFail` |
| A refused resume | A branch inside `Open` and `Recov` |
| A store call fails; a write loses its reply; a stale probe answer | A branch inside `Probe`, `Hyd`, `Rec`, `Open`, `OpenFail`, `Recov`, `Lossy`, `LossyFail`, `Cas`, `Adopt`, `Sweep`, `SweepProbe`, `SweepUpload` |
| A CMS call fails | A branch inside `ProofRead`, `FailWrite`, `CmsRun`, `TStart`, `Wb`, `Unp`, `TEnd`, `OrchCms` |
| Nothing runs any more | `Done` |
