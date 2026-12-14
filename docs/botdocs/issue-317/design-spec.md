# Design Spec: Fail-Closed Snapshot Probe and Eviction Sweep

Status: Implemented · PR `#505` is merged; this branch includes main at `e72cfe00e` (release 0.8.25) · Issue: Fixes `#317`

## Summary

A transient storage error during a snapshot check lets a stale worker overwrite a committed session snapshot with older local files.
When that happens, the session loses its newest turns and silently rolls back on the next turn.
This fix fails closed on unknown snapshot checks in the blob store and idle sweep.
A new formal model verifies the protocol across two workers.
A second pass widened that model with a hostile environment; see "Second Pass: Hostile Environment".
A third pass closed the three gaps that the second pass left open; see "Third Pass: The Three Gaps".

## Background

The session store archives local session folders to Azure Blob Storage and restores them on another worker.
Modern turns commit versioned snapshots with conditional writes, while legacy eviction and checkpoint paths still upload unversioned archives to the same epoch-0 blob name.
The idle eviction sweep and drain sweep reclaim old local folders without waking the orchestration.

| Term | Meaning |
|---|---|
| `headSnapshot` / `probeSnapshot` | Reads blob properties of `<sessionId>.tar.gz` to tell whether the store head is absent, legacy, or versioned. |
| `dehydrate` / `checkpoint` | Legacy store paths that upload an unversioned archive; `dehydrate` also removes the local folder. |
| `sweepIdleSessions` | Reclaims idle or draining local folders; deletes marked or blocked folders locally and probes clean unmarked folders before legacy dehydrate. |
| Versioned head | A snapshot blob carrying `psver >= 1`, `psturnkey`, and `pssha` metadata from a committed turn. |
| `BlobNotFound` | The Azure Blob Storage error code that proves an HTTP 404 response means the target blob does not exist. |

## Repro

Session `s-317` starts as a legacy session on Worker A, leaving a clean unmarked folder on disk.
Worker B then runs turn 1 under the lifecycle protocol and commits version 1 (`psver=1`, `psturnkey=t1`) to `s-317.tar.gz`.
Later, Worker A runs its idle eviction sweep while Azure Storage throttles HEAD requests with HTTP 503.

| Step | What happens | Store head (`s-317.tar.gz`) | Worker A local folder |
|---|---|---|---|
| Earlier | Worker B commits turn 1 (`t1`) as version 1. | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 1 | Worker A runs `sweepIdleSessions`. `probeSnapshot("s-317")` rejects with HTTP 503. | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 2 | The sweep catches the 503, converts it to `null`, and enters legacy dehydrate. | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 3 | Legacy dehydrate calls `checkpoint("s-317")`. `headSnapshot` gets HTTP 503, logs a warning, and uploads the stale folder anyway. | Legacy (`version=0`, stale) | Stale, unmarked copy |
| 4 | Legacy dehydrate calls `dehydrate("s-317")`. `headSnapshot` sees a legacy blob (`version=0`), uploads the stale folder again, and deletes Worker A local files. | Legacy (`version=0`, stale) | Deleted |
| 5 | Worker B finishes turn 2 (`baseVersion=1`) and tries to commit. Store head is `version=0`, so commit hits `SnapshotConflictError`. | Legacy (`version=0`, stale) | Deleted |

The caller observes warning logs and a `session.snapshot_unpublished` event on Worker B.
On the next turn, the preamble hydrates the stale legacy blob and silently rolls the session back.

## Why It Happens

Three fail-open fallbacks stack together across the store and the session manager.
First, before PR `#499`, `dehydrate` and `checkpoint` caught every probe error, logged a warning, and fell through to an unconditional upload.
Because epoch 0 maps both legacy uploads and versioned commits to `<sessionId>.tar.gz`, that upload replaced the committed blob and stripped `psver`, `psturnkey`, and `pssha`.

Second, before PR `#499`, `headSnapshot` treated every HTTP 404 response as a missing blob.
A gateway 404 or `ContainerNotFound` 404 returned `{ exists: false, version: 0 }` and bypassed the fence without throwing.

Third, `sweepIdleSessions` still calls `probeSnapshot(sessionId).catch(() => null)` on every unmarked folder.
When storage rejects the probe, the sweep treats the error as "not versioned", disconnects any warm handle, and enters `_dehydrateUnlocked("eviction")`.
PR `#499` (already in base branch `waldemort/rule-relaxed-batch-2026-12`) fixed the first two defects in the blob store.
This stacked change finishes item 3 in the session manager and adds the formal model.

Exact code locations appear in the Source References table below.

## The Fix

If `headSnapshot` throws, `dehydrate` and `checkpoint` log a warning, keep local files untouched, and rethrow without uploading (PR `#499`).
`headSnapshot` returns absent on HTTP 404 only when the Azure error code (`details.errorCode` or `code`) is `BlobNotFound` (PR `#499`).
Inside `sweepIdleSessions`, an unmarked folder blocked by `_legacyPublishBlocker` (dirty turn sentinel or cut turn mark) deletes locally without probing.
If `probeSnapshot` throws for a clean unmarked folder, the sweep skips that session before teardown. It keeps the local folder and candidate entry, counts the skip, and logs a warning trace.

### Same Repro With the Fix (HTTP 503)

