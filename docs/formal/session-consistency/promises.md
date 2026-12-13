# Promises of one session turn

Status: written on 2026-12-12 (PST) against `bb54dcfc2`, before the fixes were read. The model that checks them is bound to `9c9f6f01`, which is issue 520's change on `e5785173`.

These are the promises that a user of a session relies on. Each one is stated from the user's side.
`TurnConsistency.tla` checks each promise as an invariant or an action property.
The names in the last column are the names in that module.

## Words used here

| Word | Meaning |
|---|---|
| Turn | One prompt and the work the model does for it. |
| Attempt | One run of the activity that executes a turn. A turn can have several attempts. |
| Saved | The snapshot store holds the conversation with this turn, written by a version-checked write. |
| Reported as saved | The attempt returned a result with a new snapshot version, and the orchestration recorded it. |
| Stale attempt | An attempt that lost the right to run: its lock is gone, or its session ended. It can still be executing. |
| Junk | Part of a turn that no result accounts for: a cut, stopped, crashed or torn run. |

## The promises

| No. | Promise, in plain words | What breaks it | Name in the model |
|---|---|---|---|
| P1 | A turn that was reported as saved stays in the conversation. It is there exactly once. | A later turn starts from a conversation without it, or with it twice. | `Inv_SavedTurnKept`, `Inv_TurnOnce`, `Inv_TurnNotRunOnItself`, `Inv_RunSeesSavedTurns` |
| P2 | The saved snapshot never moves back. An old-format upload never replaces a versioned snapshot. | The store holds fewer completed turns than before, or a versioned head becomes an old-format head. | `Prop_HeadKeepsTurns`, `Prop_VersionGrows`, `Prop_NoLegacyOverVersioned` |
| P3 | A turn starts only from saved content. The store never holds junk. | A run starts on a conversation that holds junk, or a commit or an upload writes junk. | `Inv_StoreClean`, `Inv_RunStartsClean`, `Inv_NoDeadWarmReuse` |
| P4 | The database tells the truth about a running turn. While the attempt that owns the turn runs the model, the database names that turn as running. When nothing runs any more, the database shows no running turn. | Stop and Steer are refused during a run, or a finished session shows `running`. | `Inv_CmsShowsRunningTurn`, `Inv_CmsQuietAtEnd`, `Inv_StopHitsItsPrompt` |
| P5 | A stale attempt changes nothing that a newer attempt wrote. It cannot save a turn that was reported stopped. It cannot close a Stop that belongs to the newer attempt. | A stopped turn is in the saved conversation, or a Stop is answered while the newer attempt still runs. | `Inv_StaleLeavesNewerRow`, `Inv_StaleLeavesNewerHead`, `Inv_StoppedTurnNotSaved`, `Inv_NoStaleStopClose` |
| P6 | A turn runs on a warm session only when that session holds exactly the saved snapshot. Otherwise the turn reads the snapshot again. | A run starts on memory or on local files that differ from the store, and the turn does not know. | `Inv_WarmOnlyOnHead`, `Inv_MemoryIsDir` |
| P7 | If a reply reached the user but its memory was not saved, the session has a record of that. | The reply is delivered, the snapshot is not published, and no record exists. | `Inv_UnsavedReplyRecorded` |
| P8 | A deleted session leaves no open Stop or Steer. | A control stays open after the delete. | `Inv_DeleteClosesControls`, `Inv_DeletedRowQuiet` |
| P9 | A turn that failed for good stays shown as failed until the next prompt. | The database shows `idle` with no error after the retries ran out. | `Inv_FailureStaysVisible` |

P1 to P6 are the six promises of issue 507. P7 to P9 came from reading the code paths that write the same rows.

## What a promise does not say

- No promise says that the model runs once. A retry can call the model again. `TurnCommit.tla` records that limit.
- No promise covers tool side effects outside the session folder.
- P1 does not cover a deliberate reset of the conversation. The lossy replay after a corrupted transcript is such a reset.
- P4 uses the `active_turn_index` column for "running", because Stop and Steer use it. The `state` column is checked only when nothing runs any more.

## Notes added after review round 1

