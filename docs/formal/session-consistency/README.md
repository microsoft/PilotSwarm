# Turn consistency: one TLA+ model of a session turn across its five copies of state

Issue 507 asks one question. Do the five copies of a session's state stay consistent when calls fail and workers die?
`TurnConsistency.tla` models the turns of one session from the code, step by step, with those failures.
TLC checks nine promises on it. A TLC pass is a bounded check, not a proof.
Issue 520 fixed findings F2 and F11 of this model, and the model is bound to that code now.
In this file "main" means the bound code: main at `e5785173` with issue 520's change.

| Item | Value |
|---|---|
| Code the model is bound to | `9c9f6f01`: issue 520's change on main `e5785173` (after PR 505 and PR 455; orchestration 1.0.87). Release 0.8.25 (`e72cfe00`) has the source files of `e5785173`. |
| The branch follows PR 526 (batch 3) | Section 12: what the merge changed under the model, and six cases that run with the switches of PR 526 on |
| Last full TLC run | 2026-12-13, 13:31 to 14:15 PST, on the merge with PR 526, TLC 2.19 (`tla2tools.jar` v1.7.4), `-workers 2 -Xmx2g` |
| Result | 217 cases: 217 of 217 as expected (69 pass, 148 expected violations), 0 timeouts. The 211 earlier cases end as in the run before: the same exit code, the same violated check, and the same state count for each pass. |
| Plain-English version | [TurnConsistency.plain.md](TurnConsistency.plain.md) |
| Promises, written first | [promises.md](promises.md) |
| Code map | [CORRESPONDENCE-9c9f6f01.md](CORRESPONDENCE-9c9f6f01.md) |
| Review log | [REVIEW.md](REVIEW.md) |

## 1. What the model covers

The model has one session, two workers, one Copilot runtime child per worker, one snapshot store and one CMS row.
The orchestration is reduced to four facts: the current prompt, the turn index, the holder of the activity lock, and the count of failed attempts.

| Copy of state | In the model | In the code |
|---|---|---|
| Runtime memory | `wm[w]`: the warm session, live or dead, and its content | `ManagedSession` and the Copilot runtime child |
| Worker disk | `d[w]`: the session folder, its marker and its turn sentinel | `<sessionStateDir>/<sessionId>`, `.ps-snapshot-version`, `.ps-turn-inprogress` |
| Snapshot store | `head`: a versioned commit, an old-format upload or nothing | `SessionBlobStore`, `FilesystemSessionStore` |
| CMS | `cms`, `stop`, `unp`, `rec`, `recp`: the row's state, active turn, turn high mark and attempt id; one Stop; the unpublished records and what the latest ones say | `sessions` row, `session_turn_controls`, `session_events` |
| Orchestration history | `oT`, `oIx`, `oG`, `oTry`, `hold`, `rep`, `oDead` | the durable session orchestration and the duroxide activity lock |

The code names an attempt's work by three numbers, and the model keeps them apart.

| Number | Meaning | When it changes |
|---|---|---|
| `t` | The user's prompt. The promises speak of this "turn". | The orchestration takes the next prompt. |
| `ix` | The activity's turn index. The CMS calls and the first-turn reset use it. | After every result that the orchestration hears, a returned error included. A thrown attempt and a redelivery keep it. |
| `g` | The generation of the snapshot key `<<t, g>>`. | After a returned error or a lost runtime. A thrown attempt and a redelivery keep the key. The lossy handoff after thrown lost runtimes sends a new key. |

| Part of a turn | Actions |
|---|---|
| Dispatch, retry and give-up | `Take`, `Ack`, `Thrown`, `FailedAttempt`, `TurnOver`, `OrchCms` |
| Preamble: probe, warm, restore, recovery, proof that nothing was saved | `Probe`, `ProofRead`, `Hyd`, `Rec`, `RestoreCrash` |
| Open the session: reuse, resume, first-turn discard and reset, fresh by design | `Open`, `OpenFail`, `DiscardFail` |
| Store recovery and lossy replay | `Recov`, `Lossy`, `LossyFail`, `FailWrite` |
| CMS before the run | `CmsRun`, `TStart` |
| Model run | `RunOk`, `RunErr`, `RunStop`, `RunCut`, `RunDead` |
| Save: writeback, commit, adoption, marker, record | `CutBeforeSave`, `Wb`, `Cas`, `Adopt`, `Cl`, `Unp` |
| Turn end and return | `TEnd`, `Ack` |
| Other writers of the row | `StopAdd`, `Delete`, `ClientReadRow`, `ClientReadStatus`, `ClientWrite` |
| Eviction sweep and legacy upload | `Sweep`, `SweepProbe`, `SweepUpload` |
| Failures | `LockLoss`, `ObserveCut`, `Crash`, `RtDie`, and the budget branches of each call |

| Failure budget | What the environment does |
|---|---|
| `BStore`, `BLost`, `BStale` | A store call fails (the delete of a first-turn discard too; on the code before issue 520, the delete of a reset). A write lands and its reply is lost. A probe answers with the head before the last write. |
| `BCms` | A CMS call fails after its retries, applied or not. A failed read of the preceding turn's record is no proof. A failed read of the row fails a first-turn discard. |
| `BLock` | The activity lock is lost while its attempt goes on. |
| `BCrash`, `DiskLoss` | A worker process dies between two steps. Its folder may be gone. |
| `BRt`, `BRefuse` | The runtime child dies, or the session's setup fails. The SDK refuses to resume a folder. |
| `BSweep`, `BStop`, `BErr`, `BDel`, `BRead` | A sweep runs. The user sends a Stop. The model run returns an error. The session is deleted. A client reads the row, later the status, and later still writes. |

The module header lists what is assumed and what is not modelled. Section 10 repeats the limits that matter most.

## 2. Files

| File | Purpose |
|---|---|
| `promises.md` | The nine promises, written before the fixes were read |
| `TurnConsistency.tla` | The model |
| `gen-cases.py` | The case table; it writes the three files below |
| `cases.json`, `cases.tsv`, `tlc-templates.json` | The cases and their TLC settings |
| `run-tlc.sh`, `check-packet.sh` | The runner and the packet check, as in `session-orchestration/` |
| `SHA256SUMS` | Checksums of the committed inputs |
| `CORRESPONDENCE-9c9f6f01.md` | Every action and guard, mapped to a code line |
| `check-annotations.py` | Compares the `// TLA+:` comments in the code with the correspondence file |
| `TurnConsistency.plain.md` | The model in plain English, action by action |
| `REVIEW.md` | The adversarial review rounds and the answer to each finding |

The `.cfg` files are not committed. `run-tlc.sh` generates them from `cases.json` and `tlc-templates.json`.
That is the rule of `docs/formal/.gitignore` for every packet.

## 3. How to run

```bash
cd docs/formal/session-consistency
./check-packet.sh                       # the case table and the checksums
export TLA_TOOLS=/path/to/dir/with/tla2tools.jar   # v1.7.4; run-tlc.sh checks its hash
TLC_CASE_SECONDS=2400 ./run-tlc.sh /tmp/turn-consistency-out
python3 check-annotations.py            # the code comments equal the correspondence file
python3 gen-cases.py                    # only after an edit of the case table
```

Each case writes `tlc.log` under the output folder. `executions.tsv` holds the exit code of each case.
Exit code 0 is a pass. Exit codes 12 and 13 are a violation. Exit code 124 is a timeout and never a pass.
The full run takes about 29 minutes with two TLC workers. 3 cases take more than one minute.

## 4. The promises and the configurations that check them

Each promise is one or more invariants or action properties. The model has 24 promise checks and `TypeOK`.
The table says which findings break each promise on main.

| Promise | Checks in the model | Broken on main by |
|---|---|---|
| P1 A saved turn stays, once | `Inv_SavedTurnKept`, `Inv_TurnOnce`, `Inv_TurnNotRunOnItself`, `Inv_RunSeesSavedTurns` | F1, F5, F6, F7, F18 |
| P2 The store never moves back | `Prop_HeadKeepsTurns`, `Prop_VersionGrows`, `Prop_NoLegacyOverVersioned` | F5, F16 |
| P3 No junk is stored or run on | `Inv_StoreClean`, `Inv_RunStartsClean`, `Inv_NoDeadWarmReuse` | F15 |
| P4 The row tells the truth | `Inv_CmsShowsRunningTurn`, `Inv_CmsQuietAtEnd`, `Inv_StopHitsItsPrompt` | F3, F4, F10, F10b, F10c, F14 |
| P5 A stale attempt changes nothing newer | `Inv_StaleLeavesNewerRow`, `Inv_StaleLeavesNewerHead`, `Inv_StoppedTurnNotSaved`, `Inv_NoStaleStopClose` | F1, F4, F7, F8 |
| P6 A warm start only on the saved snapshot, as the probe finds the store | `Inv_WarmOnlyOnHead`, `Inv_MemoryIsDir` | F6 |
| P7 An unsaved reply has a record | `Inv_UnsavedReplyRecorded` | F5, F9 |
| P8 A delete leaves nothing open | `Inv_DeleteClosesControls`, `Inv_DeletedRowQuiet` | F13 |
| P9 A final failure stays visible | `Inv_FailureStaysVisible` | F4d, F4e, F10, F10c |
| Progress: every prompt ends | `Prop_TurnsEnd` under `LiveSpec`, `Inv_OrchWriteLands` | F12 |

Before issue 520, findings F2 and F11 broke P1, P2, P5, P6 and P7 as well. The `old.520-` cases keep those violations on record.

One more check is not one of the nine promises: `Inv_NewSessionStartsFresh`, the reused-id check.
It reads a run that starts with constant `Reuse0`: the session id was used before, and the store holds what that earlier use saved.
A restarted system session keeps its id, and neither a delete nor a restart removes the stored snapshot.
The check says that no model run of the new session sees a turn of the earlier use.
The cases `tc.reuse`, `tc.reuse-legacy` and `find.f2-reused-id-stale-first-attempt` add it to their checks. Finding F17 breaks it.

Eight notes on what the checks mean:

- A delete of the stored snapshot is judged by P1, not by P2. P1 includes the conversation that was saved before the first modelled prompt.
- P6 looks at the moment of the probe. The store can move between the probe and the run; no check compares them at the run's start.
- P7 looks at the moment the orchestration hears the activity's result. The store must hold the turn then, or the reply's own attempt must have written a record. A snapshot that is lost after that moment and before the user reads the reply is not seen.
- P6 also flags a warm start on a marker with a saved version while nothing is stored. A saved error adds nothing to the conversation, so the contents alone would compare equal.
- `Inv_StaleLeavesNewerRow` also flags a stale failed writeback that replaces a newer writer's error text while the state stays `error`.
- `Inv_StoppedTurnNotSaved` forbids a completed run of a stopped turn in the store. The saved record of an error is not counted.
- `Prop_TurnsEnd` counts a session that the code fails on purpose as an end. That happens when the lossy replay cannot recreate the session and the orchestration's write of `failed` lands.
- The checks on the row at the end leave a failed orchestration out. `Inv_OrchWriteLands` reports that failure (finding F12).

### 4.1 Which configuration checks which promise

One configuration with every failure kind at once does not finish. The cases split the failures by what they break.
A `promise` case runs unmodified main. One case, `tc.sweep-probe-next`, turns a pending change on and says so.
Each case checks all 25 checks, or it leaves some out. A check is left out only when it is violated in that configuration.
Each left-out check has its own case with the same budget, named `<case>.breaks.<check>`, and that case records the violation.
The findings named beside a left-out check are examples of what breaks it. The log of the case is the evidence for that configuration.
The table is generated from `cases.json`.

| Case | Failures on main | Checks that pass | Left out: violated here (with examples of findings that break the check) |
|---|---|---|---|
| `tc.calm-new` | Head0 none | all 25 | none |
| `tc.calm-warm` | Warm0 | all 25 | none |
| `tc.store` | Warm0, BStore 2, BLost 1 | all 25 | none |
| `tc.store-new` | Head0 none, BStore 2, BLost 1 | all 25 | none |
| `tc.crash` | Warm0, BCrash 2, DiskLoss | all 25 | none |
| `tc.crash-new` | Head0 none, BCrash 2, DiskLoss, BStore 1 | all 25 | none |
| `tc.runtime` | Warm0, BRt 2, BCrash 1 | all 25 | none |
| `tc.runtime-handoff` | MaxTurn 1, Warm0, BRt 3 | all 25 | none |
| `tc.refuse` | Warm0, BRefuse 1, BCrash 1 | all 25 | none |
| `tc.sweep` | Warm0, BSweep 2, BCrash 1, BStore 2 | all 25 | none |
| `tc.stop` | Warm0, BStop 1, BErr 1 | all 25 | none |
| `tc.stop-new` | Head0 none, BStop 1, BErr 1, BRt 1 | all 25 | none |
| `tc.error` | BErr 2 | all 25 | none |
| `tc.delete` | BDel 1, BStop 1 | 24 of 25 | `Inv_DeletedRowQuiet` (for example by F13) |
| `tc.legacy` | Head0 legacy, BCrash 1, BStore 1 | all 25 | none |
| `tc.sweep-probe` | BCrash 1, BStore 3, BSweep 1 | all 25 | none |
| `tc.sweep-probe-next` | BCrash 1, BStore 3, BSweep 1, F317c | all 25 | none |
| `tc.all` | Warm0, DiskLoss, BStore 1, BLost 1, BCrash 1, BRt 1, BSweep 1, BStop 1, BErr 1, BDel 1 | 23 of 25 | `Inv_DeletedRowQuiet` (for example by F13); `Inv_StopHitsItsPrompt` (for example by F14) |
| `tc.all-new` | Head0 none, DiskLoss, BStore 1, BLost 1, BCrash 1, BRt 1, BStop 1, BErr 1, BDel 1 | 22 of 25 | `Inv_DeletedRowQuiet` (for example by F13); `Inv_StopHitsItsPrompt` (for example by F14); `Prop_HeadKeepsTurns` (for example by F5, F16) |
| `tc.cms-safe` | Warm0, BCms 2, BStop 1, BErr 1, BDel 1 | 21 of 25 | `Inv_CmsQuietAtEnd` (for example by F3, F4d); `Inv_StopHitsItsPrompt` (for example by F14); `Inv_DeletedRowQuiet` (for example by F13); `Inv_OrchWriteLands` (for example by F12) |
| `tc.stale-probe-safe` | Warm0, BStale 1, BStore 1 | 23 of 25 | `Inv_RunSeesSavedTurns` (for example by F6); `Inv_WarmOnlyOnHead` (for example by F6) |
| `tc.stale-attempt-safe` | BLock 2 | 19 of 25 | `Inv_TurnOnce` (for example by F1, F7); `Inv_TurnNotRunOnItself` (for example by F1, F7); `Inv_StaleLeavesNewerRow` (for example by F4); `Inv_StaleLeavesNewerHead` (for example by F1, F7); `Inv_CmsShowsRunningTurn` (for example by F4, F10b); `Inv_CmsQuietAtEnd` (for example by F3, F4d) |
| `tc.stale-attempt-new-safe` | Head0 none, BLock 1, BCrash 1 | 19 of 25 | `Inv_TurnOnce` (for example by F1, F7); `Inv_TurnNotRunOnItself` (for example by F1, F7); `Inv_StaleLeavesNewerRow` (for example by F4); `Inv_StaleLeavesNewerHead` (for example by F1, F7); `Inv_CmsShowsRunningTurn` (for example by F4, F10b); `Inv_CmsQuietAtEnd` (for example by F3, F4d) |
| `tc.stale-attempt-mixed` | Warm0, DiskLoss, BLock 1, BCrash 1, BStore 1, BRt 1, BSweep 1 | 18 of 25 | `Inv_TurnOnce` (for example by F1, F7); `Inv_TurnNotRunOnItself` (for example by F1, F7); `Inv_StaleLeavesNewerRow` (for example by F4); `Inv_StaleLeavesNewerHead` (for example by F1, F7); `Inv_CmsShowsRunningTurn` (for example by F4, F10b); `Inv_CmsQuietAtEnd` (for example by F3, F4d); `Inv_FailureStaysVisible` (for example by F4d, F10) |
| `tc.refuse-twice` | BRefuse 2, BStore 1, BRt 1 | all 25 | none |
| `tc.reuse` | BStop 1, BRt 1, BStore 1, Reuse0 | 24 of 25, and the reused-id check | `Inv_StopHitsItsPrompt` (for example by F14) |
| `tc.reuse-legacy` | Head0 legacy, BStop 1, BStore 1, Reuse0 | all 25, and the reused-id check | none |