| Step | What happens | Store head (`s-317.tar.gz`) | Worker A local folder |
|---|---|---|---|
| Earlier | Worker B commits turn 1 (`t1`) as version 1. | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 1 | Worker A runs `sweepIdleSessions`. `probeSnapshot("s-317")` rejects with HTTP 503. | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 2 | **Changed:** The sweep catches the 503, increments the private counter `evictionProbeSkips`, logs a warning trace, and returns. Neither `checkpoint` nor `dehydrate` runs. | Versioned (`psver=1`, `t1`) | Preserved; stays a candidate |
| 3 | Worker B finishes turn 2 (`baseVersion=1`) and commits version 2 (`t2`). | Versioned (`psver=2`, `t2`) | Stale, unmarked copy |
| 4 | Later, storage recovers. Worker A runs `sweepIdleSessions`, probes version 2, and deletes its stale unmarked folder without uploading. | Versioned (`psver=2`, `t2`) | Reclaimed safely |

### Second Path With the Fix (Non-`BlobNotFound` HTTP 404)

| Step | What happens | Store head (`s-317.tar.gz`) | Worker A local folder |
|---|---|---|---|
| 1 | Worker A runs `sweepIdleSessions` on a clean unmarked folder. A gateway returns HTTP 404 with no error code (or `ContainerNotFound`). | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 2 | **Changed:** `headSnapshot` checks `isBlobNotFound(error)`, sees `false`, and rethrows the 404 error. | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 3 | **Changed:** `sweepIdleSessions` skips the session, increments the private counter `evictionProbeSkips`, emits a warning trace, and makes no legacy upload. | Versioned (`psver=1`, `t1`) | Preserved; stays a candidate |

### Formal Model Overview (Plain English)

We add a dedicated model (`SnapshotStore.tla`) in the session-orchestration formal packet to check blob snapshot storage across two workers.
A reader does not need to know TLA+ to read what the model checks.