The promises above were not reworded. The review showed that six of them were checked too weakly, so checks were added.

| Promise | What the added check says | Why it was added |
|---|---|---|
| P1 | `Inv_RunSeesSavedTurns`: a later turn runs on a conversation that holds every earlier saved turn. | The first three checks read only the store. A run can start without a saved turn. |
| P1 | `Inv_SavedTurnKept` also covers the conversation that was saved before the first modelled prompt. | A delete of the stored snapshot is a loss for the user. P2 leaves deletes to P1. |
| P2 | `Prop_VersionGrows`: a commit over a versioned head has a higher version. | The first check counts turns only. |
| P5 | `Inv_StaleLeavesNewerRow` and `Inv_StaleLeavesNewerHead`: no write of a stale attempt changes what a newer attempt last wrote. | The other two checks cover a Stop only. |
| P8 | `Inv_DeletedRowQuiet`: when nothing runs any more, a deleted row names no active turn. | Migration 0107 clears the active turn. No check read it. |
| P9 | The check now holds for every prompt, from its give-up until the next prompt is taken. | It looked only at the last prompt. |

Five more statements about the limits of the promises:

- The lossy replay is a deliberate reset only when nothing is stored that could be restored. Finding F11 is a replay on an intact snapshot. P1 counts it as a loss. Issue 520 fixed it: the replay starts only when nothing is stored.
- A session's first turn starts a new conversation. A snapshot that an earlier use of the session id left in the store is not part of it, and the first turn discards it (issue 520). P1 does not count that snapshot. The reused-id check of the model, `Inv_NewSessionStartsFresh`, says that no run of the new session sees it.
- P6 is a promise about the decision at the probe. The store can move after the probe. P2 and P7 cover that.
- Progress is checked beside the promises as `Prop_TurnsEnd`: every prompt ends. It is not a numbered promise.
- The checks on the row at the end leave a failed orchestration out. A client's read shows that session as failed. Finding F12 is that failure.

## Notes added after review round 2

Again no promise was reworded. Four checks became stricter, and two were added.

| Promise | What changed | Why |
|---|---|---|
| P4 | `Inv_StopHitsItsPrompt` was added: a Stop stops only the prompt that was current when it was sent. | A Stop of a failed prompt can stop the next prompt (finding F14). |
| P5 | The check has one part for the row and one for the head. A stale commit over a newer head is now seen. | The first version missed a commit that replaced a newer attempt's head. |
| P5 | `Inv_StoppedTurnNotSaved` forbids a completed run of a stopped turn in the store. A saved error record is not counted. | The promise speaks of "a turn that was reported stopped". |
| P6 | The warm check compares the folder with what the store holds, an absent head included, and with the version. | A clean folder beside an empty store passed before. |
| P7 | The check looks at the store when the reply is delivered. A record counts only when the reply's own attempt wrote it. | A saved turn that was deleted before delivery passed before. |
| Progress | `Inv_OrchWriteLands` was added. `Prop_TurnsEnd` counts a session that the code fails on purpose as an end. | The progress property did not see a failure after the last prompt. |


## Notes added after review round 3

No promise was reworded. Three checks became stricter, and two notes say where a check is narrower than its promise.

| Promise | What changed | Why |
|---|---|---|
| P4 | A Stop's prompt is the latest prompt that was dispatched when the Stop was sent. | A Stop accepted after the last prompt was recorded for a prompt that does not exist. |
| P5 | `Inv_StaleLeavesNewerRow` also flags a stale failed writeback that replaces a newer writer's error text. | The state stays `error`, so the check did not see it (finding F4e). |
| P6 | The warm check also flags a marker with a saved version beside an absent head. | A saved error adds nothing to the conversation, so the contents compared equal. |
| P7 | The check is made when the orchestration hears the activity's result. The promise speaks of the user. | The window between the two is not modelled. The README lists it as a limit. |
| Progress | `Prop_TurnsEnd` counts a session that the code fails on purpose only when the write of `failed` landed. | A failed write of the orchestration is finding F12, not an end. |

Six path checks were added. A path check is a promise check narrowed to one path, so that a counterexample takes the path that its finding names.
A path check adds no promise.