A client read after a give-up breaks P4 and P9 on main in every configuration that has it. No `promise` case has one.
Section 5 shows it as F10, and `fix.f10-read-cond` passes all checks with the proposed fix.

What the split does not check:

- Two lost locks together with a crash, and a lost lock together with a failed CMS call, for the checks that both leave intact.
- A refused resume, a stale probe or a client read inside `tc.all`.
- A sweep on a new session beside other failures. It is finding F5, and `tc.all-new` has no sweep.
- Any budget above the value in the case. Section 10 lists the bounds.

### 4.2 Results of the last full run

A passing case explored its whole state space. For a violation the count stops at the counterexample.

| Case | Group | Failures and flags that differ from main | Expected | Result | Distinct states | Seconds | Verdict |
|---|---|---|---|---|---|---|---|
| `tc.calm-new` | promise | Head0 none | passes | passes | 63 | 1 | as expected |
| `tc.calm-warm` | promise | Warm0 | passes | passes | 64 | 1 | as expected |
| `tc.store` | promise | Warm0, BStore 2, BLost 1 | passes | passes | 1,957 | 2 | as expected |
| `tc.store-new` | promise | Head0 none, BStore 2, BLost 1 | passes | passes | 1,985 | 1 | as expected |
| `tc.crash` | promise | Warm0, BCrash 2, DiskLoss | passes | passes | 7,044 | 2 | as expected |
| `tc.crash-new` | promise | Head0 none, BCrash 2, DiskLoss, BStore 1 | passes | passes | 26,662 | 2 | as expected |
| `tc.runtime` | promise | Warm0, BRt 2, BCrash 1 | passes | passes | 85,717 | 4 | as expected |
| `tc.runtime-handoff` | promise | MaxTurn 1, Warm0, BRt 3 | passes | passes | 5,118 | 1 | as expected |
| `tc.refuse` | promise | Warm0, BRefuse 1, BCrash 1 | passes | passes | 1,775 | 2 | as expected |
| `tc.sweep` | promise | Warm0, BSweep 2, BCrash 1, BStore 2 | passes | passes | 39,505 | 2 | as expected |
| `tc.stop` | promise | Warm0, BStop 1, BErr 1 | passes | passes | 1,299 | 2 | as expected |
| `tc.stop-new` | promise | Head0 none, BStop 1, BErr 1, BRt 1 | passes | passes | 18,918 | 2 | as expected |
| `tc.error` | promise | BErr 2 | passes | passes | 515 | 1 | as expected |
| `tc.delete` | promise | BDel 1, BStop 1 | passes | passes | 1,368 | 2 | as expected |
| `tc.delete.breaks.deletedrowquiet` | left-out | BDel 1, BStop 1 | violation | violation of `Inv_DeletedRowQuiet` | 180 (to the counterexample) | 1 | as expected |
| `tc.legacy` | promise | Head0 legacy, BCrash 1, BStore 1 | passes | passes | 5,145 | 1 | as expected |
| `tc.sweep-probe` | promise | BCrash 1, BStore 3, BSweep 1 | passes | passes | 33,824 | 3 | as expected |
| `tc.sweep-probe-next` | promise | BCrash 1, BStore 3, BSweep 1, F317c | passes | passes | 33,591 | 2 | as expected |
| `tc.all` | promise | Warm0, DiskLoss, BStore 1, BLost 1, BCrash 1, BRt 1, BSweep 1, BStop 1, BErr 1, BDel 1 | passes | passes | 25,614,733 | 665 | as expected |
| `tc.all.breaks.deletedrowquiet` | left-out | Warm0, DiskLoss, BStore 1, BLost 1, BCrash 1, BRt 1, BSweep 1, BStop 1, BErr 1, BDel 1 | violation | violation of `Inv_DeletedRowQuiet` | 2,968 (to the counterexample) | 1 | as expected |
| `tc.all.breaks.stophitsitsprompt` | left-out | Warm0, DiskLoss, BStore 1, BLost 1, BCrash 1, BRt 1, BSweep 1, BStop 1, BErr 1, BDel 1 | violation | violation of `Inv_StopHitsItsPrompt` | 202,138 (to the counterexample) | 5 | as expected |
| `tc.all-new` | promise | Head0 none, DiskLoss, BStore 1, BLost 1, BCrash 1, BRt 1, BStop 1, BErr 1, BDel 1 | passes | passes | 10,796,819 | 252 | as expected |
| `tc.all-new.breaks.deletedrowquiet` | left-out | Head0 none, DiskLoss, BStore 1, BLost 1, BCrash 1, BRt 1, BStop 1, BErr 1, BDel 1 | violation | violation of `Inv_DeletedRowQuiet` | 666 (to the counterexample) | 2 | as expected |
| `tc.all-new.breaks.stophitsitsprompt` | left-out | Head0 none, DiskLoss, BStore 1, BLost 1, BCrash 1, BRt 1, BStop 1, BErr 1, BDel 1 | violation | violation of `Inv_StopHitsItsPrompt` | 75,827 (to the counterexample) | 3 | as expected |
| `tc.all-new.breaks.headkeepsturns` | left-out | Head0 none, DiskLoss, BStore 1, BLost 1, BCrash 1, BRt 1, BStop 1, BErr 1, BDel 1 | violation | violation of `Prop_HeadKeepsTurns` | 650,639 (to the counterexample) | 11 | as expected |
| `tc.cms-safe` | promise | Warm0, BCms 2, BStop 1, BErr 1, BDel 1 | passes | passes | 136,283 | 5 | as expected |
| `tc.cms-safe.breaks.cmsquietatend` | left-out | Warm0, BCms 2, BStop 1, BErr 1, BDel 1 | violation | violation of `Inv_CmsQuietAtEnd` | 23,005 (to the counterexample) | 2 | as expected |
| `tc.cms-safe.breaks.stophitsitsprompt` | left-out | Warm0, BCms 2, BStop 1, BErr 1, BDel 1 | violation | violation of `Inv_StopHitsItsPrompt` | 11,060 (to the counterexample) | 1 | as expected |
| `tc.cms-safe.breaks.deletedrowquiet` | left-out | Warm0, BCms 2, BStop 1, BErr 1, BDel 1 | violation | violation of `Inv_DeletedRowQuiet` | 102 (to the counterexample) | 1 | as expected |
| `tc.cms-safe.breaks.orchwritelands` | left-out | Warm0, BCms 2, BStop 1, BErr 1, BDel 1 | violation | violation of `Inv_OrchWriteLands` | 2,883 (to the counterexample) | 1 | as expected |
| `tc.stale-probe-safe` | promise | Warm0, BStale 1, BStore 1 | passes | passes | 921 | 2 | as expected |
| `tc.stale-probe-safe.breaks.runseessavedturns` | left-out | Warm0, BStale 1, BStore 1 | violation | violation of `Inv_RunSeesSavedTurns` | 387 (to the counterexample) | 1 | as expected |
| `tc.stale-probe-safe.breaks.warmonlyonhead` | left-out | Warm0, BStale 1, BStore 1 | violation | violation of `Inv_WarmOnlyOnHead` | 212 (to the counterexample) | 1 | as expected |
| `tc.stale-attempt-safe` | promise | BLock 2 | passes | passes | 102,313 | 4 | as expected |
| `tc.stale-attempt-safe.breaks.turnonce` | left-out | BLock 2 | violation | violation of `Inv_TurnOnce` | 4,759 (to the counterexample) | 2 | as expected |
| `tc.stale-attempt-safe.breaks.turnnotrunonitself` | left-out | BLock 2 | violation | violation of `Inv_TurnNotRunOnItself` | 2,208 (to the counterexample) | 1 | as expected |
| `tc.stale-attempt-safe.breaks.staleleavesnewerrow` | left-out | BLock 2 | violation | violation of `Inv_StaleLeavesNewerRow` | 899 (to the counterexample) | 1 | as expected |
| `tc.stale-attempt-safe.breaks.staleleavesnewerhead` | left-out | BLock 2 | violation | violation of `Inv_StaleLeavesNewerHead` | 6,158 (to the counterexample) | 1 | as expected |
| `tc.stale-attempt-safe.breaks.cmsshowsrunningturn` | left-out | BLock 2 | violation | violation of `Inv_CmsShowsRunningTurn` | 1,563 (to the counterexample) | 2 | as expected |
| `tc.stale-attempt-safe.breaks.cmsquietatend` | left-out | BLock 2 | violation | violation of `Inv_CmsQuietAtEnd` | 33,375 (to the counterexample) | 2 | as expected |
| `tc.stale-attempt-new-safe` | promise | Head0 none, BLock 1, BCrash 1 | passes | passes | 78,423 | 4 | as expected |
| `tc.stale-attempt-new-safe.breaks.turnonce` | left-out | Head0 none, BLock 1, BCrash 1 | violation | violation of `Inv_TurnOnce` | 50,774 (to the counterexample) | 2 | as expected |
| `tc.stale-attempt-new-safe.breaks.turnnotrunonitself` | left-out | Head0 none, BLock 1, BCrash 1 | violation | violation of `Inv_TurnNotRunOnItself` | 31,933 (to the counterexample) | 2 | as expected |
| `tc.stale-attempt-new-safe.breaks.staleleavesnewerrow` | left-out | Head0 none, BLock 1, BCrash 1 | violation | violation of `Inv_StaleLeavesNewerRow` | 1,076 (to the counterexample) | 1 | as expected |
| `tc.stale-attempt-new-safe.breaks.staleleavesnewerhead` | left-out | Head0 none, BLock 1, BCrash 1 | violation | violation of `Inv_StaleLeavesNewerHead` | 54,571 (to the counterexample) | 3 | as expected |
| `tc.stale-attempt-new-safe.breaks.cmsshowsrunningturn` | left-out | Head0 none, BLock 1, BCrash 1 | violation | violation of `Inv_CmsShowsRunningTurn` | 2,004 (to the counterexample) | 1 | as expected |
| `tc.stale-attempt-new-safe.breaks.cmsquietatend` | left-out | Head0 none, BLock 1, BCrash 1 | violation | violation of `Inv_CmsQuietAtEnd` | 42,642 (to the counterexample) | 3 | as expected |
| `tc.stale-attempt-mixed` | promise | Warm0, DiskLoss, BLock 1, BCrash 1, BStore 1, BRt 1, BSweep 1 | passes | passes | 14,475,439 | 400 | as expected |
| `tc.stale-attempt-mixed.breaks.turnonce` | left-out | Warm0, DiskLoss, BLock 1, BCrash 1, BStore 1, BRt 1, BSweep 1 | violation | violation of `Inv_TurnOnce` | 296,947 (to the counterexample) | 6 | as expected |
| `tc.stale-attempt-mixed.breaks.turnnotrunonitself` | left-out | Warm0, DiskLoss, BLock 1, BCrash 1, BStore 1, BRt 1, BSweep 1 | violation | violation of `Inv_TurnNotRunOnItself` | 106,636 (to the counterexample) | 4 | as expected |
| `tc.stale-attempt-mixed.breaks.staleleavesnewerrow` | left-out | Warm0, DiskLoss, BLock 1, BCrash 1, BStore 1, BRt 1, BSweep 1 | violation | violation of `Inv_StaleLeavesNewerRow` | 20,742 (to the counterexample) | 2 | as expected |
| `tc.stale-attempt-mixed.breaks.staleleavesnewerhead` | left-out | Warm0, DiskLoss, BLock 1, BCrash 1, BStore 1, BRt 1, BSweep 1 | violation | violation of `Inv_StaleLeavesNewerHead` | 304,294 (to the counterexample) | 7 | as expected |
| `tc.stale-attempt-mixed.breaks.cmsshowsrunningturn` | left-out | Warm0, DiskLoss, BLock 1, BCrash 1, BStore 1, BRt 1, BSweep 1 | violation | violation of `Inv_CmsShowsRunningTurn` | 64,858 (to the counterexample) | 3 | as expected |
| `tc.stale-attempt-mixed.breaks.cmsquietatend` | left-out | Warm0, DiskLoss, BLock 1, BCrash 1, BStore 1, BRt 1, BSweep 1 | violation | violation of `Inv_CmsQuietAtEnd` | 1,026,537 (to the counterexample) | 19 | as expected |
| `tc.stale-attempt-mixed.breaks.failurestaysvisible` | left-out | Warm0, DiskLoss, BLock 1, BCrash 1, BStore 1, BRt 1, BSweep 1 | violation | violation of `Inv_FailureStaysVisible` | 22,280 (to the counterexample) | 2 | as expected |
| `tc.live` | liveness | Warm0, BStore 1, BCrash 1, BRt 1, BRefuse 1 | passes | passes | 150,353 | 10 | as expected |
| `tc.live-lock` | liveness | BLock 1, BStop 1, BErr 1 | passes | passes | 307,910 | 26 | as expected |
| `find.f12-orch-write-fails` | finding | BCms 1, BErr 2 | violation | violation of the temporal property `Prop_TurnsEnd` | 2,987 (to the counterexample) | 1 | as expected |
| `find.f12-last-prompt` | finding | MaxTurn 1, BCms 1, BErr 2 | violation | violation of `Inv_OrchWriteLands` | 389 (to the counterexample) | 2 | as expected |
| `find.f1-turn-twice` | finding | MaxTurn 1, BLock 1 | violation | violation of `Inv_TurnOnce` | 1,167 (to the counterexample) | 1 | as expected |
| `fix.f1-hydrate-key` | fix | MaxTurn 1, BLock 1, Fix hydrate-key | passes | passes | 1,809 | 1 | as expected |
| `find.f2-first-turn-reset` | fixed | Head0 none, MaxTurn 1, BLock 1 | passes | passes | 1,931 | 1 | as expected |
| `old.520-f2-first-turn-reset` | known-bug | Head0 none, MaxTurn 1, BLock 1, F520a off, F520b off | violation | violation of `Inv_SavedTurnKept` | 632 (to the counterexample) | 1 | as expected |
| `find.f2-reply-without-record` | fixed | Head0 none, MaxTurn 1, BLock 1 | passes | passes | 1,931 | 2 | as expected |
| `old.520-f2-reply-without-record` | known-bug | Head0 none, MaxTurn 1, BLock 1, F520a off, F520b off | violation | violation of `Inv_UnsavedReplyRecorded` | 660 (to the counterexample) | 1 | as expected |
| `find.f3-state-stuck-running` | finding | MaxTurn 1, BCms 1 | violation | violation of `Inv_CmsQuietAtEnd` | 105 (to the counterexample) | 1 | as expected |
| `fix.f3-end-state` | fix | MaxTurn 1, BCms 2, Fix end-state | passes | passes | 285 | 1 | as expected |
| `find.f4-row-wrong-main` | finding | MaxTurn 1, BLock 1 | violation | violation of `Inv_CmsShowsRunningTurn` | 607 (to the counterexample) | 1 | as expected |
| `find.p5-stale-changes-newer-row` | finding | MaxTurn 1, BLock 1 | violation | violation of `Inv_StaleLeavesNewerRow` | 412 (to the counterexample) | 1 | as expected |
| `find.p5-stale-replaces-newer-head` | finding | MaxTurn 1, BLock 1 | violation | violation of `Inv_StaleLeavesNewerHead` | 1,349 (to the counterexample) | 1 | as expected |
| `find.f4a-late-turn-start` | finding | MaxTurn 1, BLock 1, Fix hydrate-key+fence-end+fence-run | violation | violation of `Inv_CmsShowsRunningTurn` | 615 (to the counterexample) | 1 | as expected |
| `find.f4b-late-turn-end` | finding | MaxTurn 1, BLock 1, BCms 1, Fix hydrate-key+fence-start+fence-run | violation | violation of `Inv_CmsShowsRunningTurn` | 3,707 (to the counterexample) | 2 | as expected |
| `find.f4b-late-stop-close` | finding | MaxTurn 1, BLock 1, BStop 1, BCms 1, Fix hydrate-key+fence-start+fence-run | violation | violation of `Inv_NoStaleStopClose` | 2,250 (to the counterexample) | 1 | as expected |
| `find.f4c-old-worker-retry` | finding | MaxTurn 1, BLock 1, OldB b, Fix hydrate-key+fence-start+fence-end+fence-run | violation | violation of `Inv_CmsShowsRunningTurn` | 697 (to the counterexample) | 1 | as expected |
| `find.f4d-late-running-update` | finding | MaxTurn 1, BLock 1, Fix hydrate-key+fence-start+fence-end | violation | violation of `Inv_CmsQuietAtEnd` | 909 (to the counterexample) | 1 | as expected |
| `fix.f4-fences` | fix | BLock 2, Fix hydrate-key+end-state+fence-start+fence-end+fence-run | passes | passes | 37,893 | 3 | as expected |
| `fix.f4-fences-stop-cms` | fix | MaxTurn 1, BLock 1, BCms 1, BStop 1, Fix hydrate-key+end-state+fence-start+fence-end+fence-run | passes | passes | 34,801 | 3 | as expected |
| `fix.all-new-session` | fix | Head0 none, BLock 1, BStop 1, Fix hydrate-key+end-state+fence-start+fence-end+fence-run | passes | passes | 23,132 | 3 | as expected |
| `find.f5-legacy-upload-race` | finding | Head0 legacy, MaxTurn 1, BCrash 1, BStore 1, BSweep 1 | violation | violation of `Prop_NoLegacyOverVersioned` | 1,496 (to the counterexample) | 1 | as expected |
| `find.f5-legacy-upload-rollback` | finding | Head0 legacy, MaxTurn 1, BCrash 1, BStore 1, BSweep 1 | violation | violation of `Inv_SavedTurnKept` | 1,674 (to the counterexample) | 1 | as expected |
| `fix.f5-cond-upload` | fix | Head0 legacy, MaxTurn 1, BCrash 1, BStore 1, BSweep 1, Fix cond-upload | passes | passes | 1,941 | 1 | as expected |
| `find.f5-new-session` | finding | Head0 none, MaxTurn 1, BRt 1, BSweep 1 | violation | violation of `Inv_SavedTurnKept` | 322 (to the counterexample) | 1 | as expected |
| `find.f5-new-session-legacy-over-versioned` | finding | Head0 none, MaxTurn 1, BRt 1, BSweep 1 | violation | violation of `Prop_NoLegacyOverVersioned` | 284 (to the counterexample) | 1 | as expected |
| `fix.f5-new-session-cond-upload` | fix | Head0 none, MaxTurn 1, BRt 1, BSweep 1, Fix cond-upload | passes | passes | 395 | 2 | as expected |
| `find.f6-stale-probe` | finding | Warm0, BStale 1 | violation | violation of `Inv_WarmOnlyOnHead` | 114 (to the counterexample) | 1 | as expected |
| `find.f6-misses-saved-turn` | finding | Warm0, BStale 1 | violation | violation of `Inv_RunSeesSavedTurns` | 141 (to the counterexample) | 1 | as expected |
| `find.f7-stale-commit-new-key` | finding | MaxTurn 1, BLock 1, BRt 1, Fix hydrate-key | violation | violation of `Inv_TurnOnce` | 20,254 (to the counterexample) | 2 | as expected |
| `find.f7-thrown-handoff` | finding | MaxTurn 1, BLock 1, BRt 3, Fix hydrate-key | violation | violation of `Path_NoThrownHandoffDuplicate` | 413,583 (to the counterexample) | 8 | as expected |
| `find.f8-stopped-turn-saved` | finding | MaxTurn 1, BLock 1, BStop 1, Fix hydrate-key | violation | violation of `Inv_StoppedTurnNotSaved` | 4,338 (to the counterexample) | 2 | as expected |
| `find.f8-stale-stop-close` | finding | MaxTurn 1, BLock 1, BStop 1, Fix hydrate-key+end-state+fence-start+fence-end+fence-run | violation | violation of `Inv_NoStaleStopClose` | 727 (to the counterexample) | 1 | as expected |
| `find.f8-holder-runs-past-stop` | finding | MaxTurn 1, BLock 1, BStop 1, Fix hydrate-key+end-state+fence-start+fence-end+fence-run | violation | violation of `Path_NoHolderRunsPastStop` | 3,549 (to the counterexample) | 1 | as expected |
| `find.f8-holder-runs-past-stop-main` | finding | MaxTurn 1, BLock 1, BStop 1 | violation | violation of `Path_NoHolderRunsPastStop` | 2,491 (to the counterexample) | 2 | as expected |
| `find.f4e-stale-after-giveup` | finding | MaxTurn 1, BLock 1, BStore 2, Fix hydrate-key+end-state+fence-start+fence-end+fence-run | violation | violation of `Inv_FailureStaysVisible` | 673 (to the counterexample) | 1 | as expected |
| `find.f4f-stale-failed-write` | finding | Head0 none, BStop 1, BCms 1, BLock 1, BRt 1, Fix hydrate-key+end-state+fence-start+fence-end+fence-run | violation | violation of `Inv_StaleLeavesNewerRow` | 16,852 (to the counterexample) | 2 | as expected |
| `find.f4e-stale-error-text` | finding | MaxTurn 1, BLock 1, BStore 2, BErr 1, Fix hydrate-key+end-state+fence-start+fence-end+fence-run | violation | violation of `Path_NoStaleErrorText` | 1,983 (to the counterexample) | 1 | as expected |
| `find.f9-unsaved-reply-no-record` | finding | MaxTurn 1, BLock 1, BRt 1, BCms 1, Fix hydrate-key | violation | violation of `Inv_UnsavedReplyRecorded` | 129,631 (to the counterexample) | 4 | as expected |
| `find.f10-as-filed` | finding | MaxTurn 1, BErr 2, BRead 1 | violation | violation of `Path_NoErrorResetToIdle` | 353 (to the counterexample) | 1 | as expected |
| `fix.f10-as-filed-with-466` | fix | MaxTurn 1, BErr 2, BRead 1, F466 | passes | passes | 473 | 1 | as expected |
| `find.f10-failure-hidden` | finding | MaxTurn 1, BErr 2, BRead 1 | violation | violation of `Inv_FailureStaysVisible` | 397 (to the counterexample) | 2 | as expected |
| `find.f10b-read-clears-running-turn` | finding | BErr 2, BRead 1 | violation | violation of `Inv_CmsShowsRunningTurn` | 1,285 (to the counterexample) | 1 | as expected |
| `find.f10b-after-466` | finding | BErr 2, BRead 1, F466 | violation | violation of `Inv_CmsShowsRunningTurn` | 1,410 (to the counterexample) | 1 | as expected |
| `find.f10c-read-race-after-466` | finding | MaxTurn 1, BErr 2, BRead 1, F466 | violation | violation of `Inv_FailureStaysVisible` | 461 (to the counterexample) | 1 | as expected |
| `fix.f10-read-cond` | fix | BErr 2, BRead 1, F466, Fix read-cond | passes | passes | 2,913 | 1 | as expected |
| `find.f11-lossy-replay-delete` | fixed | MaxTurn 1, BRefuse 2 | passes | passes | 85 | 1 | as expected |
| `old.520-f11-lossy-replay-delete` | known-bug | MaxTurn 1, BRefuse 2, F520a off, F520b off | violation | violation of `Inv_SavedTurnKept` | 25 (to the counterexample) | 1 | as expected |
| `find.f11-recovery-fails` | fixed | MaxTurn 1, BRefuse 1, BStore 1 | passes | passes | 239 | 1 | as expected |
| `old.520-f11-recovery-fails` | known-bug | MaxTurn 1, BRefuse 1, BStore 1, F520a off, F520b off | violation | violation of `Inv_SavedTurnKept` | 52 (to the counterexample) | 1 | as expected |
| `find.f11-setup-fails` | fixed | MaxTurn 1, BRefuse 1, BRt 1 | passes | passes | 533 | 1 | as expected |
| `old.520-f11-setup-fails` | known-bug | MaxTurn 1, BRefuse 1, BRt 1, F520a off, F520b off | violation | violation of `Inv_SavedTurnKept` | 50 (to the counterexample) | 1 | as expected |
| `find.f11-next-turn-blind` | fixed | BRefuse 2 | passes | passes | 295 | 1 | as expected |
| `old.520-f11-next-turn-blind` | known-bug | BRefuse 2, F520a off, F520b off | violation | violation of `Inv_RunSeesSavedTurns` | 39 (to the counterexample) | 1 | as expected |
| `find.f11-failed-delete-moves-back` | fixed | MaxTurn 1, BRefuse 2, BStore 1 | passes | passes | 379 | 1 | as expected |
| `old.520-f11-failed-delete-moves-back` | known-bug | MaxTurn 1, BRefuse 2, BStore 1, F520a off, F520b off | violation | violation of `Prop_HeadKeepsTurns` | 187 (to the counterexample) | 1 | as expected |
| `tc.refuse-twice` | promise | BRefuse 2, BStore 1, BRt 1 | passes | passes | 22,888 | 2 | as expected |
| `tc.reuse` | promise | BStop 1, BRt 1, BStore 1, Reuse0 | passes | passes | 26,868 | 2 | as expected |
| `tc.reuse.breaks.stophitsitsprompt` | left-out | BStop 1, BRt 1, BStore 1, Reuse0 | violation | violation of `Inv_StopHitsItsPrompt` | 2,545 (to the counterexample) | 1 | as expected |
| `tc.reuse-legacy` | promise | Head0 legacy, BStop 1, BStore 1, Reuse0 | passes | passes | 1,856 | 2 | as expected |
| `find.f2-reused-id-stale-first-attempt` | fixed | MaxTurn 1, BLock 1, Reuse0 | passes | passes | 6,979 | 1 | as expected |
| `old.520-f2-reused-id-stale-first-attempt` | known-bug | MaxTurn 1, BLock 1, Reuse0, F520a off, F520b off | violation | violation of `Inv_SavedTurnKept` | 1,575 (to the counterexample) | 1 | as expected |
| `find.f11-stale-lossy-delete` | fixed | Head0 none, BStop 1, BLock 1, BCms 1, Fix hydrate-key | passes | passes | 496,964 | 11 | as expected |
| `old.520-guard-only-stale-lossy-delete` | known-bug | Head0 none, BStop 1, BLock 1, BCms 1, Fix hydrate-key, F520b off | violation | violation of `Path_NoStaleLossyDelete` | 255,833 (to the counterexample) | 6 | as expected |
| `old.520-reset-only-next-turn-blind` | known-bug | BRefuse 2, F520a off | violation | violation of `Inv_RunSeesSavedTurns` | 36 (to the counterexample) | 1 | as expected |
| `old.520-reset-only-moves-back` | known-bug | MaxTurn 1, BRefuse 2, F520a off | violation | violation of `Prop_HeadKeepsTurns` | 53 (to the counterexample) | 1 | as expected |
| `find.f11-fatal-commit-moves-back` | fixed | MaxTurn 1, BRefuse 2, BStore 1, BRt 1 | passes | passes | 3,521 | 1 | as expected |
| `old.520-f11-fatal-commit-moves-back` | known-bug | MaxTurn 1, BRefuse 2, BStore 1, BRt 1, F520a off, F520b off | violation | violation of `Prop_Path_NoFatalOverSnapshot` | 251 (to the counterexample) | 2 | as expected |
| `fix.f1-hydrate-key-refuse` | fix | MaxTurn 1, BLock 1, BRefuse 1, Fix hydrate-key | passes | passes | 3,731 | 1 | as expected |
| `find.f13-deleted-row-active-turn` | finding | MaxTurn 1, BDel 1 | violation | violation of `Inv_DeletedRowQuiet` | 66 (to the counterexample) | 1 | as expected |
| `fix.f13-del-fence` | fix | BDel 1, BStop 1, Fix del-fence | passes | passes | 1,208 | 1 | as expected |
| `find.f14-stray-stop` | finding | BStore 2, BStop 1 | violation | violation of `Inv_StopHitsItsPrompt` | 1,167 (to the counterexample) | 1 | as expected |
| `fix.f14-giveup-index` | fix | BStore 2, BStop 1, Fix giveup-index | passes | passes | 3,728 | 2 | as expected |
| `fix.f14-giveup-index-new` | fix | Head0 none, BStore 2, BStop 1, Fix giveup-index | passes | passes | 3,542 | 1 | as expected |
| `find.f16-reopen-drops-unheard-turn` | finding | Head0 none, BStore 2, BLost 1 | violation | violation of `Prop_Path_NoUnheardTurnDropped` | 433 (to the counterexample) | 2 | as expected |
| `find.f16-before-520-reset-deleted` | finding | Head0 none, BStore 2, BLost 1, F520a off, F520b off | violation | violation of `Prop_Path_NoUnheardTurnDropped` | 459 (to the counterexample) | 1 | as expected |
| `find.f16-deleted-session-moves-back` | finding | Head0 none, BStore 2, BLost 1, BDel 1 | violation | violation of `Prop_HeadKeepsTurns` | 3,595 (to the counterexample) | 1 | as expected |
| `fix.f16-giveup-index` | fix | Head0 none, BStore 2, BLost 1, Fix giveup-index | passes | passes | 2,069 | 1 | as expected |
| `find.f17-leftover-folder-of-earlier-use` | finding | Reuse0, BCrash 1, BStop 1 | violation | violation of `Inv_NewSessionStartsFresh` | 2,532 (to the counterexample) | 2 | as expected |
| `find.f17-before-520` | finding | Reuse0, BCrash 1, BStop 1, F520a off, F520b off | violation | violation of `Inv_NewSessionStartsFresh` | 2,496 (to the counterexample) | 1 | as expected |
| `find.f18-stale-first-attempt-after-handoff` | finding | Head0 none, MaxTurn 1, BLock 1, BRt 3 | violation | violation of `Inv_SavedTurnKept` | 327,113 (to the counterexample) | 7 | as expected |
| `find.f18-before-520` | finding | Head0 none, MaxTurn 1, BLock 1, BRt 3, F520a off, F520b off | violation | violation of `Inv_SavedTurnKept` | 4,803 (to the counterexample) | 2 | as expected |
| `find.f15-partial-legacy-restore` | finding | Head0 none, BStop 1, BRt 1, BSweep 1, BCrash 1, BCms 1 | violation | violation of `Inv_RunStartsClean` | 405,702 (to the counterexample) | 8 | as expected |
| `find.f15-junk-stored` | finding | Head0 none, BStop 1, BRt 1, BSweep 1, BCrash 1, BCms 1 | violation | violation of `Inv_StoreClean` | 617,027 (to the counterexample) | 11 | as expected |
| `fix.f15-legacy-swap` | fix | Fix legacy-swap, Head0 none, BStop 1, BRt 1, BSweep 1, BCrash 1, BCms 1 | passes | passes | 1,046,323 | 18 | as expected |
| `old.317-overwrite` | known-bug | MaxTurn 1, BCrash 1, BStore 3, BSweep 1, F317a off, F317b off | violation | violation of `Prop_NoLegacyOverVersioned` | 617 (to the counterexample) | 1 | as expected |
| `old.317-rollback` | known-bug | MaxTurn 1, BCrash 1, BStore 3, BSweep 1, F317a off, F317b off | violation | violation of `Inv_SavedTurnKept` | 8,406 (to the counterexample) | 1 | as expected |
| `old.317-as-filed` | known-bug | Head0 none, MaxTurn 1, BStore 3, BSweep 1, F376 off, F317a off, F317b off | violation | violation of `Inv_NoBlindOverwrite` | 500 (to the counterexample) | 2 | as expected |
| `old.317-as-filed-with-505` | fix | Head0 none, MaxTurn 1, BStore 3, BSweep 1, F376 off | passes | passes | 573 | 1 | as expected |
| `old.317-404-absent` | known-bug | Warm0, BStore 1, F317b off | violation | violation of `Inv_WarmOnlyOnHead` | 360 (to the counterexample) | 1 | as expected |
| `old.386-late-writeback` | known-bug | MaxTurn 1, BLock 1, F386 off | violation | violation of `Inv_CmsShowsRunningTurn` | 571 (to the counterexample) | 1 | as expected |
| `old.329-torn-commit` | known-bug | MaxTurn 1, Warm0, BRt 1, F329 off | violation | violation of `Inv_StoreClean` | 85 (to the counterexample) | 1 | as expected |
| `old.329-dead-reuse` | known-bug | MaxTurn 1, Warm0, BRt 1, F329 off | violation | violation of `Inv_NoDeadWarmReuse` | 24 (to the counterexample) | 1 | as expected |
| `old.329-as-filed` | known-bug | MaxTurn 1, Warm0, BRt 1, F329 off | violation | violation of `Inv_NoTornThenReuse` | 152 (to the counterexample) | 1 | as expected |
| `old.175-open-controls` | known-bug | MaxTurn 1, BDel 1, BStop 1, F175 off | violation | violation of `Inv_DeleteClosesControls` | 93 (to the counterexample) | 1 | as expected |
| `fault.no-adopt` | fault | Fault no-adopt, MaxTurn 1, BCrash 1 | violation | violation of `Inv_TurnOnce` | 278 (to the counterexample) | 1 | as expected |
| `fault.no-adopt.breaks.turnnotrunonitself` | fault | Fault no-adopt, MaxTurn 1, BCrash 1 | violation | violation of `Inv_TurnNotRunOnItself` | 253 (to the counterexample) | 1 | as expected |
| `fault.no-adopt-others` | fault | Fault no-adopt, MaxTurn 1, BCrash 1 | passes | passes | 304 | 1 | as expected |
| `fault.no-cas` | fault | Fault no-cas, Warm0, BStale 1 | violation | violation of `Prop_HeadKeepsTurns` | 136 (to the counterexample) | 1 | as expected |
| `fault.no-cas.breaks.savedturnkept` | fault | Fault no-cas, Warm0, BStale 1 | violation | violation of `Inv_SavedTurnKept` | 136 (to the counterexample) | 1 | as expected |
| `fault.no-cas.breaks.runseessavedturns` | fault | Fault no-cas, Warm0, BStale 1 | violation | violation of `Inv_RunSeesSavedTurns` | 133 (to the counterexample) | 1 | as expected |
| `fault.no-cas.breaks.warmonlyonhead` | fault | Fault no-cas, Warm0, BStale 1 | violation | violation of `Inv_WarmOnlyOnHead` | 105 (to the counterexample) | 1 | as expected |
| `fault.no-cas-others` | fault | Fault no-cas, Warm0, BStale 1 | passes | passes | 138 | 1 | as expected |
| `fault.no-store-fence` | fault | Fault no-store-fence, MaxTurn 1, BCrash 1, BStore 2, BSweep 1 | violation | violation of `Prop_NoLegacyOverVersioned` | 264 (to the counterexample) | 1 | as expected |
| `fault.no-store-fence.breaks.savedturnkept` | fault | Fault no-store-fence, MaxTurn 1, BCrash 1, BStore 2, BSweep 1 | violation | violation of `Inv_SavedTurnKept` | 2,221 (to the counterexample) | 2 | as expected |
| `fault.no-store-fence.breaks.unsavedreplyrecorded` | fault | Fault no-store-fence, MaxTurn 1, BCrash 1, BStore 2, BSweep 1 | violation | violation of `Inv_UnsavedReplyRecorded` | 2,344 (to the counterexample) | 1 | as expected |
| `fault.no-store-fence.breaks.headkeepsturns` | fault | Fault no-store-fence, MaxTurn 1, BCrash 1, BStore 2, BSweep 1 | violation | violation of `Prop_HeadKeepsTurns` | 2,067 (to the counterexample) | 1 | as expected |
| `fault.no-store-fence-others` | fault | Fault no-store-fence, MaxTurn 1, BCrash 1, BStore 2, BSweep 1 | passes | passes | 2,628 | 2 | as expected |
| `fault.commit-stopped` | fault | Fault commit-stopped, MaxTurn 1, BStop 1 | violation | violation of `Inv_StoreClean` | 52 (to the counterexample) | 1 | as expected |
| `fault.commit-stopped-others` | fault | Fault commit-stopped, MaxTurn 1, BStop 1 | passes | passes | 74 | 1 | as expected |
| `fault.no-sentinel` | fault | Fault no-sentinel, Warm0, BStop 1 | violation | violation of `Inv_RunStartsClean` | 186 (to the counterexample) | 1 | as expected |
| `fault.no-sentinel.breaks.storeclean` | fault | Fault no-sentinel, Warm0, BStop 1 | violation | violation of `Inv_StoreClean` | 270 (to the counterexample) | 1 | as expected |
| `fault.no-sentinel.breaks.warmonlyonhead` | fault | Fault no-sentinel, Warm0, BStop 1 | violation | violation of `Inv_WarmOnlyOnHead` | 121 (to the counterexample) | 1 | as expected |
| `fault.no-sentinel-others` | fault | Fault no-sentinel, Warm0, BStop 1 | passes | passes | 289 | 1 | as expected |
| `fault.no-wb-fence` | fault | Fault no-wb-fence, BLock 1, Fix hydrate-key+end-state+fence-start+fence-end+fence-run | violation | violation of `Inv_CmsShowsRunningTurn` | 577 (to the counterexample) | 1 | as expected |
| `fault.no-wb-fence.breaks.staleleavesnewerrow` | fault | Fault no-wb-fence, BLock 1, Fix hydrate-key+end-state+fence-start+fence-end+fence-run | violation | violation of `Inv_StaleLeavesNewerRow` | 483 (to the counterexample) | 1 | as expected |
| `fault.no-wb-fence-others` | fault | Fault no-wb-fence, BLock 1, Fix hydrate-key+end-state+fence-start+fence-end+fence-run | passes | passes | 3,995 | 2 | as expected |
| `fault.warm-no-compare` | fault | Fault warm-no-compare, Warm0 | violation | violation of `Inv_WarmOnlyOnHead` | 55 (to the counterexample) | 1 | as expected |
| `fault.warm-no-compare.breaks.runseessavedturns` | fault | Fault warm-no-compare, Warm0 | violation | violation of `Inv_RunSeesSavedTurns` | 58 (to the counterexample) | 1 | as expected |
| `fault.warm-no-compare-others` | fault | Fault warm-no-compare, Warm0 | passes | passes | 63 | 1 | as expected |
| `fault.no-drop-on-hydrate` | fault | Fault no-drop-on-hydrate, Warm0 | violation | violation of `Inv_MemoryIsDir` | 59 (to the counterexample) | 1 | as expected |
| `fault.no-drop-on-hydrate.breaks.runseessavedturns` | fault | Fault no-drop-on-hydrate, Warm0 | violation | violation of `Inv_RunSeesSavedTurns` | 59 (to the counterexample) | 1 | as expected |
| `fault.no-drop-on-hydrate-others` | fault | Fault no-drop-on-hydrate, Warm0 | passes | passes | 64 | 1 | as expected |
| `fault.no-unpub-record` | fault | Fault no-unpub-record, Warm0, BStale 1 | violation | violation of `Inv_UnsavedReplyRecorded` | 67 (to the counterexample) | 1 | as expected |
| `fault.no-unpub-record.breaks.runseessavedturns` | fault | Fault no-unpub-record, Warm0, BStale 1 | violation | violation of `Inv_RunSeesSavedTurns` | 141 (to the counterexample) | 1 | as expected |
| `fault.no-unpub-record.breaks.warmonlyonhead` | fault | Fault no-unpub-record, Warm0, BStale 1 | violation | violation of `Inv_WarmOnlyOnHead` | 86 (to the counterexample) | 1 | as expected |
| `fault.no-unpub-record-others` | fault | Fault no-unpub-record, Warm0, BStale 1 | passes | passes | 146 | 1 | as expected |
| `fault.no-first-discard` | fault | Fault no-first-discard, Reuse0, BStop 1 | violation | violation of `Inv_NewSessionStartsFresh` | 175 (to the counterexample) | 1 | as expected |
| `fault.no-first-discard.breaks.headkeepsturns` | fault | Fault no-first-discard, Reuse0, BStop 1 | violation | violation of `Prop_HeadKeepsTurns` | 41 (to the counterexample) | 2 | as expected |
| `fault.no-first-discard-others` | fault | Fault no-first-discard, Reuse0, BStop 1 | passes | passes | 294 | 1 | as expected |
| `wit.stale-commit` | witness | MaxTurn 1, BLock 1 | violation | violation of `W_NoStaleCommit` | 177 (to the counterexample) | 1 | as expected |
| `wit.adoption` | witness | MaxTurn 1, BCrash 1 | violation | violation of `W_NoAdoption` | 171 (to the counterexample) | 1 | as expected |
| `wit.warm-turn` | witness | Warm0 | violation | violation of `W_NoWarmTurn` | 64 (to the counterexample) | 1 | as expected |
| `wit.legacy-head` | witness | MaxTurn 1, BCrash 1, BStore 3, BSweep 1, F317a off, F317b off | violation | violation of `W_NoLegacyHead` | 612 (to the counterexample) | 1 | as expected |
| `wit.give-up` | witness | MaxTurn 1, BErr 2 | violation | violation of `W_NoGiveUp` | 85 (to the counterexample) | 1 | as expected |
| `wit.stopped` | witness | MaxTurn 1, BStop 1 | violation | violation of `W_NoStoppedTurn` | 69 (to the counterexample) | 1 | as expected |
| `wit.unpublished-reply` | witness | MaxTurn 1, BLock 1, BRt 1 | violation | violation of `W_NoUnpublishedReply` | 23,360 (to the counterexample) | 2 | as expected |
| `wit.fenced-writeback` | witness | MaxTurn 1, BLock 1 | violation | violation of `W_NoFencedWriteback` | 594 (to the counterexample) | 1 | as expected |
| `wit.lossy-replay` | witness | Head0 none, BStop 1, BCms 1 | violation | violation of `W_NoLossyReplay` | 1,276 (to the counterexample) | 1 | as expected |
| `wit.open-fail` | witness | Head0 none, MaxTurn 1, BRt 1 | violation | violation of `W_NoOpenFail` | 9 (to the counterexample) | 1 | as expected |
| `wit.handoff` | witness | MaxTurn 1, Warm0, BRt 3 | violation | violation of `W_NoHandoff` | 1,086 (to the counterexample) | 1 | as expected |
| `wit.handoff-returned` | witness | MaxTurn 1, Warm0, BRt 3 | violation | violation of `W_NoReturnedHandoff` | 2,919 (to the counterexample) | 2 | as expected |
| `wit.handoff-thrown` | witness | MaxTurn 1, Warm0, BRt 3 | violation | violation of `W_NoThrownHandoff` | 2,137 (to the counterexample) | 1 | as expected |
| `wit.fatal` | witness | Head0 none, BStop 1, BCms 1, BRt 1 | violation | violation of `W_NoFatal` | 11,523 (to the counterexample) | 2 | as expected |
| `wit.orch-failure` | witness | MaxTurn 1, BCms 1, BErr 2 | violation | violation of `W_NoOrchFailure` | 427 (to the counterexample) | 1 | as expected |
| `wit.fatal-commit` | witness | Head0 none, BStop 1, BCms 1, BRt 1 | violation | violation of `W_NoFatalCommit` | 9,472 (to the counterexample) | 2 | as expected |
| `wit.recovery-adopts` | witness | MaxTurn 1, BLock 1, BRefuse 1, Fix hydrate-key | violation | violation of `W_NoRecoveryAdoption` | 1,006 (to the counterexample) | 1 | as expected |
| `wit.giveup-index-lossy-replay` | witness | Head0 none, BStore 2, Fix giveup-index | violation | violation of `W_NoLossyReplay` | 165 (to the counterexample) | 1 | as expected |
| `wit.520-first-turn-discards` | witness | MaxTurn 1, Reuse0 | violation | violation of `W_NoFirstDiscard` | 9 (to the counterexample) | 1 | as expected |
| `wit.520-guard-throws` | witness | MaxTurn 1, BRefuse 2 | violation | violation of `W_NoGuardThrow` | 22 (to the counterexample) | 1 | as expected |
| `wit.520-guard-gives-up` | witness | MaxTurn 1, BRefuse 3, BStore 1 | violation | violation of `W_NoGuardGiveUp` | 54 (to the counterexample) | 1 | as expected |
| `wit.520-reset-keeps` | witness | Head0 none, MaxTurn 1, BLock 1 | violation | violation of `W_NoResetKeeps` | 308 (to the counterexample) | 1 | as expected |
| `wit.520-lossy-keeps` | witness | Head0 none, BStop 1, BLock 1, BCms 1, Fix hydrate-key | violation | violation of `W_NoLossyKeeps` | 217,465 (to the counterexample) | 5 | as expected |
| `wit.fresh-by-design` | witness | Head0 none, BStop 1 | violation | violation of `W_NoFreshByDesign` | 162 (to the counterexample) | 1 | as expected |
| `on526.guard-gives-up-read` | merged | MaxTurn 1, BRefuse 3, BStore 1, BRead 1, F317c, F466, Fix cond-upload and legacy-swap | passes | passes | 507 | 1 | as expected |
| `on526.guard-gives-up-read.without-f466` | merged-twin | MaxTurn 1, BRefuse 3, BStore 1, BRead 1, F317c, Fix cond-upload and legacy-swap | violation | violation of `Inv_FailureStaysVisible` | 171 (to the counterexample) | 2 | as expected |
| `on526.reuse-sweep` | merged | BStop 1, BSweep 1, BStore 1, Reuse0, F317c, F466, Fix cond-upload and legacy-swap | passes | passes | 3,770 | 2 | as expected |
| `on526.reuse-upload` | merged | BRt 1, BSweep 1, Reuse0, F317c, F466, Fix cond-upload and legacy-swap | passes | passes | 1,872 | 2 | as expected |
| `on526.reuse-upload.without-cond-upload` | merged-twin | BRt 1, BSweep 1, Reuse0, F317c, F466, Fix legacy-swap | violation | violation of `Prop_HeadKeepsTurns` | 338 (to the counterexample) | 2 | as expected |
| `on526.reuse-upload-legacy` | merged | Head0 legacy, BRt 1, BSweep 1, Reuse0, F317c, F466, Fix cond-upload and legacy-swap | passes | passes | 1,850 | 2 | as expected |