| Model Part | What It Models |
|---|---|
| Actors and state | One session, two workers (`w1`, `w2`), and one shared blob head (`none`, `legacy`, or `versioned`). Each worker holds a local folder and optional commit marker. |
| Probe outcomes | `known` (legacy or versioned), `absent` (HTTP 404 `BlobNotFound`), or `failed` (transient error such as 503/timeout, or a non-`BlobNotFound` HTTP 404). |
| Actions | Versioned `commitSnapshot` (`ifMatch` / `ifNoneMatch`), `hydrate`, `dehydrate`, `checkpoint`, idle sweep, and drain sweep with worker exit. A bounded lock loss lets both workers hold local folders. |
| Modes compared | `main` (before PR `#499`) and `pr499` (items 1 and 2 only). `item3` (items 1, 2, and 3: the first pass). `fix` (the first pass and the second pass's rename-first local delete). |
| Properties checked | Versioned head is never replaced by legacy or older content; no committed turn is lost; `hydrate` returns only committed content; no upload follows a failed probe; the sweep skips on a failed probe. |

#### Overwrite Traces in Mode `main`

Mode `main` admits the `#317` two-failed-probe sweep trace. In that trace, Worker A holds a stale unmarked folder, both probes fail, and the stale folder overwrites version 1.
In our run with `-workers 2`, the two mode-`main` cases printed these shortest counterexamples (another trace of equal depth is possible with multiple TLC workers):

| Case | Counterexample TLC Prints | Store Head After Violation |
|---|---|---|
| `comparison.ss-main-overwrite` (5 states) | Worker `w1` commits version 1 (`content=2`), then direct legacy `Checkpoint(w1)` (the frozen legacy checkpoint-activity path) hits a failed probe and uploads legacy over version 1. | `legacy` (v0; version metadata stripped) |
| `comparison.ss-main-sweep-overwrite` (8 states) | `w1` hydrates legacy `1` into an unmarked folder, starts an idle sweep that probes `legacy`, and enters legacy dehydrate. `w2` commits version 1 (`content=2`). `w1`'s `SweepLegacyCheckpoint` probe fails and uploads stale content `1` over version 1. | `legacy` (v0, stale content `1`; turn 1 lost) |

In mode `pr499`, store safety invariants pass, but `comparison.ss-pr499-sweep-swallows` still fails `Inv_SweepSkipsFailedProbe`.
In modes `item3` and `fix`, with no hostile transition, every safety invariant holds across all reachable interleavings.

## Second Pass: Hostile Environment

The first model was built from the issue's repro, so it confirmed the fix and little else.
The second pass states what the user is promised, lets the environment misbehave, and reports every trace that breaks a promise.
It found one defect class, fixed at four code sites, and it confirmed item 4.
The third pass fixed the fifth site and item 4.

### Promises to the User

Each promise is stated on the store and the local folders, not on a guard of the fix.

| # | Promise | Model invariant | Before this pass |
|---|---|---|---|
| P1 | A saved turn is never lost. Content that the store held as a full copy stays part of what the store holds. | `Inv_SavedTurnsKept` (new) | The model compared only the head's version and content id. |
| P2 | A turn starts only from saved content, or from nothing. It never starts from a partial folder or from an unsaved turn. | `Inv_TurnBaseSaved` (new), `Inv_HydrateOnlyCommitted` | The model did not say how the preamble chooses its base. |
| P3 | No write replaces the store's content with content that does not build on it. | `Inv_StoreNeverGoesBack` (new), `Inv_VersionedNeverReplaced` | Only a legacy upload over a versioned head was covered. |
| P4 | A clean, whole local folder is never deleted while the store holds neither its content nor a versioned chain. | `Inv_OnlyCopyNotDeleted` (new) | Not covered. |
| P5 | The store never holds a copy that was built from a partial folder. | `Inv_StoreNeverTorn` (new) | Not covered. |
| P6 | A turn is saved at most once. | `Inv_TurnSavedOnce` (new) | Not covered. |

To state them, the model now records three more facts.
For each content, it records the saved content that it builds on.
For each local folder, it records the hash in its snapshot marker and whether the folder is partial.

### What Each Transition Found

| Transition | What the model found | What was done |
|---|---|---|
| (a) An upload lands and its reply is lost | No promise breaks. After a lost reply of a versioned commit, the retry finds its own turn key in the store and restores that commit. After a lost reply of a legacy dehydrate, the local folder stays. | 4 pass cases and 3 witness cases. No code change. |
| (b) A crash after an upload landed, or after a local delete started | A crash before the marker, after the marker, or before the local delete breaks no promise. A crash inside a local delete leaves a partial folder: finding F1. | F1 is fixed at four sites. 4 pass cases and 3 witness cases. |
| (c) A hydrate that dies part-way | The hydrate deleted the old folder in place before it moved the new folder in. A stop inside that delete left a partial old folder that looked clean: finding F1. | F1 is fixed. The preamble's own discard has the same shape: finding F1b, fixed in the third pass. |
| (d) A stale probe | A versioned commit that lands between a legacy path's probe and its upload is replaced by that upload: finding F2, item 4 of the issue. | Modelled and reported in the second pass. Fixed in the third pass. |

### Finding F1: A Partial Folder That Looks Clean (Real Defect, Fixed)

Three files inside the session folder decide whether the preamble trusts it.
The turn sentinel says "a turn is in progress here".
The snapshot marker names the saved version and its hash.
`workspace.yaml` proves that the layout exists.
Every local delete was a recursive delete in place, which removes entries in an order that the code does not control.
If the delete stops part-way, the sentinel can be gone while the marker and `workspace.yaml` remain.
A delete stops part-way when the process dies, or when it fails because a late writer adds a file.

Session `s-317` is on Worker A, with turn 1 saved as version 1.

| Step | What happens | Store head | Worker A folder |
|---|---|---|---|
| Earlier | Worker A saves turn 1. | Version 1 (turn 1) | Turn 1, marker at version 1, no sentinel |
| 1 | Turn 2 starts on Worker A. The preamble starts warm and writes the sentinel. | Version 1 | Turn 1 and part of turn 2, marker, sentinel |
| 2 | Turn 2 loses its activity lock. Nothing is saved. | Version 1 | Unsaved turn 2, marker, sentinel |
| 3 | The retry's preamble sees the sentinel and hydrates version 1. The hydrate deletes the old folder first. The delete removes the sentinel and some files, then stops. | Version 1 | Part of unsaved turn 2, marker, `workspace.yaml`, no sentinel |
| 4 | The next attempt's preamble finds no sentinel, `workspace.yaml`, and a marker with the head's version and hash. It starts warm. | Version 1 | The partial folder, trusted |
| 5 | The turn runs on the partial folder and commits it. | Version 2, built on a partial folder | Marker at version 2 |

The user loses conversation history without an error, which breaks promises P1 and P2.
The model assumes that the Copilot runtime resumes the folder that it finds; this pass did not test that.

The rule of the fix: a delete or a replace of the session folder starts with one rename of the whole folder.
A rename either happens or does not, so no partial folder can stay under the session's name.

| Step | What happens with the fix | Store head | Worker A folder |
|---|---|---|---|
| 3 | **Changed:** the hydrate moves the old folder away with one rename, then moves the new folder in. A stop before the rename leaves the old folder whole, with its sentinel. A stop after it leaves no folder. | Version 1 | Whole and dirty, or absent |
| 4 | The next attempt's preamble sees the sentinel, or no folder, and hydrates version 1. | Version 1 | Turn 1, marker at version 1 |
| 5 | The turn runs on turn 1 and commits version 2. | Version 2, built on turn 1 | Marker at version 2 |

The same defect had four sites in the two files that this change may edit:

| Site | How the partial folder did harm | Regression test |
|---|---|---|
| `hydrateSnapshot`: delete of the old folder | The trace above. | `hydrateSnapshot: a failed replace of a dirty folder leaves nothing that the next turn trusts` |
| `sweepIdleSessions`: delete of a committed or blocked folder | The marker and `workspace.yaml` survive; the next turn starts warm on a folder without its conversation files. | `sweepIdleSessions: a failed delete of a committed folder leaves nothing that the next turn trusts` |
| `dehydrate`: delete after the upload | A clean, unmarked, partial folder stays; a later turn trusts it, or the sweep uploads it over the good legacy copy. | `dehydrate: a failed local delete after the upload leaves no partial folder under the session's name` |
| Legacy `hydrate`: extract in place | A partial copy of the blob stays with no sentinel; the same two outcomes. | `hydrate (legacy): an extract that stops part-way leaves no partial folder under the session's name` |

### Findings F1b and F2 (Real Defects, Fixed in the Third Pass)

The second pass left two findings open.
Finding F1b is the same partial folder at the preamble's own discard.
Finding F2 is item 4 of the issue: a legacy upload after a stale probe replaces a versioned commit.
"Third Pass: The Three Gaps" shows the repro and the fix of each.

### Design Limits

- The store wins over an unmarked local folder. If a turn on another worker starts a new versioned chain, a legacy conversation whose only copy is an unmarked local folder is lost.
- A commit cannot tell a legacy blob that appeared during its turn from the legacy blob that it started on. Both are version 0, so the commit replaces either.

Each limit has a witness case, and neither needs a hostile transition.

### What the Wider Model Still Leaves Out

| Left out | Why |
|---|---|
| The filesystem session store's own steps | It has the same contract on a local disk and no network outcomes. Since the third pass it uses the same local-folder rule, and its legacy write and check run under its lock. |
| Epoch chains above 0, more than one session, eviction timers | As in the first pass. |
| Whether the Copilot runtime resumes a partial folder | The model assumes that it does. |
| The sweep's candidate list after a restart | The model lets the sweep run at once. In the code, a turn must touch the session first. |

## Third Pass: The Three Gaps

The second pass left three gaps: finding F1b, finding F2 (item 4 of the issue), and a race in the sweep's reaper.
The third pass closes all three, in both session stores, and adds no flag, setting, tool or event.

| Gap | Rule of the fix | Where the rule lives |
|---|---|---|
| F1b: the preamble's discard leaves a partial folder | A folder that is being discarded first leaves its name by one rename. | One shared function, `discardLocalDir`, that every discard calls |
| F2: a legacy upload replaces a versioned commit | A legacy write carries the condition of the probe that allowed it. | `uploadLegacyTar` in the blob store; the CAS lock in the filesystem store |
| Reaper: a reaped temp root is put in place | The reaper takes a temp root by the same rename. The hydrate installs its temp root by one rename of the same folder entry. Exactly one of the two succeeds. | `discardLocalDir` in the reaper; `swapInSessionDir` in the hydrate |

### One Rule for a Discarded Folder

The second pass fixed finding F1 with one rename at four sites, in two copies of the same function.
The third pass keeps one copy, `discardLocalDir`, in the module that both stores share.

| Caller | What it discards |
|---|---|
| Turn preamble (store empty, folder not trusted) | The session folder. This is finding F1b. |
| Blob store and filesystem store: `dehydrate`, legacy `hydrate` | The session folder |
| Blob store and filesystem store: `hydrateSnapshot`, legacy `hydrate` (through `swapInSessionDir`) | The old session folder, before the new one is renamed into place |
| Idle sweep and drain sweep | The session folder |
| Session reset and epoch reset | The session folder |
| The sweep's reaper | A hydrate temp root older than one hour. This is the reaper gap. |

The filesystem store had the same in-place deletes and the same in-place legacy extract.
It now calls the same functions, so finding F1 is closed there too.

### Gap 1 (F1b): The Preamble's Own Discard

If the store is empty and the local folder is not trusted, the preamble deletes the folder and starts fresh.
That delete was a recursive delete in place.

| Step | What happens | Store head | Worker A folder |
|---|---|---|---|
| 1 | Turn 1 of a new session starts on Worker A and is stopped. Nothing is saved. | Empty | Unsaved turn 1, sentinel |
| 2 | The next turn's preamble finds the store empty and the folder dirty. It deletes the folder. The delete removes the sentinel, then stops. | Empty | Part of unsaved turn 1, `workspace.yaml`, no sentinel |
| 3 | The next attempt's preamble finds a clean folder and an empty store. It starts warm on the remainder. | Empty | The partial folder, trusted |
| 3b | Or the idle sweep finds the folder clean and unmarked, and its legacy checkpoint uploads the partial folder. | Legacy blob built from a partial folder | Unchanged |

The user's next turn runs on part of a turn that was never saved, which breaks promise P2.
In step 3b the store holds a copy of a partial folder, which breaks promise P5.

With the fix:

| Step | What happens with the fix | Store head | Worker A folder |
|---|---|---|---|
| 2 | **Changed:** the preamble moves the folder to a `.ps-evict-` name with one rename, then deletes it there. The delete stops part-way under that name. | Empty | Absent |
| 3 | The next attempt's preamble finds no folder and an empty store. It starts fresh. | Empty | A new folder |
| 3b | The idle sweep finds no folder under the session's name. It uploads nothing. A later sweep reaps the `.ps-evict-` leftover. | Empty | Absent |

### Gap 2 (F2, Item 4): A Legacy Upload After a Stale Probe

A legacy `checkpoint` or `dehydrate` probes the head, archives the folder, then uploads.
The upload had no condition.

| Step | What happens | Store head | Worker A folder |
|---|---|---|---|
| Earlier | Worker A holds a clean, unmarked copy of a legacy session. Worker B runs turn 1 on the legacy blob. | Legacy blob, ETag `e1` | Legacy copy |
| 1 | Worker A's idle sweep probes the head, sees the legacy blob, and enters the legacy dehydrate. | Legacy blob, `e1` | Legacy copy |
| 2 | The dehydrate's checkpoint probes the head again and sees the legacy blob. It starts to archive the folder. | Legacy blob, `e1` | Legacy copy |
| 3 | Worker B commits turn 1 as version 1. | Version 1 (turn 1), `e2` | Legacy copy |
| 4 | Worker A's checkpoint uploads its archive. The upload has no condition. | Legacy blob; turn 1 is gone | Legacy copy |

The user loses turn 1 without an error, which breaks promises P1 and P3.

With the fix, the upload carries the condition of its probe.
A probe that saw a blob gives `If-Match` on that blob's ETag.
A probe that saw no blob gives `If-None-Match: *`.
A versioned commit uses the same rule, from the same function.

| Step | What happens with the fix | Store head | Worker A folder |
|---|---|---|---|
| 2 | The checkpoint's probe sees the legacy blob and keeps its ETag `e1`. | Legacy blob, `e1` | Legacy copy |
| 3 | Worker B commits turn 1 as version 1. | Version 1 (turn 1), `e2` | Legacy copy |
| 4 | **Changed:** Worker A's checkpoint uploads with `If-Match: e1`. The store answers HTTP 412. Nothing is written. | Version 1 (turn 1), `e2` | Legacy copy, kept |
| 5 | The checkpoint throws "stopped: the stored snapshot changed after it was probed". The dehydrate logs it and goes on to its own probe. | Version 1 | Legacy copy |
| 6 | That probe sees version 1. The dehydrate uploads nothing and releases the local files: the store wins. | Version 1 | Absent |

| Who gets the lost write | What it does next |
|---|---|
| The pre-dehydrate checkpoint | It logs the error. The dehydrate goes on and probes again. |
| The store's `dehydrate` | It throws. The eviction sweep logs "eviction sweep skipped" and keeps the folder. The next sweep probes again. |
| A later probe that sees a versioned head | It uploads nothing. A dehydrate or the sweep deletes the stale local copy. |
| A later probe that sees a legacy head | It uploads with that head's ETag. Two legacy writers stay last-writer-wins, as before. |

The filesystem store has no ETag.
Its legacy write now makes the check and the write under the CAS lock that its commit holds.
If the check finds a versioned snapshot there, the write throws the same error and keeps the local files.
The check reads the head file once.
If the store cannot read that file, the head is unknown: the legacy write throws and writes nothing.
Only a missing head file means "no snapshot".
The lock gives the legacy write the same exclusion as a versioned commit in that store, and the same limits.
One limit is open: another worker takes the lock over after 60 seconds, also from a holder that still runs.
"What the Fix Does Not Cover" gives the trace, and open decision OD-1 gives the two options.

### Gap 3: The Reaper Takes the Temp Root of a Running Hydrate

A hydrate extracts the archive into a temp root next to the session folder, then moves the result into place.
The eviction sweep deletes temp roots older than one hour, because a crashed hydrate leaves its root behind.
The sweep cannot tell a crashed hydrate from a slow one.

| Step | What happens | Temp root | Session folder |
|---|---|---|---|
| Earlier | Turn 1 is saved as version 1. Turn 2 started and was stopped. | None | Unsaved turn 2, sentinel |
| 1 | The retry's preamble hydrates version 1. The extract starts and runs for more than one hour. | Part of version 1 | Unsaved turn 2, sentinel |
| 2 | The sweep's reaper deletes inside the temp root. The delete removes `events.jsonl`, then stops because the extract adds files. | Version 1 without `events.jsonl` | Unsaved turn 2, sentinel |
| 3 | The extract ends. The hydrate moves the damaged folder into place, writes the marker, and clears the sentinel. | Old folder | Version 1 without `events.jsonl`, marker at version 1, no sentinel |
| 4 | The turn runs on the damaged folder and commits it. | Gone | Marker at version 2 |

The user loses conversation history without an error, which breaks promises P1 and P2.

With the fix, the reaper and the hydrate each make one rename of the same folder entry.
The hydrate extracts the session files into the temp root itself, so the temp root is the new session folder.
It takes only this session's folder from the archive; an archive without that folder fails.
The reaper renames the temp root to a `.ps-evict-` name, then deletes it there.
The hydrate renames the temp root to the session's name.
Both renames act on one entry of one parent folder, so exactly one succeeds, also between two processes.

| Step | What happens with the fix | Temp root | Session folder |
|---|---|---|---|
| 2 | **Changed:** the reaper moves the temp root to a `.ps-evict-` name with one rename, then deletes it there. | No folder under the root's name | Unsaved turn 2, sentinel |
| 3 | The extract ends. The hydrate finds no root under the root's name. It throws "temp root was removed while the hydrate ran" and puts nothing in place. | None | Unsaved turn 2, sentinel |
| 4 | The activity fails and is retried. The retry's preamble hydrates version 1 into a new temp root and renames it into place. | Became the session folder | Turn 1, marker at version 1 |

The other order is safe too:

| Order | Result |
|---|---|
| The reaper's rename is first | The hydrate's rename finds no entry and fails. No folder is put in place. |
| The hydrate's rename is first | The reaper's rename finds no entry and does nothing. The session folder is whole. |

The first form of this fix was not enough, and the review of the third pass found it.
In that form the reaper renamed the temp root, and the hydrate renamed a folder inside the temp root.
Those are two different entries.
A rename finds the parent folder of its source first, and looks the source up afterwards.
A reaper in another process could move the root and delete files between those two points.
The hydrate's rename then still succeeded, on a damaged folder.
One rename of one entry in both has no such point.

The reap age stays at one hour.
A hydrate that runs for more than one hour now fails and is retried; it never puts a damaged folder in place.

### Model Changes of the Third Pass

| Change | In the model |
|---|---|
| Mode `pass2` | The second pass's code. Mode `fix` is now the third pass's code. |
| Gap 1 | `DiscardTear` cannot fire in mode `fix`. |
| Gap 2 | `LegacyProbe` records the condition. `LegacyStep` writes only if the condition holds; otherwise it reports the lost write and keeps the folder. |
| Gap 3 | New hostile kind `reap`. A slow hydrate is three steps: `HydrateBegin`, any steps of the other worker, `HydrateInstall`. `ReapRoot` may take the temp root in between. Before mode `fix` the install puts a partial folder in place. In mode `fix` the install fails; the old folder stays, or no folder stays. |
| Deliberate faults | `legacy-no-condition` and `reap-in-place` turn one guard off each. `torn-local-replace` now also covers the preamble's discard. |

No promise changed. Promise P2 now also says that a hydrate that reports success leaves a whole copy.
The five cases that failed on purpose in the second pass now pass in mode `fix`.
The same cases in mode `pass2` still fail, so the model can still show each defect.

### Open Decision

| ID | Open decision | Option A (recommended) | Option B |
|---|---|---|---|
| OD-1 | The filesystem store's lock can be taken from a live holder after 60 seconds. A stalled legacy write can then replace a versioned commit. | Accept this limit in this PR and file a follow-up. The blob store has no such lock: the storage service checks its condition. | Replace the lock in this PR with one that a live holder cannot lose, or fence the write. This also changes the store's versioned commit. |

## What the Fix Does Not Cover

| Remaining Case | Concrete Example | Status |
|---|---|---|
| A hydrate that runs longer than the reap age | A hydrate extracts for more than one hour. The reaper takes its temp root; the hydrate fails and is retried. | Safe, but that hydrate does not complete while its extract needs more than one hour. |
| Two legacy writers | Worker A and Worker B each upload a legacy copy of the same session. | Last writer wins, as before. Neither blob is versioned, so no promise names a winner. |
| Two processes that share one local session folder and run the same session at once | Process A installs version 1 while process B, which installed version 2, writes its marker by path. The folder then holds version 1 under a version 2 marker. | Older than this change, found by the review of the third pass. Each worker normally has its own folder. Proposed as a follow-up. |
| The filesystem store's lock (open decision OD-1) | Worker A's legacy write checks the head under the lock, then stalls for more than 60 seconds. Worker B takes the lock over and commits version 1. Worker A resumes and replaces version 1. | Open; review finding S2. Older than this change; the filesystem store only. That store's versioned commit has the same limit. |
| The filesystem store's two-rename legacy write | The process dies between the rename of the archive and the rename of its metadata. | Older than this change; the filesystem store only. Proposed as a follow-up. |
| A filesystem head file that names a version while its archive is missing | The head file says version 1 and the archive cannot be seen. The store's probe calls the head absent, and a legacy write goes on. | Older than this change. Proposed as a follow-up with OD-1. |
| A session reset during a legacy write or a hydrate | The reset deletes the stored snapshot. A legacy write that probed before the reset then writes pre-reset files. | Older than this change. A reset is not a versioned commit, so no promise of this change covers it. Proposed as a follow-up. |
| Two legacy operations of one session on one host | Both write their archive to the same temp file before the upload. | Older than this change. Proposed as a follow-up. |
| A worker of an older build that shares the folder | An older reaper still deletes inside a temp root in place. | Out of scope: the rule holds only between builds that have it. |
| Permanent storage outage (design limit) | Every probe fails forever. No commit and no legacy upload lands while storage is down; clean unmarked folders remain on disk. | Intentional fail-closed design limit; verified with `ss.outage-safe` and witness `wit.ss-outage-no-publish`. |
| Legacy-only folder during worker drain with failed probes (design limit) | A legacy folder has no blob copy or newer local files than an older legacy blob. Its drain probe fails during `gracefulShutdown`, and the pod exits with ephemeral disk. | Intentional fail-closed trade-off to protect versioned snapshots; verified with witness `wit.ss-drain-legacy-lost` and control `ss.drain-survives-exit`. |
| Non-snapshot 404 checks in `SessionBlobStore` | `statArtifact` and `getSnapshotSizeBytes` still treat HTTP 404 broadly. | Out of scope; those paths are read-only and cannot overwrite committed snapshots. |
| Multi-epoch chains, multi-session interference, and wall-clock eviction timers | Epoch `>= 1` blobs use separate keys (`<id>.e<n>.tar.br`), and idle eviction runs on `evictAfterMs`. | Outside `SnapshotStore.tla` scope; epoch `>= 1` already throws before any legacy upload in `blob-store.ts`. |

## Rejected Alternatives

| Alternative | Why Rejected |
|---|---|
| Swallow probe error in `dehydrate`/`checkpoint` and return without uploading (PR `#499`) | Hides storage failures from callers (`SessionManager` retries and eviction accounting) and makes callers think dehydration succeeded. |
| Check only `error.code === "BlobNotFound"` (PR `#499`) | Real `@azure/storage-blob` `RestError` objects place the service error code in `error.details.errorCode`, while `error.code` may be `"RestError"` or absent. Checking `error?.details?.errorCode \|\| error?.code` matches `isArtifactCreateConflict`. |
| Raise the reap age above one hour | It narrows the reaper race and does not remove it. |
| Keep a list of the temp roots that live hydrates own, and make the reaper skip them | It is new shared state, and it does not cover a second process that shares the folder. The rename is safe for both. |
| Fix the preamble's discard with its own rename | It would be a fifth copy of the rule. One shared function gives one rule. |
| Retry inside the store when a legacy write loses its condition | The callers already probe again on their next attempt. A loop in the store would hide the lost write. |
| Give the filesystem store an ETag for legacy writes | Its CAS lock already puts the check and the write in one locked step. The lock's own limit is open decision OD-1. |
| Keep `probeSnapshot(...).catch(() => null)` in `sweepIdleSessions` and rely only on `blob-store.ts` | Still disconnects warm handles, releases workspaces, triggers redundant failing `checkpoint` and `dehydrate` probes, and fails open on custom stores without the blob fence. |
| Probe before checking `_legacyPublishBlocker` in `sweepIdleSessions` | Holds dirty or cut first-turn folders, warm handles, workspaces, and background shells during a storage outage even though both branches delete them without upload. Checking `_legacyPublishBlocker` first preserves `#376` and `#382` reclaim behavior. |
| Change `sweepIdleSessions` return type to `{ reclaimed, skipped }` | Breaks existing callers and tests expecting `Promise<number>`. A private counter, `evictionProbeSkips`, keeps the return type. Only tests read it. |
| Fold storage probe modeling into `RuntimeLoss.tla` or `TurnCommit.tla` | Explodes existing model state spaces and violates the directed-model architecture of `docs/formal/session-orchestration/`. |

## Compatibility and Risks

| Surface | Compatibility |
|---|---|
| SDK exports, `sweepIdleSessions` return type, event shapes, blob keys, metadata | Unchanged. The skip counter is a private field, with no public accessor. |
| Live Azure Storage Blob and test fakes | Live Azure returns 404 with `details.errorCode: "BlobNotFound"`; fakes without `getProperties` throw `TypeError` (updated in PR `#499`). |
| Outage and drain behavior | Clean unmarked folders wait on disk; marked and blocked dirty/cut folders still reclaim locally without probing. |

- Public SDK exports, method signatures, `sweepIdleSessions` return type (`Promise<number>`), event types, blob naming, and stored metadata formats stay unchanged.
- `SessionManager` gains no public member. The skip counter `evictionProbeSkips` is private.
- Live Azure Storage Blob returns HTTP 404 with `details.errorCode: "BlobNotFound"` for missing blobs, so empty-store behavior is preserved.
- Any unit test fake `containerClient` that omits `getProperties` throws `TypeError` instead of falling through to legacy upload. All three such fakes in this repository were updated in PR `#499` under the owner relaxation below.
- During a storage outage, clean unmarked idle sessions remain on disk (with warm handles and workspaces untouched) until a later sweep succeeds. Marked folders and dirty or cut unmarked folders (`_legacyPublishBlocker`) still reclaim locally and release workspaces with zero storage probes.
- During `gracefulShutdown` (`sweepIdleSessions(1)`), a failed probe leaves a clean unmarked folder on disk. If disk is ephemeral and no up-to-date legacy blob exists, that local state is lost on exit.
- Re-checking `_drainKeepsCut` after the probe preserves cut-session protection when a drain starts mid-probe.
- Third pass: a legacy `checkpoint` or `dehydrate` can now throw "stopped: the stored snapshot changed after it was probed". Before, it replaced the snapshot.
- Third pass: a filesystem legacy `checkpoint` or `dehydrate` throws when the store's head file exists and cannot be read or parsed. Before, it wrote.
- Third pass: a hydrated session folder is the hydrate's temp root, renamed. Its mode is `0700`, as for a folder that the SDK creates, not the mode in the archive.
- Third pass: a hydrate of an archive that does not hold this session's folder throws. Before, the legacy `hydrate` reported success without a session folder.
- Third pass: the legacy upload passes `conditions` to `uploadFile`. A fake blob client that ignores `conditions` keeps its old behavior.
- Third pass: the filesystem store's legacy `hydrate` extracts into a temp root, as its `hydrateSnapshot` does. The folder under the session's name is whole or absent.
- Third pass: no flag, environment variable, config key, tool or event type is added.

## Rules Relaxed for This Change

| Rule | Why Needed | Exact Files and Edits | Approval |
|---|---|---|---|
| `existing-test-edit` (PR `#499`, already in base `waldemort/rule-relaxed-batch-2026-12`) | Three existing tests in `packages/sdk/test/local/blob-store.test.js` used fake blob clients without `getProperties`, which previously passed only because `dehydrate` swallowed `TypeError`. | `packages/sdk/test/local/blob-store.test.js` lines 31-51, 85-96, and 115-133: added `getProperties()` throwing `{ statusCode: 404, code: "BlobNotFound" }`. Zero assertions changed. | Approved by Affan Dar on 2026-12-11 (PST) for items 1 and 2 of `#317`. |
| `existing-test-edit` (this stacked PR, item 3) | Authorized only if an existing test pinned the old `sweepIdleSessions` fail-open probe behavior. None did, so zero existing tests are edited in this PR. | None in this PR (new regression tests only). | Approved by Affan Dar on 2026-12-12 (PST) in the Blackfinger session that started this run. |

## Source References

| Claim | Repository | Location | Commit |
|---|---|---|---|
| `dehydrate` fail-closed probe catch and legacy upload | `pilotswarm` | `packages/sdk/src/blob-store.ts:237-331` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| `checkpoint` fail-closed probe catch and legacy upload | `pilotswarm` | `packages/sdk/src/blob-store.ts:387-454` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| Epoch-0 blob name mapping and `isBlobNotFound` in `headSnapshot` | `pilotswarm` | `packages/sdk/src/blob-store.ts:601-603`, `packages/sdk/src/blob-store.ts:626-635`, `packages/sdk/src/blob-store.ts:1250-1253` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| Versioned CAS `commitSnapshot` (`ifMatch` / `ifNoneMatch`) | `pilotswarm` | `packages/sdk/src/blob-store.ts:642-766` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| `hydrateSnapshot` and legacy `hydrate` | `pilotswarm` | `packages/sdk/src/blob-store.ts:337-381`, `packages/sdk/src/blob-store.ts:768-814` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| `sweepIdleSessions` pre-probe blocker check and fail-closed probe skip | `pilotswarm` | `packages/sdk/src/session-manager.ts:2689-2795`, `packages/sdk/src/session-manager.ts:5176-5178` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| `_legacyPublishBlocker`, `dehydrate`, `_dehydrateUnlocked`, `checkpoint` | `pilotswarm` | `packages/sdk/src/session-manager.ts:4495-4764`, `packages/sdk/src/session-manager.ts:5130-5144` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| Idle and drain sweep callers in worker | `pilotswarm` | `packages/sdk/src/worker.ts:1363-1376`, `packages/sdk/src/worker.ts:1575-1585` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| Store-wins preamble and `SnapshotConflictError` unpublish handling | `pilotswarm` | `packages/sdk/src/session-lifecycle.ts:298-374`, `packages/sdk/src/session-lifecycle.ts:481-585` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| Existing fake blob clients updated in PR `#499` | `pilotswarm` | `packages/sdk/test/local/blob-store.test.js:31-51`, `packages/sdk/test/local/blob-store.test.js:85-96`, `packages/sdk/test/local/blob-store.test.js:115-133` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
| Second pass: rename-first local delete and folder swap | `pilotswarm` | `packages/sdk/src/blob-store.ts:156-190`, `packages/sdk/src/blob-store.ts:314`, `packages/sdk/src/blob-store.ts:378`, `packages/sdk/src/blob-store.ts:418`, `packages/sdk/src/blob-store.ts:430-440`, `packages/sdk/src/blob-store.ts:876` | `07da727c3287c3bf15081e71349c9a38c4f35eb8` |
| Second pass: the sweep's rename-first delete and the reaper of moved folders | `pilotswarm` | `packages/sdk/src/session-manager.ts:2912-2934`, `packages/sdk/src/session-manager.ts:3024`, `packages/sdk/src/session-manager.ts:3038`, `packages/sdk/src/session-manager.ts:3042`, `packages/sdk/src/session-manager.ts:3077` | `07da727c3287c3bf15081e71349c9a38c4f35eb8` |
| Finding F1 on the first pass's code: recursive deletes in place | `pilotswarm` | `packages/sdk/src/blob-store.ts:256`, `packages/sdk/src/blob-store.ts:316`, `packages/sdk/src/blob-store.ts:353-366`, `packages/sdk/src/blob-store.ts:791-792`, `packages/sdk/src/session-manager.ts:2764`, `packages/sdk/src/session-manager.ts:2777` | `368ceb3290284cc673707eea49ba6d91b7bbf0ae` |
| Finding F1b: the preamble's discard, and the trust rule | `pilotswarm` | `packages/sdk/src/session-lifecycle.ts:339`, `packages/sdk/src/session-lifecycle.ts:298`, `packages/sdk/src/session-lifecycle.ts:363-368` | `07da727c3287c3bf15081e71349c9a38c4f35eb8` |
| Finding F2: the probe and the unconditional upload of the legacy paths | `pilotswarm` | `packages/sdk/src/blob-store.ts:307`, `packages/sdk/src/blob-store.ts:362`, `packages/sdk/src/blob-store.ts:474`, `packages/sdk/src/blob-store.ts:509` | `07da727c3287c3bf15081e71349c9a38c4f35eb8` |
| Design limit: a legacy head counts as version 0 at commit | `pilotswarm` | `packages/sdk/src/blob-store.ts:765-774` | `07da727c3287c3bf15081e71349c9a38c4f35eb8` |
| Regression tests of the second pass | `pilotswarm` | `packages/sdk/test/local/snapshot-hostile-environment.test.js` | `07da727c3287c3bf15081e71349c9a38c4f35eb8` |
| Model binding of the second pass | `pilotswarm` | `docs/formal/session-orchestration/CORRESPONDENCE-07da727c-ss2.md` | `07da727c3287c3bf15081e71349c9a38c4f35eb8` |
| Third pass: the one discard rule, the install by one rename, the lost-write error | `pilotswarm` | `packages/sdk/src/session-store.ts:60-83`, `packages/sdk/src/session-store.ts:87-89`, `packages/sdk/src/session-store.ts:105-119`, `packages/sdk/src/session-store.ts:144-149` | `c7a887ef1b7f8ad15830c54da8050b5f1ce43d04` |
| Third pass: the extract of this session's folder only | `pilotswarm` | `packages/sdk/src/session-store.ts:578-601` | `c7a887ef1b7f8ad15830c54da8050b5f1ce43d04` |
| Third pass: the condition of a write and the conditional legacy upload | `pilotswarm` | `packages/sdk/src/blob-store.ts:485-487`, `packages/sdk/src/blob-store.ts:496-518`, `packages/sdk/src/blob-store.ts:310`, `packages/sdk/src/blob-store.ts:454` | `c7a887ef1b7f8ad15830c54da8050b5f1ce43d04` |
| Third pass: the filesystem store's check, its legacy write, and its lock | `pilotswarm` | `packages/sdk/src/session-store.ts:1011-1024`, `packages/sdk/src/session-store.ts:1083-1096`, `packages/sdk/src/session-store.ts:748-789` | `c7a887ef1b7f8ad15830c54da8050b5f1ce43d04` |
| Third pass: the preamble's discard | `pilotswarm` | `packages/sdk/src/session-lifecycle.ts:343` | `c7a887ef1b7f8ad15830c54da8050b5f1ce43d04` |
| Third pass: the sweep's reaper | `pilotswarm` | `packages/sdk/src/session-manager.ts:3035-3056` | `c7a887ef1b7f8ad15830c54da8050b5f1ce43d04` |
| Third pass: the hydrates that install a temp root | `pilotswarm` | `packages/sdk/src/blob-store.ts:378-385`, `packages/sdk/src/blob-store.ts:852-860`, `packages/sdk/src/session-store.ts:977-985`, `packages/sdk/src/session-store.ts:1118-1125` | `c7a887ef1b7f8ad15830c54da8050b5f1ce43d04` |
| Regression tests of the third pass | `pilotswarm` | `packages/sdk/test/local/snapshot-hostile-environment.test.js` | `c7a887ef1b7f8ad15830c54da8050b5f1ce43d04` |
| Model binding of the third pass | `pilotswarm` | `docs/formal/session-orchestration/CORRESPONDENCE-c7a887ef-ss3.md` | `c7a887ef1b7f8ad15830c54da8050b5f1ce43d04` |