Groups: `promise` is main under a failure budget. `fix` adds a proposed fix that is not in the code.
`fixed` is a finding that the code fixed since (issue 520). Its configuration passes. Its `old.520-` twin, a `known-bug` case with the fix's flags off, still shows the violation.
`finding` and `known-bug` expect a violation. `left-out` shows that a check which a promise case leaves out is violated there.
`fault` removes one protection on purpose. `witness` shows that a scenario is reachable. `liveness` checks progress under fairness on the code's own steps.
`merged` runs issue 520's checks with the four switches of PR 526 on (section 12). `merged-twin` turns one of them off again and expects the violation.
A `finding` case whose note says "(comparison)" turns other proposed fixes on, to remove other paths to the same check.
TLC stops at the first violation it finds, so a promise check alone does not prove which path a counterexample took.
Seven groups of cases therefore use a path check: a promise check narrowed to one path, named `Path_...` in the model.
For the other finding cases the note in `cases.json` says which variants the logs have shown.

| Path check | Narrows | Used by |
|---|---|---|
| `Path_NoThrownHandoffDuplicate` | `Inv_TurnOnce`: the second copy is under a key made by the handoff after thrown losses only | `find.f7-thrown-handoff` |
| `Path_NoStaleLossyDelete` | `Inv_StaleLeavesNewerHead`: the delete is the lossy replay's, by an attempt without the lock | `old.520-guard-only-stale-lossy-delete` (violated), `find.f11-stale-lossy-delete` (holds) |
| `Path_NoHolderRunsPastStop` | `Inv_NoStaleStopClose`: the lock holder then completes its run | `find.f8-holder-runs-past-stop`, `find.f8-holder-runs-past-stop-main` |
| `Path_NoStaleErrorText` | `Inv_StaleLeavesNewerRow`: the stale write replaces the give-up's error text | `find.f4e-stale-error-text` |
| `Prop_Path_NoUnheardTurnDropped` | `Prop_HeadKeepsTurns`: the turn that leaves the head is a given-up prompt's, by a delete or by a commit | `find.f16-reopen-drops-unheard-turn` (the first-turn discard), `find.f16-before-520-reset-deleted` (the reset) |
| `Prop_Path_NoFatalOverSnapshot` | `Prop_HeadKeepsTurns`: the writer is the commit of the replay's fatal error | `old.520-f11-fatal-commit-moves-back` (violated), `find.f11-fatal-commit-moves-back` (holds) |
| `Path_NoErrorResetToIdle` | `Inv_FailureStaysVisible`: both reads come after the give-up, and the write is `idle` | `find.f10-as-filed` |

## 5. Findings

A finding is a counterexample on main, or on main with the pending change sets. Issue 507 fixed none.
Issue 520 fixed F2 and F11. Their sections below describe the code before that fix, and the `old.520-` cases reproduce it.
The table gives the verdict after the code was read again. The traces follow.
Each step list gives one order of steps that reaches the violation. Each was taken from a TLC counterexample of this model.
TLC reports one counterexample for a case, and another run can report a different one.
It can use the other worker, put independent steps in another order, or let a failure of the same budget fall at another moment.
After the last run, the counterexample of every `finding` and `known-bug` case was read in its log and compared with its note.
F11 had the highest impact: the session lost its whole saved conversation. It needed no lost lock and no failed store call.
F5, F14, F15, F16 and F17 need no lost lock. F15 needs one failed CMS call.
F16, F17 and F18 were found when the model was moved to issue 520's code. Each is an older loss: its comparison case shows it on the code before issue 520.

| Id | Finding | Verdict | Severity | Needs | Regression test |
|---|---|---|---|---|---|
| F1 | A retry restores its own turn's commit and runs the turn again | Real defect | Medium | One lost lock and a narrow race | Yes, expected to fail |
| F2 | The first turn's reset deletes a snapshot that the same turn saved | Fixed by issue 520 | Medium | One lost lock on a new session's first turn | Yes, passes |
| F3 | A failed writeback leaves the row in state `running` after the turn ended | Real defect | Low | One failed CMS write, no stale attempt | Yes, expected to fail |
| F4a | A late turn start of a stale attempt takes the turn from the retry | Known limit of migration 0109, confirmed | Low | One lost lock | None: needs ordered attempt ids |
| F4b | A late turn end of a stale attempt clears the retry's turn or closes its Stop | Known limit of migration 0109, confirmed | Low | One lost lock and a failed writeback | None |
| F4c | A retry on a worker without the 0109 client is not fenced | Known limit of migration 0109, confirmed | Low | A rolling upgrade and a lost lock | None |
| F4d | A late pre-turn update of a stale attempt sets `running` after the turn ended | New, same class as F4 | Low | One lost lock | None |
| F4e | A stale attempt writes after the orchestration gave up: `running` over the error, or its own error text | New, same class as F4; no proposed fence closes it | Low | One lost lock, and retries that throw before they name themselves | None |
| F4f | A stale attempt's lossy replay fails and writes `failed` over the retry's row | New, same class as F4 | Low | One lost lock on a session that never saved a turn, and a lossy replay that cannot create the session | None |
| F5 | A legacy upload replaces a commit made after its probe | Real defect; residual of issue 317 | Medium | A clean folder with no marker, a sweep and a narrow race | None: the branch of issue 317 owns it |
| F6 | A stale probe answer lets a turn run warm on an older snapshot | Design limit | Low | A store with weak read consistency | None |
| F7 | A stale commit under the old key lands before a new-key retry | Design limit of store-wins | Low | A lost lock and a lost runtime (one returned loss, or four thrown losses in the code) | None |
| F8 | A stale attempt saves a turn that was reported stopped, or closes the Stop so that the retry runs to its end | Design limit of store-wins | Low | A lost lock and a Stop | None |
| F9 | The record of an unpublished snapshot is best effort | Design limit | Low | A superseded turn and a failed CMS write | None |
| F10 | A client read hides a final error: it writes `idle`, or on main `running` | Known, issue 466 | Low | Retries ran out, and a read | Issue 466 adds its own |
| F10b | The same read's write clears the next prompt's active turn | Real defect on main and with issue 466's change | Low | A read, then the next prompt, then the write | None |
| F10c | With issue 466's change, a read during a retry still hides the final failure | Real defect in the pending change | Low | A read while a retry runs; its write lands after the give-up | None |
| F11 | The lossy replay deletes an intact stored snapshot | Fixed by issue 520 | High impact, low likelihood | The SDK refuses a resume; then the recovery fails, the SDK refuses again, or the session's setup fails | Yes, passes |
| F12 | A failed CMS write of the orchestration fails the orchestration | Real defect | Low | A CMS outage that outlasts the critical retries | None |
| F13 | A turn start after the delete names an active turn on the deleted row | Real defect | Low | A delete while an attempt is before its turn start | None |
| F14 | The Stop of a prompt that gave up stops the next prompt | Real defect | Low | A Stop, then every attempt of the prompt throws | None |
| F15 | A half-extracted legacy restore is trusted by the next attempt | Real defect in the trust decision; a bad run also needs the SDK to accept the partial folder | Low | A failed CMS call, an old-format head that appears after the probe, and a crash inside the restore | None |
| F16 | A first-turn reopen drops what a given-up first prompt saved | Design limit; the same loss before and since issue 520 | Low | A first prompt whose commit lands with a lost reply and whose attempts then fail until the give-up; then the next prompt | None |
| F17 | A folder that a crashed restore left is trusted on a reused session id | Real defect in the trust decision; the same before and since issue 520 | Low | A reused session id; a worker dies inside the first turn's restore; the first turn saves nothing; the next turn runs on that worker | None |
| F18 | A stale first attempt deletes a turn that was saved under a new key at the same turn index | Real defect; narrower since issue 520 | Low | A lost lock before the first attempt's probe, then three thrown attempts of the first prompt, then a save | None |

The tests are in `packages/sdk/test/local/turn-consistency-findings.test.js`. Each of F1, F2, F3 and F11 has two tests.
The first test passes, before and after a fix. It shows that the code reaches the scenario at the layer that the test drives.
The second test states the promise. Its body is one assertion on what the store or the row held.
For F1 and F3 it is written with `it.fails`. For F2 and F11 it is an ordinary `it` since issue 520, and it passes.
Each scenario runs once in `beforeAll`, which also reads the store back and checks the preconditions.
An exception there fails the suite. It cannot make an `it.fails` test pass.
An `it.fails` test reports a pass while the promise is broken, so CI stays green.
A fix changes `it.fails` to `it`. No test is an end-to-end run of two workers.
Issue 520 added `packages/sdk/test/local/refused-resume-keeps-snapshot.test.js` for its three rules.

| Finding | Layer that the test drives | What is real | What is faked |
|---|---|---|---|
| F1 | Lifecycle preamble and commit | The filesystem store, the restore, the commit; the check reads the stored archive | The race is injected in the probe; no activity, no CMS |
| F2 | Session manager | The manager's open for turn index 0, its reset, the store | The Copilot SDK |
| F3 | The `runTurn` activity | The activity's order of CMS calls | The row: an activity fixture, no SQL |
| F11 | The `runTurn` activity | The activity's recovery and lossy replay, the manager's reset, the store | The manager's resume, which refuses; the SDK session writes no files |

The other findings have no test here. F4 and F5 need a design decision first. F6 to F9 are design limits.
F10 belongs to issue 466. F10b, F10c, F12, F13 and F14 need a live database. F15 needs an SDK that accepts a partial folder.
F16 is a design limit of the turn index. F17 needs a process death inside a restore. F18 needs a lost lock and a live handoff.
They are listed for the owner.

### F1. A retry restores its own turn's commit and runs the turn again

Case `find.f1-turn-twice`. One lost lock. The store holds version 1.

1. Worker a takes prompt 1 as attempt 1. It restores version 1 and runs the model. The run completes.
2. The activity lock of attempt 1 is lost. Attempt 1 goes on. It has not read its cancellation yet.
3. Worker b takes the same activity as attempt 2, with the same snapshot key and turn index.
4. Attempt 2 probes the store. The answer is version 1 under another key.
5. Attempt 1 commits version 2 under the turn's key.
6. Attempt 2 downloads the head. It is version 2, which already holds the turn.
7. Attempt 2 does not compare the restored key with its own key. It runs the model again on version 2.
8. Attempt 2 commits version 3. The stored conversation holds the turn twice.

Cause: only the probe's answer is compared with the turn's key. The download can return a newer head than the probe.
Proposed fix `hydrate-key`: after a restore, a restored commit under this turn's key takes the already-committed path.
The same hole is in the legacy hydrate of the open step and in the store recovery. `fix.all-new-session` covers them.
The window is the time between one HEAD request and one download.
A commit that the store applies after its sender died opens the same window without a live stale attempt. The model does not cover that.

### F2. The first turn's reset deletes a snapshot that the same turn saved

Fixed by issue 520. The steps are those of the code before it: case `old.520-f2-first-turn-reset`. A new session. One lost lock.

1. Worker a takes the first prompt as attempt 1, with turn index 0. Its probe finds nothing stored.
2. The activity lock of attempt 1 is lost before it opens the session.
3. Worker b takes the activity as attempt 2. It runs the model and commits version 1.
4. Attempt 1 goes on. It opens the session for turn index 0 and finds a stored snapshot.
5. The first-turn reset deletes the stored snapshot. It has no condition.
6. Attempt 2 returns. The orchestration records the turn as saved.

The delete can also come after step 6. The user has the reply. A later turn on another worker starts from an empty conversation.
No record says that the reply's memory is gone, so P7 breaks too (`old.520-f2-reply-without-record`).
The same reset run by the attempt that holds the lock deleted a stale attempt's commit. No reply depended on that commit.

The fix (mode flag `F520b`): an open as a first turn deletes nothing in the store. Step 5 no longer deletes.
Attempt 1 then runs the turn and commits. The store answers that the turn is already saved, and attempt 1 adopts version 1.
`find.f2-first-turn-reset` and `find.f2-reply-without-record` pass on the code. `wit.520-reset-keeps` shows that the open is reached.

The old delete had one wanted effect: it removed the snapshot that an earlier use of the session id left in the store.
A first turn therefore discards, before its open, the snapshot that its own preamble found. Three conditions hold then.

| Condition of the first-turn discard | In the model | Why |
|---|---|---|
| The found snapshot is not a commit of this turn's key | `Wants` | A snapshot under this turn's key is the turn's own save, by another attempt |
| The row shows no later turn, and the session is not deleted | `Current` | A stale first attempt can find a later turn's save. A later turn starts before it saves. |
| The store still holds exactly the found snapshot | `Discards` | Another attempt can save after the preamble. The delete is conditional on the version and the key, in one step. |

A failed read of the row, or a failed delete, fails the attempt (`DiscardFail`). The activity removes the folder first.
The lossy replay never discards: its attempt is not a first turn.
`tc.reuse` and `tc.reuse-legacy` check a reused session id under a Stop, a lost runtime and failed store calls.
`find.f2-reused-id-stale-first-attempt` is F2 on a reused id; its twin `old.520-f2-reused-id-stale-first-attempt` shows the old delete.
`fault.no-first-discard` removes the discard: the first turn is stopped, and the next turn runs on the earlier use's conversation.
`wit.520-first-turn-discards` shows that the discard is reached.

### F3. A failed writeback leaves the row in state `running`

Case `find.f3-state-stuck-running`. No stale attempt. One failed CMS write.

1. Worker a takes prompt 1. The pre-turn update writes state `running`. The turn start names the turn index as active.
2. The model run completes.
3. The writeback fails after its retry. It is best effort, so the turn goes on.
4. The commit publishes version 2.
5. The turn end clears the active turn. It does not write the state.
6. The activity returns a completed result. The orchestration writes no state for a completed turn.

The row says `running` with no active turn until the next turn's writeback. Lists that read the row show a running session.
Proposed fix `end-state`: the turn end also writes the state. Case `fix.f3-end-state` passes with it.

### F4. Writes of a stale attempt that migration 0109 does not fence

PR 503's design spec lists three cases that the attempt id fence does not cover. The model confirms each on main.
Section 8 gives the three traces. F4d is a fourth write of the same class: the pre-turn update.

1. Attempt 1 on worker a restores version 1 and opens the session. Its lock is lost before the pre-turn update.
2. Worker b runs attempt 2 to the end. Its writeback sets the row to `idle`.
3. Attempt 1 goes on. Its pre-turn update writes state `running`. That update has no fence.
4. Attempt 1's turn start is refused by the proposed fence, and the attempt ends. On main it ends when it reads its cancellation.

The row says `running` after the turn ended. Case `find.f4d-late-running-update`.
`find.f4-row-wrong-main` and `find.p5-stale-changes-newer` show P4 and P5 broken on unmodified main with one lost lock.
Proposed fixes `fence-start`, `fence-end` and `fence-run` refuse these writes. They need attempt ids that are ordered.
With them, `hydrate-key` and `end-state`, two lost locks break no promise on a saved session (`fix.f4-fences`).
With a Stop beside the lost lock, F8 remains (`fix.all-new-session`).
With a failed CMS call too, F8 and F12 remain (`fix.f4-fences-stop-cms`).

The fences know only attempts that named themselves. Two more writes pass them (F4e and F4f).

| Case | Every proposed fence is on | What the stale attempt writes |
|---|---|---|
| `find.f4e-stale-after-giveup` | The retries throw at the probe and name nothing; the orchestration gives up and writes `error` | Its pre-turn update writes `running` over that error (P9) |
| `find.f4e-stale-error-text` | The same give-up, while the stale attempt is in its model run | Its failed writeback keeps `error` and replaces the give-up's text with its own |
| `find.f4f-stale-failed-write` | One attempt goes into the lossy replay, which cannot recreate the session. Its write of `failed` has no fence and names no attempt | The stale attempt writes `failed` over the retry's state. Or the retry writes `failed`, and the stale attempt's pre-turn update replaces it with `running` |

### F5. A legacy upload replaces a commit made after its probe

The legacy upload probes the store and then writes with no condition. A commit can land between the two.
A worker's sweep starts that upload for a clean folder with no marker and no sentinel. Two paths leave such a folder.

Case `find.f5-new-session`. A new session. No lost lock, no crash, no failed store call.

1. Worker b takes the first prompt. It creates the session folder. A later step of the session's setup fails.
2. The activity throws before it writes the turn sentinel. The folder stays: clean, empty, no marker.
3. Worker a takes the retry. It creates its own session and runs the model.
4. Worker b's sweep finds its folder. Its probe finds nothing stored, so it starts a legacy upload.
5. The upload's own probe finds nothing stored.
6. Worker a commits version 1.
7. Worker b's upload writes its empty folder as an old-format head. Version 1 is gone.
8. Worker a returns. The orchestration records the turn as saved.

Case `find.f5-legacy-upload-race`. The store holds an old-format head.

1. Worker a restores the head. The process dies after the folder rename and before the marker write.
2. Worker a starts again and takes the turn again. Its probe fails, and the activity throws. The folder stays.
3. Worker a's sweep finds the folder. The head is not versioned, so the sweep starts a legacy upload.
4. The upload's own probe answers "not versioned".
5. Worker b commits version 1 on top of the old-format head.
6. The upload writes the folder as an old-format head. Version 1 is gone.

This is the residual of issue 317: probe, then an unconditional write. PR 505 closed the failed-probe paths.
The branch of issue 317 owns this race and models it in detail in `SnapshotStore.tla`.
Proposed fix `cond-upload`: the upload is conditional on the head that its probe saw.
Cases `fix.f5-cond-upload` and `fix.f5-new-session-cond-upload` pass with it.
The window is the time between the upload's probe and its write, which includes building the archive.

### F6. A stale probe answer lets a turn run warm on an older snapshot

Case `find.f6-stale-probe`. Worker a is warm on version 1. Worker b commits version 2.
The next turn's probe on worker a answers version 1, the head before the last write.
The marker equals that answer, so the turn runs warm on version 1. It does not see the saved turn (`find.f6-misses-saved-turn`).
Its commit then finds version 2 and stays unpublished. P6 and the last check of P1 break (`tc.stale-probe-safe`).
Azure Blob Storage reads are strongly consistent, so the code does not reach this there.

### F7. A stale commit under the old key lands before a new-key retry

Case `find.f7-stale-commit-new-key`. A lost lock and a lost runtime.

1. Attempt 1 on worker a completes the model run. Its lock is lost.
2. Attempt 2 on worker b loses its runtime during the run. It returns a transport loss.
3. The orchestration retries with a new snapshot key.
4. Attempt 1 commits version 2 under the old key.
5. Attempt 3 restores version 2 and runs the turn again. It commits version 3 with the turn twice.

The key check of F1 does not help, because the keys differ. Store-wins accepts this by design.
`find.f7-thrown-handoff` reaches the same end through thrown losses only. Its path check allows no returned loss and no failed setup.
Three attempts throw a lost runtime; the lossy handoff drops the kept key; the next attempt has a new key.
The stale commit under the old key lands before it, and the new-key attempt runs the turn again on top.
The model's limit is two attempts. The code's limit is three, so the code needs four thrown losses.

### F8. A stale attempt saves a turn that was reported stopped

Case `find.f8-stopped-turn-saved`. A lost lock and a Stop.

1. Attempt 1 on worker a completes the model run. Its lock is lost.
2. The user sends a Stop. The row names the turn as active, so the Stop is accepted.
3. Attempt 1 commits version 2 with the completed turn.
4. Attempt 2 on worker b starts the turn, finds the Stop and ends the turn as stopped.

The user sees a stopped turn. The stored conversation holds the completed turn. No proposed fix closes this.

`find.f8-stale-stop-close` is the other side. The stale attempt finishes the turn before any retry names itself.
Its turn end closes the Stop as "too late". That trace ends at the close, with every proposed fence on.
No fence in the row can refuse that turn end: the row knows no newer attempt yet.
`find.f8-holder-runs-past-stop` follows the same configuration to its end.

1. Attempt 1 restores version 1, and its lock is lost. It goes on: it names itself, starts the turn and completes the model run.
2. Another worker takes the turn as attempt 2. The user sends a Stop. The row still names the turn as active, so the Stop is accepted.
3. Attempt 2 restores version 1. Attempt 1 commits version 2, and its turn end closes the Stop as "too late".
4. Attempt 2 opens the session, names itself, starts the turn and completes the model run. It never sees the Stop.

The user pressed Stop, and the prompt ran to its end a second time.
`find.f8-holder-runs-past-stop-main` shows the end result on main, by another order.
There the Stop arrives while attempt 2 runs the model. The stale attempt's late turn start finds the Stop first.
The stale attempt ends itself as stopped, and its turn end closes the Stop. Attempt 2 completes its run.

### F9. The record of an unpublished snapshot is best effort

Case `find.f9-unsaved-reply-no-record`. A turn is superseded as in F7, and its reply is delivered.
The write of the `session.snapshot_unpublished` record fails after its retry. The reply has no record.

### F10. A client's read rewrites an error row

A client that reads a session whose row says `error` beside a running orchestration repairs the row.
It reads the row, reads the orchestration's status, and then sends an update with no condition.

Case `find.f10-as-filed`: issue 466 as filed, on main.

1. The model run fails until the orchestration gives up. The orchestration writes `error` to the row.
2. The orchestration parks and publishes status `idle`.
3. A client reads the row (`error`) and the status (`idle`). Its update writes `idle` and clears the error.

With issue 466's change the parked orchestration reports `error`, and the client writes nothing (`fix.f10-as-filed-with-466`).

Case `find.f10-failure-hidden`: P9 on main, when the client reads the row before the give-up.

1. An attempt returns an error. Its writeback writes `error`. A client reads the row.
2. The last retry fails too. The orchestration gives up. It publishes status `error`, writes `error` to the row, and parks.
3. The client reads the status. If it reads `error`, main makes it write `running`. If it reads `idle` after the park, it writes `idle`.
4. The client's update lands after the give-up's write. The row no longer says `error`, and nothing runs.

The logs of two runs showed one write each: `running` in one run, `idle` in the other.

Cases `find.f10b-read-clears-running-turn` (main) and `find.f10b-after-466` (with issue 466's change). No call fails.
The client's two reads fall at different moments. Both logs show the same order.

1. The first attempt returns an error. Its writeback writes `error`. A retry starts, and a client reads the row.
2. The retry completes. Its writeback writes `idle`, and the orchestration parks with status `idle`.
3. The client reads the status (`idle`) and decides to write `idle` for the error row that it read.
4. The next prompt starts. Its turn start names the new turn index as active.
5. The client's update lands. A state other than `running` clears the active turn.
6. The model runs while the row names no active turn. A Stop is refused.

Case `find.f10c-read-race-after-466`: issue 466's change is on.

1. An attempt returns an error. Its writeback writes `error`. A client reads the row.
2. An attempt is still dispatched. The client reads the status (`running`) and decides to write `running`.
3. The last retry fails. The orchestration gives up and writes `error`.
4. The client's update lands. The row says `running` with no error, and nothing runs.

Issue 466's change closes both orders of F10. It does not close F10b or F10c.
Proposed fix `read-cond`: the update applies only to the row version that the client read. `fix.f10-read-cond` passes.

### F11. The lossy replay deletes an intact stored snapshot

Fixed by issue 520. The steps are those of the code before it: case `old.520-f11-lossy-replay-delete`. A saved session. No lost lock and no failed store call.

1. Worker b takes a prompt. It restores version 1, which holds the saved conversation.
2. The Copilot SDK refuses to resume the session from the folder ("Session not found").
3. The activity tries the store. It restores version 1 again and resumes again.
4. The SDK refuses again. The activity's `catch` reads that as "not recovered".
5. The activity starts the lossy replay. It opens the session as a first turn, with turn index 0.
6. The first-turn reset finds a stored snapshot and deletes it.
7. The turn runs on an empty conversation and commits it as version 2.

The user lost every earlier turn. The reply to this prompt was written without them (`old.520-f11-next-turn-blind`).
A comment in the activity said that the replay's delete is safe because nothing is stored. No path checked that.

| Case (the code before issue 520) | Way into the lossy replay | What breaks |
|---|---|---|
| `old.520-f11-lossy-replay-delete` | Two refused resumes | P1: the snapshot is deleted |
| `old.520-f11-recovery-fails` | One refusal, then the recovery's probe or download fails | P1 |
| `old.520-f11-setup-fails` | One refusal, then the second open fails for another reason | P1 |
| `old.520-f11-failed-delete-moves-back` | Two refusals, and the reset's delete fails; the code drops that error | P2: the old snapshot is replaced by a higher version that holds less |
| `old.520-f11-fatal-commit-moves-back` | Two refusals, the reset's delete fails, and the replay's own session creation fails after the SDK made the folder | P2: the activity's common end commits the fatal error as version 2 over the intact version 1 |

After a failed creation the activity writes state `failed` (best effort) and returns a fatal error (`LossyFail`, `FailWrite`).
The orchestration then writes `failed` itself and ends on purpose. Either write can fail; the second one fails the orchestration (F12).
If the commit of the fatal error throws a store error, the orchestration hears an ordinary failure and retries the prompt.

The fix has two rules for the replay, and the code has both. A third rule, the first-turn discard, is in the section of F2.

| Rule | Mode flag | What it does | Alone it is not enough |
|---|---|---|---|
| The guard | `F520a` | The replay starts only after the recovery's probe answered "nothing stored". A failed recovery and a failed second open fail the attempt, and the orchestration retries it under the same key. | `old.520-guard-only-stale-lossy-delete`: beside a lost lock, a stale attempt's replay deletes the snapshot that the retry saved |
| The reset | `F520b` | An open as a first turn, the replay's included, deletes nothing in the store. Only a real first turn discards, with conditions (section F2). | `old.520-reset-only-next-turn-blind`, `old.520-reset-only-moves-back`: the replay still runs on an empty conversation, and its commit replaces the snapshot with a version that holds less |

The lost-lock case of the first row: the second prompt of a session that never saved a turn loses its lock.
It has no proof that nothing was saved: the first turn's record was not written, or its read fails.
With no proof it goes to the store recovery, which finds nothing stored, so the guard lets it pass.
The retry saves the turn. The stale attempt's lossy replay then opens the session as a first turn.
With the reset rule that open keeps the retry's snapshot (`find.f11-stale-lossy-delete`, `wit.520-lossy-keeps`).
The replay's attempt has a later turn index, so it never runs the first-turn discard.

With both rules every `find.f11-` case passes. `tc.refuse-twice` passes all 25 checks with two refusals, a failed store call and a failed setup.
`wit.520-guard-throws` shows that the guard fails an attempt. `wit.520-guard-gives-up` shows the end when the SDK refuses every attempt.
There the orchestration gives up after its limit and writes `error`, and the store holds the whole saved conversation.
The lossy replay and its fatal failure are still reachable where nothing is stored (`wit.lossy-replay`, `wit.fatal`, `wit.fatal-commit`).
There the activity still writes state `failed` and returns a fatal error, as described above.

### F12. A failed CMS write of the orchestration fails the orchestration

Case `find.f12-orch-write-fails`. One failed CMS call.

1. The model run fails until the orchestration gives up.
2. The orchestration writes state `error` through its own activity. That activity retries as a critical write.
3. The CMS stays unreachable. The activity throws.
4. The orchestration does not catch it, and it fails. No later prompt of this session runs.

The same holds for the `idle` write after a stopped turn. A client's read then shows the session as failed.
The checks on the row at the end leave this state out. `Prop_TurnsEnd` reports it when a later prompt is waiting.
`Inv_OrchWriteLands` reports it for every prompt, the last one included (`find.f12-last-prompt`).

### F13. A turn start after the delete names an active turn on the deleted row

Case `find.f13-deleted-row-active-turn`.

1. Worker b takes a prompt and restores the snapshot.
2. The user deletes the session. Migration 0107 closes the controls and clears the active turn.
3. The attempt has not read its cancellation yet. Its turn start lands and names the turn index as active.
4. The attempt reads its cancellation and returns `cancelled`. It sends no writeback and no turn end.

The deleted row keeps an active turn. `cms_turn_start` does not look at `deleted_at`; `cms_turn_control_add` does.
Proposed fix `del-fence`: a deleted row takes no turn start. Case `fix.f13-del-fence` passes with it.

### F14. The Stop of a prompt that gave up stops the next prompt

Case `find.f14-stray-stop`. Two failed store calls and a Stop. No lost lock.

1. Worker b takes prompt 1. Its probe fails, and the attempt throws.
2. A worker takes the retry. Its turn start names the turn index as active. The model run completes.
3. The user sends a Stop. The row still names the turn as active, so the Stop is accepted.
4. The writeback lands. The commit fails, and the attempt throws. The orchestration gives up.
5. The give-up closes the open Stop with the outcome `stopped`.
6. No result was heard, so the turn index did not grow. Prompt 2 gets the same turn index.
7. The turn start of prompt 2 finds a `stopped` outcome for its index. Prompt 2 ends as stopped, with no model run.

Nobody stopped prompt 2. The turn start asks whether any Stop of that index was stopped, not whether a Stop is open.
Proposed fix `giveup-index`: a prompt that gives up grows the turn index. Case `fix.f14-giveup-index` passes with it.
On a new session the same switch passes every check too (`fix.f14-giveup-index-new`), but it has a side effect.
The next prompt is then no first turn. It finds no state and goes through the lossy replay, with its notice (`wit.giveup-index-lossy-replay`).
A real fix must not do that: see the notes in section 6.

### F15. A half-extracted legacy restore is trusted by the next attempt

Case `find.f15-partial-legacy-restore`. A new session. A Stop, a failed setup, a sweep, a crash and one failed CMS call. No lost lock.

1. Prompt 1 is stopped. Nothing is stored. Its record says that the session never saved a turn.
2. Worker b takes prompt 2. Its setup fails after the folder exists. The folder stays: clean, empty, no marker.
3. Worker a takes the retry. Its probe finds nothing stored and no folder.
4. Worker b's sweep uploads its folder as an old-format head.
5. Worker a's read of prompt 1's record fails. With no proof that nothing was saved, worker a does not create a fresh session.
6. Worker a opens the session. It finds the stored head and restores it in place, into the session folder.
7. Worker a's process dies half way through the extraction. The folder holds part of the files and no sentinel.
8. Worker a takes the turn again. The head is old-format and the folder has no sentinel, so the attempt trusts the folder.
9. The turn runs on the partial folder, and its commit stores it (`find.f15-junk-stored`).

The restore of the preamble swaps the folder in after the extraction. The legacy restore of the open step does not.
A real run also needs the SDK to accept the partial folder. The model cannot say whether it does.
Without the failed CMS call, worker a reads the record, creates a fresh session and never restores: this configuration then breaks no check.
The failed call can also be the write of prompt 1's record: then step 5 reads no record.
Proposed fix `legacy-swap`: the legacy restore swaps the folder in too. Case `fix.f15-legacy-swap` passes P3 with it.

### F16. A first-turn reopen drops what a given-up first prompt saved

Case `find.f16-reopen-drops-unheard-turn`. A new session. Two failed store calls and one lost reply. No lost lock.

1. Worker a takes the first prompt. Its probe fails, and the attempt throws.
2. A worker takes the retry. The model run completes. The commit lands as version 1, and its reply is lost.
3. The commit's next store call fails. The attempt throws, and the orchestration gives up.
4. No result was heard, so the turn index did not grow. Prompt 2 is a first turn again.
5. Its probe finds version 1 under another key, and the attempt restores it.
6. The row shows no later turn. The first-turn discard deletes version 1.
7. The attempt opens the session as a first turn: a fresh, empty conversation. The model runs prompt 2 on it.

The loss is the same before and since issue 520. Only the step differs.

| Code | Step that drops prompt 1's turn | Which check sees it |
|---|---|---|
| Before issue 520 | Step 7: the first-turn reset deletes version 1, with no condition (`find.f16-before-520-reset-deleted`) | None of the 25. P2 leaves a delete to P1, and P1 counts only turns that were reported as saved. Prompt 1 was reported as failed. |
| Before issue 520, one more failed store call | The delete fails, and the code drops the error. The commit of prompt 2 replaces version 1. | `Prop_HeadKeepsTurns`, above the budget of `tc.store-new` |
| Since issue 520 | Step 6: the first-turn discard deletes version 1 (`find.f16-reopen-drops-unheard-turn`) | None of the 25, for the same reason |
| Since issue 520, the session is deleted while prompt 2's attempt runs | A first turn of a deleted session discards nothing. The commit of prompt 2 replaces version 1. | `Prop_HeadKeepsTurns` (`find.f16-deleted-session-moves-back`, `tc.all-new.breaks.headkeepsturns`) |

`Prop_Path_NoUnheardTurnDropped` is the path check: a turn of a given-up prompt that the head holds stays in the head. It is violated on both codes.
The user was told that prompt 1 failed. Its reply can still be in the transcript, and the next prompt runs without it.
Cause: the turn index alone decides that a turn starts fresh, and it stays at the first turn when no result was heard (the cause of F14 too).
Not fixed here. The first-turn discard cannot tell this snapshot from the snapshot of an earlier use of the session id: both lie under another key at a first turn.
A sketch of a rule: a give-up grows the turn index (proposed fix `giveup-index`), so the next prompt is no first turn.
Case `fix.f16-giveup-index` passes the path check and P2 with it: the next prompt restores version 1 and goes on from it.

### F17. A folder that a crashed restore left is trusted on a reused session id

Cases `find.f17-leftover-folder-of-earlier-use` and `find.f17-before-520`. A reused session id. One crash and one Stop. No lost lock.

1. The store holds the snapshot of the earlier use. Worker a takes the first prompt and starts to restore that snapshot.
2. Worker a's process dies between the folder's rename and the marker. The folder holds the earlier conversation, with no marker and no sentinel.
3. Worker b takes the retry. It restores the snapshot, discards it in the store, and opens a fresh conversation.
4. The user stops the prompt. Nothing is saved, and the turn counts.
5. Worker a takes prompt 2. Its probe finds nothing stored. The folder has no sentinel, so the preamble trusts it.
6. The model runs prompt 2 on the conversation of the earlier use.

`Inv_NewSessionStartsFresh` is violated. On the code before issue 520 step 3 deletes the snapshot in the reset, and the end is the same.
Cause: with nothing stored, the preamble trusts every clean folder. A folder of an earlier use of the session id looks the same.
The model reaches such a folder only through a crash inside a restore. A folder that the earlier use left on a worker's disk is not modelled.
Not fixed here: the first-turn discard works on the store, and this folder is on another worker's disk.

### F18. A stale first attempt deletes a turn saved under a new key at the same turn index

Cases `find.f18-stale-first-attempt-after-handoff` and `find.f18-before-520`. A new session. One lost lock and three thrown attempts.

1. The first attempt's setup fails, and the second attempt loses its runtime. Both throw.
2. Attempt A takes the prompt and loses its lock before its probe. It goes on later.
3. The next attempt loses its runtime too. It is the third thrown attempt, so the lossy handoff sends a new key, at the same turn index.
4. The attempt with the new key runs the prompt and saves version 1.
5. Attempt A goes on. Its probe finds version 1 under another key, and it restores it.
6. The row's turn high mark equals A's turn index: no later turn has started. The store still holds version 1.
7. A's first-turn discard deletes version 1. The saving attempt's result is then heard: the turn is reported as saved.

`Inv_SavedTurnKept` is violated. On the code before issue 520 the reset of A's open deletes version 1, with no condition and at any moment of A.
There the same configuration needs no handoff: `find.f18-before-520` ends with the path of F2.
Since issue 520 the loss needs A's preamble to run after the save and before the next prompt starts.
Cause: the same as F16. At a first turn the discard cannot tell a snapshot of this session under another key from a snapshot of an earlier use.
Not fixed here. A sketch of a rule, not checked: the handoff grows the turn index with its new key, as the retry of a returned loss does.

## 6. Proposed fixes used by the model

None of these is in the code. Each is a switch of the model that shows what one finding's cause is.
Each is a sketch of a rule, not a design.
Two earlier switches, `first-reset` and `lossy-guard`, are in the code since issue 520. They are the mode flags `F520b` and `F520a` now (section 7).

| Switch | What it changes | Closes | Case |
|---|---|---|---|
| `hydrate-key` | Every restore that returns this turn's own commit takes the already-committed path: the preamble's, the store recovery's and the legacy hydrate | F1 | `fix.f1-hydrate-key`, `fix.f1-hydrate-key-refuse`, `fix.all-new-session` |
| `end-state` | The turn end also writes the row's state, unless a newer turn index started | F3 | `fix.f3-end-state` |
| `fence-start`, `fence-end`, `fence-run` | The turn start, the turn end and the pre-turn update refuse an attempt older than the one the row names. The pre-turn update and the turn end name their attempt | F4a to F4d; not F4e, F4f | `fix.f4-fences`, `fix.f4-fences-stop-cms` |
| `cond-upload` | The legacy upload is conditional on the head that its probe saw | F5 | `fix.f5-cond-upload`, `fix.f5-new-session-cond-upload` |
| `read-cond` | A client's repair write applies only to the row version that the client read at its first read | F10b, F10c | `fix.f10-read-cond` |
| `del-fence` | A deleted row takes no turn start | F13 | `fix.f13-del-fence` |
| `giveup-index` | A prompt that gives up grows the turn index | F14 | `fix.f14-giveup-index`, `fix.f14-giveup-index-new` |
| `legacy-swap` | The legacy restore of the open step extracts beside the folder and swaps it in | F15 | `fix.f15-legacy-swap` |

Nine notes for whoever designs the real fixes:

- The three fences need attempt ids that are ordered. Today's attempt ids are not.
- The fences hold only when every worker runs a client that names its attempt. `find.f4c-old-worker-retry` breaks them during a rolling upgrade.
- The model's `fence-run` names the attempt in the pre-turn update. A real one must not raise the turn high mark there. The turn start inserts its prompt records only for a turn index above that mark.
- No fence in the row closes F8: a stale attempt that finished the turn is the newest attempt the row knows.
- The model's `end-state` writes `idle` or `error`. The code also has `waiting` and `input_required`, so a real turn end must pass the caller's state.
- The model's `cond-upload` remembers only the kind of head that the probe saw. A real upload must use the ETag of that head, and a failed probe is not "absent".
- The fences know only attempts that named themselves. The orchestration's give-up names nothing, so a stale attempt can still write after it (F4e).
- The activity's write of `failed` after a failed lossy replay has no fence at all (F4f).
- A real fix of F14 must not grow the turn index of a session that never started a turn. The next prompt would take the lossy replay, and one failed setup there fails the session for good. Closing the Stop with an outcome other than `stopped` avoids that.

## 7. Known bugs and deliberate faults

Each `old.` case turns one mode flag off and expects a violation of the promise that the bug broke.

| Bug | Case | Flags off | Violated | The path in the counterexample |
|---|---|---|---|---|
| Issue 317 as filed | `old.317-as-filed` | `F317a`, `F317b`, `F376` | `Inv_NoBlindOverwrite` | A first turn's commit fails on one worker and leaves a dirty folder. The retry commits on the other worker. Then the first worker's sweep probe fails, its upload probe fails, and the upload replaces the commit. |
| Issue 317 on the path main still has | `old.317-overwrite`, `old.317-rollback` | `F317a`, `F317b` | `Prop_NoLegacyOverVersioned`, `Inv_SavedTurnKept` | A restore dies before its marker. A later probe fails. The sweep's probe and the upload's probe fail. The upload replaces the versioned head, and a saved turn is gone. |
| Issue 317 item 2 | `old.317-404-absent` | `F317b` | `Inv_WarmOnlyOnHead` | A failed probe reads as absent. The preamble trusts a folder that is behind the store. |
| Issue 386: a late writeback | `old.386-late-writeback` | `F386` | `Inv_CmsShowsRunningTurn` | The stale attempt's writeback clears the retry's active turn while the retry runs. The stale attempt runs no turn end, so the writeback is the only way. |
| Issue 329 as filed | `old.329-as-filed` | `F329` | `Inv_NoTornThenReuse` | The runtime dies in the run. The torn turn is committed and its sentinel cleared. The connection-closed retry returns to the same worker and uses the dead handle. |
| Issue 329, each half | `old.329-torn-commit`, `old.329-dead-reuse` | `F329` | `Inv_StoreClean`, `Inv_NoDeadWarmReuse` | The torn commit alone. The reuse of a dead handle alone. |
| Issue 175: a delete leaves controls open | `old.175-open-controls` | `F175` | `Inv_DeleteClosesControls` | A Stop is open when the session is deleted. |
| Issue 520, finding F11: the lossy replay over an intact snapshot | `old.520-f11-lossy-replay-delete`, `old.520-f11-recovery-fails`, `old.520-f11-setup-fails`, `old.520-f11-next-turn-blind`, `old.520-f11-failed-delete-moves-back`, `old.520-f11-fatal-commit-moves-back` | `F520a`, `F520b` | `Inv_SavedTurnKept`, `Inv_RunSeesSavedTurns`, `Prop_HeadKeepsTurns`, `Prop_Path_NoFatalOverSnapshot` | A refused resume; then a second refusal, a failed recovery or a failed setup. The lossy replay's reset deletes the stored snapshot, or its commit replaces it. |
| Issue 520, finding F2: the first-turn reset | `old.520-f2-first-turn-reset`, `old.520-f2-reply-without-record`, `old.520-f2-reused-id-stale-first-attempt` | `F520a`, `F520b` | `Inv_SavedTurnKept`, `Inv_UnsavedReplyRecorded` | A new session's first attempt loses its lock. The retry saves the turn. The stale attempt's reset deletes it. |
| Issue 520, the guard alone | `old.520-guard-only-stale-lossy-delete` | `F520b` | `Path_NoStaleLossyDelete` | A stale attempt's lossy replay starts on an empty store and deletes the snapshot that the retry saved meanwhile. |
| Issue 520, the reset rule alone | `old.520-reset-only-next-turn-blind`, `old.520-reset-only-moves-back` | `F520a` | `Inv_RunSeesSavedTurns`, `Prop_HeadKeepsTurns` | Two refused resumes. The lossy replay runs on an empty conversation beside the kept snapshot, and its commit replaces it. |

`Inv_NoBlindOverwrite` and `Inv_NoTornThenReuse` are not promises. Each detects the last steps of the filed order.
The configuration supplies the first steps: its budgets allow no other way to those last steps.
`old.317-as-filed-with-505` is the first configuration with PR 505's two items on. It passes: the upload stops at its failed probe.
On main, issue 317 item 3 alone reaches no overwrite at these bounds (`tc.sweep-probe`).
The sweep still reads a failed probe as "not versioned", and the store's own probe then stops the upload.
Issue 175 also describes a stranded carried steer. Steers are not modelled, so that part is not reproduced.

Each `fault.` case removes one protection and expects a violation of its own check.
Every other check was run alone in the same configuration. Each one that is violated too has its own case, `fault.<name>.breaks.<check>`.
The `-others` case runs all the remaining checks and passes. No check is left out without a recorded violation.

| Fault | Own check | Also violated in the same configuration |
|---|---|---|
| `no-adopt` | P1 `Inv_TurnOnce` | `Inv_TurnNotRunOnItself` |
| `no-cas` | P2 `Prop_HeadKeepsTurns` | `Inv_SavedTurnKept`, `Inv_RunSeesSavedTurns`, `Inv_WarmOnlyOnHead` |
| `no-store-fence` | P2 `Prop_NoLegacyOverVersioned` | `Inv_SavedTurnKept`, `Inv_UnsavedReplyRecorded`, `Prop_HeadKeepsTurns` |
| `commit-stopped` | P3 `Inv_StoreClean` | none |
| `no-sentinel` | P3 `Inv_RunStartsClean` | `Inv_StoreClean`, `Inv_WarmOnlyOnHead` |
| `no-wb-fence` | P4 `Inv_CmsShowsRunningTurn` | `Inv_StaleLeavesNewerRow` |
| `warm-no-compare` | P6 `Inv_WarmOnlyOnHead` | `Inv_RunSeesSavedTurns` |
| `no-drop-on-hydrate` | P6 `Inv_MemoryIsDir` | `Inv_RunSeesSavedTurns` |
| `no-unpub-record` | P7 `Inv_UnsavedReplyRecorded` | `Inv_RunSeesSavedTurns`, `Inv_WarmOnlyOnHead` |
| `no-first-discard` | The reused-id check `Inv_NewSessionStartsFresh` | `Prop_HeadKeepsTurns` |

`no-cas` and `no-unpub-record` need a stale probe as their way in. The stale probe alone breaks `Inv_WarmOnlyOnHead` and `Inv_RunSeesSavedTurns` (finding F6).
`no-wb-fence` removes the turn high mark and the attempt id together.
Between workers that run the 0109 client, the attempt id refuses every write that the high mark refuses.
So the high mark alone cannot be shown to matter there, and it is not removed alone.

## 8. The three cases that PR 503 does not cover

The design spec of issue 386 lists three cases outside the attempt id fence. Each is a configuration here.
Each one violates P4 on main with PR 505. The `find.f4` cases are comparisons: other proposed fences are on.
For case 3 every proposed fence is on, and the violation remains: the fences do not cover a rolling upgrade.
`find.f4-row-wrong-main` shows the same violation on unmodified main.

| Case of the spec | Configuration | Result on main | Trace |
|---|---|---|---|
| 1. A turn start already sent lands late | `find.f4a-late-turn-start` | `Inv_CmsShowsRunningTurn` violated | The stale attempt's turn start lands after the retry's and names the stale attempt. The stale writeback then passes the fence and clears the retry's turn. |
| 2. A late turn end | `find.f4b-late-turn-end`, `find.f4b-late-stop-close` | `Inv_CmsShowsRunningTurn` and `Inv_NoStaleStopClose` violated | The stale attempt's writeback failed, so it runs the turn end. The turn end has no fence. It clears the retry's turn, or it closes a Stop that the retry never sees. |
| 3. A retry on a worker without the 0109 client | `find.f4c-old-worker-retry` | `Inv_CmsShowsRunningTurn` violated | The retry's turn start stores no attempt id. A stale attempt on a new worker passes every fence. Its writeback passes at once, or after its own turn start or pre-turn update named it. |

In each case the user effect is the one issue 386 describes: Stop and Steer are refused while the retry runs.
The effect ends when the retry's own writeback lands.

## 9. Directed models: what this model checks for them, and where it is coarser

The directed models in `session-orchestration/` each check one mechanism and assume the rest.
This model checks several of those assumptions together. It is coarser inside each mechanism.

| Directed model | Its assumption | What this model adds | Where this model is coarser |
|---|---|---|---|
| `TurnCommit` | The snapshot store contract holds, and one crash is the only failure | The store can fail, lose a reply or answer stale; a stale attempt commits beside the retry (F1, F7) | It counts model runs only inside the stored conversation |
| `RuntimeLoss` | The store answers every call; one worker at a time | A runtime death beside store failures, a crash, a sweep and a lost lock (`tc.all`, `tc.stale-attempt-mixed`); the lossy handoff after returned and thrown losses (`tc.runtime-handoff`) | One runtime child per worker; no client pool; no exit-watch timing |
| `TurnCut` | A cut attempt's result never reaches the orchestration; one retry | The same assumption, stated in the header; two lost locks; the CMS row beside the store | No drain cut and no cut mark; sessions without the lifecycle protocol are out |
| `SnapshotWarmDrop` | The commit comes after the warm drop | The drop before every restore (`Dropped`, fault `no-drop-on-hydrate`) | The unsettled turn-control failure is not modelled |
| `WorkerShutdown` | The sweep's store calls behave | The sweep's probe can fail or race a commit (F5, `tc.sweep-probe`) | A drain is "no new work, a sweep, an exit"; the deadline, the step order and the admission state are not modelled |
| `OwnedRetry` | An attempt's result or throw reaches the orchestration | A thrown attempt's retry keeps the key and the index; a returned error's retry gets new ones; the orchestration's own write can fail (F12) | The intake, timers and the continue-as-new are not modelled |
| `RehydrationNotice` | Not related to the store | Nothing: notices are not modelled here | Not modelled |
| `TurnControlAttemptFence` (PR 505) | Its three uncovered cases are out of scope | The three cases as configurations (section 8) | One Stop, no steers, no cursor |
| `SnapshotStore` (issue 317 branch) | It owns the legacy upload in detail | The upload beside turns, failed setups and crashes (F5) | One probe and one upload stand for checkpoint and dehydrate |

## 10. Bounds, assumptions and limits

| Bound | Value | What it leaves out |
|---|---|---|
| Sessions | 1 | Interference between sessions on one worker |
| Workers | 2 | A third worker. A lock-loss race between two attempts cannot overlap a sweep's upload on a third worker |
| Prompts | 2 (1 in most finding cases) | Effects that need three prompts |
| Give-up limit | 2 failed attempts (the code: 3) | Nothing known: the retry logic is the same |
| Each failure budget | 0 to 3; each case's row in section 4.2 gives its values | Longer chains of the same failure |
| Lost locks | at most 2 | Three stale attempts at once |

The model assumes seven things and does not check them.

| Assumption | Why it matters |
|---|---|
| When a model run returns, the folder holds what the runtime's memory holds | `RunOk` writes both in one step. No SDK contract for this order was found. |
| A run that fails with `Session not found` wrote nothing | The inline rerun after that error is not modelled. |
| The result of an attempt that lost its lock never reaches the orchestration | The same assumption as `TurnCut.tla`. |
| A store request is applied before its sender dies, or not at all | A commit that lands after its sender died opens the window of F1 without a live stale attempt. The request only has to land after the lock lapsed and the retry probed. |
| A CMS request is applied before its sender dies, or not at all | A pre-turn update that lands after its sender died leaves `running` after the turn ended. The results for crashes depend on this. |
| The orchestration's own CMS write is delivered once | In the code it is an activity. A lost lock of that activity gives a second, late write, which can clear the next prompt's active turn. |
| The status that a client reads is derived from the orchestration's variables | The model stores no published status. In the wait between two attempts of a prompt that failed before, it allows both `error` and `running`; the code publishes one. A trace of F10 may use the one the code did not publish at that instant. |

These code paths write the same copies and are not modelled. Each can break a promise in a way that TLC did not check.

| Code path | What it can do | Promise at risk |
|---|---|---|
| The wait for the worker's session lock times out and writes state `error` with no fence | It clears the active turn of a newer attempt | P4 |
| The filesystem store's probe reads the meta file and then tests the archive's path, with no lock | It answers "absent" while a head exists, between two processes on one volume | P1, P6 |
| The commit file cannot be read after a restore | The attempt returns its own reply beside the winner's snapshot, or runs the turn again | P1, P7 |
| The inline rerun after `Session not found` | It resumes a folder with no sentinel check | P3 |
| The delete is two calls: the row, then the cancellation, whose error is dropped | One more result can be recorded on a deleted session; a failed cancellation leaves the orchestration running | P8 |
| Replies are not told apart | Two attempts of one prompt can produce different replies; the model cannot say which one was saved | P1, P7 |
| A Workflow gate refuses a result | The turn index does not grow for that result | Not assessed |
| The session manager's own look at the store before a create is a separate read, and its failure reads as absence | A create can skip a restore that the preamble's probe would have asked for | P1, P6 |
| A legacy restore throws half way and the process lives | The same partial folder as in F15, with the attempt still alive | P3 |
| A reply is lost between the activity's result and the user's screen | P7 is checked at the activity's result | P7 |
| The session is bound to another SDK or model between turns | The live warm handle is dropped, and the resume that follows can be refused. Since issue 520 the attempt then fails and is retried. A snapshot that the SDK refuses every time leaves each prompt in `error`, with the snapshot kept | Progress |
| The explicit reset of the corrupted-transcript recovery | It deletes the stored snapshot and replays the turn on an empty conversation, with no condition. Since issue 520 the only other delete of an attempt is the first-turn discard, which has conditions | P1 |
| An attempt of the earlier use of a reused session id goes on after the restart | The restart resets the row's turn high mark, so the first-turn discard's read of the row cannot tell that attempt from the new session's first turn | The reused-id check |
| A folder that the earlier use of a reused session id left on a worker's disk | `Reuse0` starts with no folder. A later turn on that worker with nothing stored trusts the folder (the trust decision of F17) | The reused-id check |
| A first turn on a worker with no session catalog | It has no row to read, and its discard runs without the condition on later turns | P1 |

The model has no time. A lost lock can stay unnoticed for any number of steps. In the code a later lock renewal reports it.
The stale probe answer (F6) is a rule to evaluate, not a code path on Azure Blob Storage.
In the marker comparison a marker always has a content hash. The code also accepts equal versions when one hash is absent.
The give-up limit is one number here. The lossy handoff comes one failed attempt later than a give-up, as in the code.

## 11. Two Copilot SDK versions side by side

PR 455 lets one worker run sessions on Copilot SDK 1.0.34 and 2.0.6.
While a session keeps one SDK version and one model, it changes no step of this model.
Both versions use the same session folder and the same runtime monitor. A version change drops the warm handle.
The model does not have that rebind: section 10 lists it as a code path that is not modelled.
`CORRESPONDENCE-9c9f6f01.md` gives the code lines.

## 12. After the merge with PR 526 (batch 3)

The branch of issue 520 follows PR 526 now. PR 526 merges issue 466 and the rest of issue 317.
In this model those are four switches: the flags `F466` and `F317c`, and the proposed fixes `cond-upload` and `legacy-swap`.
The cases of sections 4 to 8 keep the four off, as they do on PR 526: they describe `9c9f6f01`.
Each switch already runs beside issue 520's rules in one of those cases, alone: `fix.f5-cond-upload`, `fix.f15-legacy-swap`, `tc.sweep-probe-next` and the `F466` cases of finding F10.
Four cases of group `merged` turn all four on together, around issue 520's guard and its first-turn discard.

| Case | Failures | Checks | The switch that acts | Evidence that it acts |
|---|---|---|---|---|
| `on526.guard-gives-up-read` | MaxTurn 1, BRefuse 3, BStore 1, BRead 1 | all 25 | `F466` | Twin `.without-f466`: `Inv_FailureStaysVisible` is violated (finding F10) |
| `on526.reuse-sweep` | Reuse0, BStop 1, BSweep 1, BStore 1 | all 25, and the reused-id check | `F317c` | 3,770 distinct states; 3,742 with `F317c` off. Both pass. |
| `on526.reuse-upload` | Reuse0, BRt 1, BSweep 1 | all 25, and the reused-id check | `cond-upload` | Twin `.without-cond-upload`: `Prop_HeadKeepsTurns` is violated (finding F5) |
| `on526.reuse-upload-legacy` | Head0 legacy, Reuse0, BRt 1, BSweep 1 | all 25, and the reused-id check | `cond-upload` | The same configuration with `cond-upload` off breaks `Prop_HeadKeepsTurns` (run once, not a case) |

`on526.reuse-upload` is the case where both changes meet. A first turn on a reused session id discards the earlier snapshot.
Its setup fails and leaves a clean folder with no marker. The idle cleanup uploads that folder in the old format, while the retry saves the turn.
With the conditional upload of issue 317 the saved turn stays. Without it the upload replaces the saved turn.

What these cases do not show:

- `legacy-swap` is on in each of them, and none reaches it. It acts only when a worker dies inside an old-format restore.
- The model's `cond-upload` compares the kind of head that the probe saw: none, old-format or versioned. It does not tell one old-format upload from another. The code's blob store compares the ETag.
- `on526.guard-gives-up-read` has the model's give-up limit of two failed attempts (`MaxTry`), as every case has. The code gives up after three.

The code under the model changed in one more place. The folder removal before the first-turn discard (`removeFolderOfEarlierUse`) deleted in place.
It now uses the rule of issue 317 for a discarded folder: one rename, then the delete. The model's step is the same: the folder becomes `NoDir`.
`SnapshotStore.tla` (`docs/formal/session-orchestration`) models that rule and a delete that stops part-way.

Not done here: the default cases are not bound to the merged code. That needs the four switches on in every case, new left-out lists and new line numbers in the code map.

One more trace was seen while these cases were chosen. It is finding F17, reached through the idle cleanup.
Take a reused session id and add a worker crash. A restore of the earlier use dies and leaves its folder.
The first turn discards the stored snapshot. Then the idle cleanup uploads the leftover folder in the old format.
The trace is the same with the four switches on and off, so no case was added for it.
