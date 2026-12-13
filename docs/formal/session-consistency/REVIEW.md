# TurnConsistency: adversarial review log

Two reviewers attacked the model, its cases and its documents. This file lists every finding and what was done about it.
Round 1 raised 22 blockers. The model was rewritten, and round 1 found one defect of high impact in the product (finding F11).
Round 2 raised 18 blockers on the rewritten model. It led to three more findings (F14, F15 and a second form of F11) and to stricter checks.
Round 3 was the last round. It raised 12 blockers, most of them about counterexamples that took another path than the one the text named.
The answers to round 3 were checked by TLC and by reading the traces. No reviewer has seen them: the last section says what that covers.

## Reviewers and rounds

| Round | Head reviewed | Reviewer | Model and settings | Blockers | Important | Minor |
|---|---|---|---|---|---|---|
| 1 | `73ede234` | Astra | `gpt-6.2-astra`, reasoning effort max, long context | 16 | 5 | 1 |
| 1 | `73ede234` | Carbon | `gemini-4-carbon`, reasoning effort high, long context | 6 | 4 | 4 |
| 2 | `a1c9ca93` | Astra | `gpt-6.2-astra`, reasoning effort max, long context | 13 | 5 | 2 |
| 2 | `a1c9ca93` | Carbon | `gemini-4-carbon`, reasoning effort high, long context | 5 | 4 | 2 |
| 3 | `1f8c5818` | Astra | `gpt-6.2-astra`, reasoning effort max, long context | 11 | 5 | 2 |
| 3 | `1f8c5818` | Carbon | `gemini-4-carbon`, reasoning effort high, long context | 1 | 3 | 2 |

Both reviewers were read-only. Each got the model, the generated settings files, the TLC output, the correspondence file, `promises.md` and the plain-English version.
Both judged findings F1, F2 and F3 to be real defects at `e5785173`.
Both confirmed that the 80 recorded TLC outcomes of round 1 matched their settings.
In round 2 both confirmed the 106 recorded outcomes. Both judged F5 on a new session, F10b, F10c, F11, F12 and F13 to be real behavior of the code.
In round 2 Astra judged 12 of the 22 round-1 blockers closed and 10 open in part. Carbon judged 17 closed and 5 open.
In round 3 both confirmed the 170 recorded outcomes and the rule for left-out checks.
Both judged F14, the failed-delete form of F11 and F10b with issue 466's change to be real defects of the code.
Both judged F15 a real unsafe trust decision, and both found that its recorded trace needed one failed CMS call.
In round 3 Astra judged 7 of the 18 round-2 blockers closed and 11 open at least in part. Carbon judged 17 closed and 1 open in part.

## How to read the tables

- **Action** is one of four words. `Fixed`: the model, a case, a test or a document changed. `Partly`: one part changed and the rest is a stated limit. `Limit`: not modelled, and the module header and the README say so. `Answered`: no change, with the reason.
- **Evidence** names the action, the check or the case that shows the change. Case names are those of `cases.json`.
- Carbon's ids are written with a hyphen here.

## Round 1, Astra

| ID | Severity | Finding | Action | Evidence |
|---|---|---|---|---|
| B01 | blocker | The store recovery can fail. The code then runs the lossy replay, which deletes a snapshot that was never missing. The model had one step and no failure. | Fixed. The defect is real: finding F11. | Actions `Recov` and `Lossy`. Cases `find.f11-lossy-replay-delete`, `find.f11-recovery-fails`, `find.f11-next-turn-blind`, `fix.f11-lossy-guard`. Test F11. |
| B02 | blocker | A request that was sent can be applied after its worker died. The model drops it with the worker. | Limit. The request only has to land after the lock lapsed and the retry probed (wording corrected in round 2). Finding F1 names this second way in. | Module header, "Assumed, not checked". README section 10. |
| B03 | blocker | A retry after a returned error keeps the prompt but gets a higher turn index. The model used one number for both. | Fixed. | Three numbers per attempt: `t`, `ix`, `g`. Correspondence row for `orchestration/turn.ts` 785. |
| B04 | blocker | A client's repair write can land after the next prompt started and clear its active turn. | Fixed. Finding F10b. | Actions `ClientRead` and `ClientWrite`. Case `find.f10b-read-clears-running-turn`. |
| B05 | blocker | The row's soft delete and the orchestration's cancellation are two calls. A late turn start can set the active turn on the deleted row. | Partly. The late turn start is finding F13. The two calls stay one step, labelled as a simplification. | Check `Inv_DeletedRowQuiet`. Cases `find.f13-deleted-row-active-turn`, `fix.f13-del-fence`. README section 10. |
| B06 | blocker | The orchestration's own CMS write could not fail. P9 looked only at the last prompt. The issue 466 flag removed the reader. | Fixed. Findings F12 and F10c. | `OrchCms` with `BCms`, `oDead`. P9 checks every prompt. Cases `find.f12-orch-write-fails`, `find.f10c-read-race-after-466`, `fix.f10-read-cond`. |
| B07 | blocker | P6 checks the decision at the probe. It does not check what the run holds when it starts. | Partly. A new check compares the run's conversation with every earlier saved turn. P6 stays a promise about the probe. | `Inv_RunSeesSavedTurns`. Case `find.f6-misses-saved-turn`. Note in `promises.md`. |
| B08 | blocker | Two attempts can produce different replies. A match of the snapshot key does not say which reply was saved. | Limit. Replies are not told apart. The unreadable commit file is listed. | Module header, "Not modelled". README section 10. |
| B09 | blocker | P5 did not see a stale attempt that deleted a newer commit. A Stop closed by a write with a lost reply was not flagged. | Fixed. | `Inv_StaleLeavesNewerAlone` on every write of the head and the row. Both branches of `TEnd` set the flags. Case `find.p5-stale-changes-newer`. |
| B10 | blocker | The inline rerun after `Session not found` and a half-extracted legacy restore can run on dirty files. | Partly. The half-extracted restore is modelled. The inline rerun is a limit. | `RestoreCrash` at `open`. Module header, "Not modelled". |
| B11 | blocker | The filesystem store's probe reads the meta file and then tests a path, with no lock. It can answer "absent" beside a head. | Limit. Only the blob store's contract is modelled. The trace is in the README for the owner. | Module header, "Not modelled". README section 10. |
| B12 | blocker | The "317 as filed" trace had the versioned head after the probes. The F5 trace missed a step. | Fixed. | Check `Inv_NoBlindOverwrite` holds only until both probes fail over a versioned head. Cases `old.317-as-filed`, `old.317-as-filed-with-505`. README section 5, F5. |
| B13 | blocker | The old-329 cases did not follow a torn commit into the same-worker retry. No case reached the lossy handoff. | Fixed. | Result kind `errc`. Check `Inv_NoTornThenReuse`. Cases `old.329-as-filed`, `tc.runtime-handoff`, `wit.handoff`. |
| B14 | blocker | The stale-commit witness recorded a valid commit followed by a lock loss. | Fixed. | `Cas` sets `staleCommit` from the ownership before the write, on both branches. Case `wit.stale-commit`. |
| B15 | blocker | The "-others" cases said that every other promise holds while they left promises out. Comparison cases looked like runs of main. | Fixed. The high mark and the attempt id are removed together; the README says why. | Each "-others" note lists the checks that it leaves out. Comparison cases say "(comparison)". README section 7. |
| B16 | blocker | The three tests did not show the full production traces. The wording claimed more than they check. | Fixed. | `turn-consistency-findings.test.js`: F1 reads the stored archive, F2 asserts the lost result, F3 is labelled an activity fixture. README section 5. |
| A01 | important | A delivery that waits for the worker's session lock times out and writes `error` with no fence. | Limit, listed with its trace for the owner. | Module header, "Not modelled". README section 10. |
| A02 | important | The local commit cleanup has two crash points that the model merged. | Answered. A marker beside a sentinel reads as "not trusted", like a crash before the marker. The "no folder" point is modelled. | Comment at `Cl`. `RestoreCrash`, second branch. |
| A03 | important | A legacy upload can land while its folder stays. | Fixed. | `SweepUpload`, lost-reply branch (`BLost`). |
| A04 | important | "The folder holds what the runtime's memory holds" is an assumption, not a checked fact. | Answered. It is stated as an assumption. | Module header, "Assumed, not checked". README section 10. |
| A05 | important | A drain has no admission state: a swept worker can take the turn again. | Limit. `WorkerShutdown.tla` covers the drain's order. | Module header, "Not modelled". README section 9. |
| N01 | minor | `TypeOK` did not cover the previous head, the history marks and the budget's domain. | Fixed. | `TypeOK`, `Heads`, `GhostFlags`. |

## Round 1, Carbon

| ID | Severity | Finding | Action | Evidence |
|---|---|---|---|---|
| B-1 | blocker | `ClientRead` did not match the code. It hid a race under the issue 466 flag and was off in one case. | Fixed. Same change as Astra B04 and B06. | `ClientRead`, `ClientWrite`. Cases `find.f10-failure-hidden`, `find.f10b-read-clears-running-turn`, `find.f10c-read-race-after-466`, `fix.f10-read-cond`. |
| B-2 | blocker | A failed store recovery falls into the lossy replay and deletes a committed snapshot, with no lost lock. | Fixed. Same as Astra B01: finding F11. | `Recov`, `Lossy`. Cases `find.f11-*`. Test F11. |
| B-3 | blocker | `fix.f4-fences` could not reach a Stop or a failed CMS call. The key check missed the legacy hydrate and the store recovery. | Fixed. | Cases `fix.f4-fences-stop-cms`, `fix.all-new-session`. `hydrate-key` covers `Hyd`, `Open` and `Recov`. |
| B-4 | blocker | `OrchCms` could not fail. | Fixed. Finding F12. | `OrchCms` with `BCms`. Cases `find.f12-orch-write-fails`, `wit.orch-failure`. |
| B-5 | blocker | No check read the active turn of a deleted row. The delete is two calls in the code. | Partly. Same as Astra B05: finding F13; the two calls stay one step. | `Inv_DeletedRowQuiet`. Cases `find.f13-deleted-row-active-turn`, `fix.f13-del-fence`. |
| B-6 | blocker | The literal 317 case took another path. `OpenFail` never fired. F5 also exists on a new session. | Fixed. F5 on a new session needs no lost lock and no crash. | Cases `old.317-as-filed`, `wit.open-fail`, `find.f5-new-session`, `fix.f5-new-session-cond-upload`. |
| I-1 | important | The stored conversation started empty. P2 allowed a version to move back and a head to be deleted. | Fixed. A delete is judged by P1, which now includes the base. | Content field `b`. Checks `Prop_VersionGrows`, `Inv_SavedTurnKept`. |
| I-2 | important | `TEnd` missed the stale Stop close on its failed-call branch and before the retry runs. | Fixed. | `TEnd`, `flags` on both branches. Case `find.f4b-late-stop-close`. |
| I-3 | important | The old-329 mode used the generic retry. The thrown transport loss and the lossy handoff were missing. | Fixed. Same as Astra B13. | `RunDead`, thrown branch. Cases `old.329-as-filed`, `tc.runtime-handoff`, `wit.handoff`. |
| I-4 | important | With two workers, a lock-loss race cannot overlap a sweep's upload. | Limit, stated. | README section 10. |
| M-1 | minor | The README linked to a `REVIEW.md` that did not exist. | Fixed. | This file. |
| M-2 | minor | The correspondence file had two stale references. | Fixed. | Rows for `session-manager.ts` 2791 and `session-proxy.ts` 6243. |
| M-3 | minor | The plain-English version left out three details of `Rec`, `Adopt` and the restore crash. | Fixed. | `TurnConsistency.plain.md`, sections 3, 4 and 9. |
| M-4 | minor | The proposed turn end writes `idle` or `error`. The code also has `waiting` and `input_required`. | Answered. The README says that a fix must pass the caller's state. | README section 6. |

## Round 2, Astra

| ID | Severity | Finding | Action | Evidence |
|---|---|---|---|---|
| R2-01 | blocker | The client reads the row and the orchestration's status at two moments. One model step hid a write of `idle` that still lands with issue 466's change. | Fixed. | Actions `ClientReadRow`, `ClientReadStatus`, `ClientWrite`. Cases `find.f10b-after-466`, `fix.f10-read-cond`. |
| R2-02 | blocker | The reset drops the error of a failed delete. The old snapshot stays, and a fresh conversation replaces it with a higher version. | Fixed. Finding F11 gains this form, which breaks P2. | Failed-delete branches in `Open` and `Lossy`. Case `find.f11-failed-delete-moves-back`. |
| R2-03 | blocker | The lossy replay's own session creation can fail. The code then fails the session for good, inside the budget of the passing progress case. | Fixed. A session that is failed on purpose counts as an end, and the README says so. | Action `LossyFail`. `Prop_TurnsEnd`. Case `wit.fatal`. |
| R2-04 | blocker | The stale-writer check missed a stale commit over a newer head. The row forgot who last wrote a value that did not change. | Fixed. | Checks `Inv_StaleLeavesNewerRow` and `Inv_StaleLeavesNewerHead`. Definitions `Mark` and `Gone`. Case `find.p5-stale-replaces-newer-head`. |
| R2-05 | blocker | The warm check accepted a local conversation beside an absent head, and equal content under another version. | Fixed. F2 and F11 now break P6 too. The documents say "at its probe". | `Decide`, `ahead`. Case `tc.stale-attempt-new-safe.breaks.warmonlyonhead`. |
| R2-06 | blocker | P7 accepted an earlier record under the same key. It did not look at the store when the reply is delivered. | Fixed. F2 and F5 now break P7 too. | `unp` holds attempt ids. `Ack`. Case `find.f2-reply-without-record`. |
| R2-07 | blocker | A CMS write can land after its sender died. The orchestration's own write is an activity that can be delivered twice. | Limit, stated for store and CMS requests. The timing sentence is corrected. | Module header, "Assumed, not checked". README section 10. |
| R2-08 | blocker | P9 skipped states with a stale attempt. The progress property did not see a failed write after the last prompt. | Fixed. | `Inv_FailureStaysVisible` without the idle condition. Check `Inv_OrchWriteLands`. Case `find.f12-last-prompt`. |
| R2-09 | blocker | After thrown lost runtimes, the lossy handoff sends a new key. The model kept the old key. | Fixed. | `RunDead`, thrown branch. Cases `find.f7-thrown-handoff`, `wit.handoff-thrown`. |
| R2-10 | blocker | With the key check on, the store recovery could still refuse and delete. The guard of the lossy replay is not enough beside a lost lock. | Fixed. | `Recov`. Cases `find.f11-stale-lossy-delete`, `fix.f11-guard-and-reset`. README section 6. |
| R2-11 | blocker | The proposed fences do not hold with a worker that lacks the 0109 client. A stale attempt can close a Stop before the retry names itself. | Fixed in the claims. The second part stays as finding F8. | Note of `find.f4c-old-worker-retry`. Case `find.f8-stale-stop-close`. README sections 6 and 8. |
| R2-12 | blocker | Left-out checks were described as broken without a run. One case description named a failure kind that its budget did not have. | Fixed. Every left-out check has its own case in the same configuration. | 34 cases named `<case>.breaks.<check>`, 14 named `fault.<name>.breaks.<check>`. README section 4.1 is generated from `cases.json`. |
| R2-13 | blocker | Two expected-failure tests could stay green for another reason than the defect. | Fixed. | `turn-consistency-findings.test.js`: each promise test asserts only on what the store or the row holds. |
| I-01 | important | A Stop of a prompt that gave up can stop the next prompt. | Fixed. Finding F14. | Check `Inv_StopHitsItsPrompt`. Cases `find.f14-stray-stop`, `fix.f14-giveup-index`. |
| I-02 | important | No case reached the half-extracted legacy restore. | Fixed. Finding F15: P3 is broken on main. | Cases `find.f15-partial-legacy-restore`, `find.f15-junk-stored`, `fix.f15-legacy-swap`. |
| I-03 | important | The two known-bug checks detect only the last steps of the filed order. | Answered. The notes and the README say so. | README section 7. Notes of `old.317-as-filed` and `old.329-as-filed`. |
| I-04 | important | The conditional upload remembers the kind of head, not the object. | Answered. | README section 6. |
| I-05 | important | A warm handle is reused without asking the SDK. A refusal after the legacy download goes to the store recovery. | Fixed. | `Open`: no refusal when a handle is reused; a refusal branch after the legacy hydrate. |
| N-01 | minor | Three code-map entries were imprecise. | Fixed. | Rows for `session-lifecycle.ts` 345 and 364; the filesystem store rows are labelled as explanatory. |
| N-02 | minor | Two traces in the README had another order than the recorded counterexample. | Fixed. | README section 5, F2 and F5. |

## Round 2, Carbon

| ID | Severity | Finding | Action | Evidence |
|---|---|---|---|---|
| R2-B-1 | blocker | The second open of the store recovery and the open of the lossy replay could not fail. Two passing cases depended on that. | Fixed. Same as Astra R2-03. | `Recov`, setup-failure branch. `LossyFail`. Cases `tc.refuse`, `find.f11-setup-fails`. |
| R2-B-2 | blocker | The README said that nothing breaks P3. A half-extracted legacy restore does. | Fixed. Same as Astra I-02: finding F15. | Cases `find.f15-*`. README section 4. |
| R2-B-3 | blocker | The status that the client sees was wrong for a parked session and for a redelivery. | Fixed. Same as Astra R2-01. | `ClientReadStatus`, `seen`. Case `find.f10b-after-466`. |
| R2-B-4 | blocker | The thrown lossy handoff kept the old key. | Fixed. Same as Astra R2-09. | `RunDead`. Case `find.f7-thrown-handoff`. |
| R2-B-5 | blocker | The timing claim about a request that outlives its sender was false. The assumption was not stated for CMS writes. | Fixed in the documents. Same as Astra R2-07. | Module header. README section 10. |
| R2-I-1 | important | The stale-writer marks were reset by deletes, by the orchestration and by the client. | Fixed. Same as Astra R2-04. | `Gone`, `Mark`, `OrchCms`, `ClientWrite`. |
| R2-I-2 | important | The guard of the lossy replay leaves its delete open to a race. The fix case never ran the replay. | Fixed. Same as Astra R2-10. | Cases `find.f11-stale-lossy-delete`, `fix.f11-guard-and-reset`. |
| R2-I-3 | important | A pre-turn update that raises the turn high mark would make the turn start drop its prompt records. | Answered. A note for whoever designs the fence. | README section 6. |
| R2-I-4 | important | Two fault cases left out checks that hold. | Fixed. Same as Astra R2-12. | The `fault.` cases: lists from runs of each check alone. |
| R2-M-1 | minor | The README said that F11 commits version 1. It is version 2. | Fixed. | README section 5, F11. |
| R2-M-2 | minor | The filesystem store rows of the code map had a wrong label and line. | Fixed. Same as Astra N-01. | Rows for `session-store.ts`. |

## Round 3, Astra

| ID | Severity | Finding | Action | Evidence |
|---|---|---|---|---|
| B01 | blocker | `LossyFail` was one step. It forced the delete, removed the folder, applied the worker's write and ended the orchestration. The code can still commit the fatal error, and both `failed` writes can fail. | Fixed. | `LossyFail`, `FailWrite`, then `Cas`, `Ack` and `OrchCms` with `oPend = "failed"`. `OpenFail` has a failed delete too. Cases `find.f11-fatal-commit-moves-back`, `wit.fatal`, `wit.fatal-commit`, `find.f4f-stale-failed-write`. |
| B02 | blocker | The recorded F15 trace took the lossy path while a record of the first turn was proof that nothing was saved. The code would have created a fresh session. | Fixed. The proof is now modelled as the code has it. F15 needs one failed CMS call. | `Decide` (`markerLossy`, `localProof`), `ProofRead`, `RecProof`, `rec`, `recp`, the sentinel's `sk` and `sf`. Cases `find.f15-*` with `BCms = 1`. Without it the configuration passes. |
| B03 | blocker | The counterexample of `find.f7-thrown-handoff` used a returned loss. It had no thrown handoff. | Fixed. | `Path_NoThrownHandoffDuplicate`. The log shows three thrown losses, no failed setup, the stale commit and the duplicate under the new key. |
| B04 | blocker | The counterexample of `find.f11-stale-lossy-delete` was finding F2. No case combined the key check with a refused resume. | Fixed. | `Path_NoStaleLossyDelete`; the case has one failed CMS call that denies the proof. Cases `fix.f1-hydrate-key-refuse` and `wit.recovery-adopts`. |
| B05 | blocker | The F8 traces closed a Stop but showed no holder that ran without it. "Only F8 remains" was wrong beside a failed CMS call. | Fixed. | `Path_NoHolderRunsPastStop`. Cases `find.f8-holder-runs-past-stop` and `find.f8-holder-runs-past-stop-main`. README section 5, F4 and F8. |
| B06 | blocker | A saved error adds nothing to the conversation. A warm start on its marker beside an absent head compared equal. | Fixed in the check. No case isolates it: where it applies, finding F2 already breaks P6. | `Decide`, third part of `ahead`. |
| B07 | blocker | P7 was checked at the activity's result. The text said "when the reply is delivered". | Fixed in the documents. The later window is a stated limit. | `promises.md`, README sections 4 and 10, module header. |
| B08 | blocker | A stale failed writeback can replace the give-up's error text while the state stays `error`. No check saw it. | Fixed. Finding F4e. | `Wb`, `errText`. `Path_NoStaleErrorText`. Case `find.f4e-stale-error-text`. |
| B09 | blocker | A Stop accepted after the last prompt was recorded for a prompt that does not exist. The check could then flag a stale attempt of the last prompt. | Fixed. | `StopAdd`: `stop.p` is the latest prompt that was dispatched. |
| B10 | blocker | An `it.fails` test could pass on an unrelated exception. Three bodies also asserted on results of the scenario. | Fixed. | `turn-consistency-findings.test.js`: each scenario and its readback run in `beforeAll`; each `it.fails` body is one assertion. |
| B11 | blocker | A round-1 row of this file kept the false timing sentence. | Fixed. | Round 1, Astra, row B02. |
| I01 | important | The status that a client sees was inferred. After a handoff the count is 0 while `error` is visible. | Partly. `error` is now allowed after a handoff. The status is still derived, which is a stated limit. | `ClientReadStatus`, `seen`. README section 10. |
| I02 | important | `giveup-index` was tested only on a saved session. On a new session it sends the next prompt to the lossy replay. | Fixed. | Cases `fix.f14-giveup-index-new`, `wit.giveup-index-lossy-replay`. README section 6, a note for the designer. |
| I03 | important | The manager's own look at the store is a separate read. A legacy restore can throw without a process death. | Limit. | Module header, "Not modelled". README section 10. |
| I04 | important | The findings named beside a left-out check read like a diagnosis of that configuration. | Fixed. They are labelled as examples. | Case notes, README section 4.1. |
| I05 | important | A rebind to another SDK version or model drops a live handle. The PR 455 statement did not say so. | Fixed in the documents. | README sections 10 and 11. Correspondence file, PR 455 section. |
| N01 | minor | Three rows and one sentence used names that the model no longer has. | Fixed. | Correspondence rows for the delete and for `ClientReadRow`. Plain-English version, section 8. |
| N02 | minor | "One to three failures" was wrong. The liveness result did not name its property. | Fixed. | README sections 4.2 and 10. Plain-English version, section 7. |

## Round 3, Carbon

| ID | Severity | Finding | Action | Evidence |
|---|---|---|---|---|
| R3-B-1 | blocker | Two comparison cases stopped at a shallower violation of the same check. No fix case had the key check beside a refused resume. | Fixed. Same as Astra B03 and B04. | The path checks and their cases. `fix.f1-hydrate-key-refuse`. |
| R3-I-1 | important | `LossyFail` joined steps of the activity and of the orchestration. Its write of `failed` is one more write with no fence. | Fixed. Same as Astra B01. The write is finding F4f. | `FailWrite`. Case `find.f4f-stale-failed-write`. README section 5, F4. |
| R3-I-2 | important | `giveup-index` on a new session causes a lossy replay with a false notice. One failed setup there fails the session. | Fixed. Same as Astra I02. | README section 6. |
| R3-I-3 | important | The F15 trace in the README left out the failed CMS call that the code needs. | Fixed. Same as Astra B02. | README section 5, F15. |
| R3-M-1 | minor | Two stale sentences: the issue 466 row of the plain-English version, and a round-1 row here. | Fixed. | Plain-English version, section 8. Round 1, Astra, row B02. |
| R3-M-2 | minor | F1 was missing beside one P5 check. One row of the code map lacked the failed delete. | Fixed. | README section 4. Correspondence row for the lossy replay. |

Carbon also noted that two handoff witnesses spent a failed setup. `wit.handoff-thrown` now needs three thrown losses and no failed setup.
`wit.handoff-returned` shows the handoff at a returned loss.

The counterexample of every `finding` and `known-bug` case was read again after round 3, in the logs of two full runs.
TLC with two workers does not report the same counterexample in every run.
The two runs were the model before and after three small edits. Of the 128 counterexamples that both runs have, 55 differed.
Most differences are the other worker or another order of independent steps. Four texts did not match a log, and all were corrected.

| Case | What the log showed | Correction |
|---|---|---|
| The case for issue 466 | Another order than the filed one | `find.f10-as-filed` pins the filed order with a path check |
| `find.f10-failure-hidden` | The client wrote `running` in one run and `idle` in the other | The note and the README give both |
| `find.f10b-read-clears-running-turn` | A retry that succeeds, not a give-up | The step list of F10b follows the log |
| `find.f4f-stale-failed-write` | The retry wrote `failed`, and the stale pre-turn update replaced it | The note and the README give both orders |

The notes of five cases were reworded after the last run. The reworded case table generates the same 184 settings files as the run used.
One SHA-256 over all 184 files was compared, and the model file and `cases.tsv` are the same too.

## What round 1 changed

| Item | Round 1 head | After round 1 |
|---|---|---|
| Model | One number for prompt and turn index. Recovery and lossy replay in one step. Reader and writer of the client in one step. | Three numbers. `Recov`, `Lossy`, `OpenFail`, `ClientRead`, `ClientWrite` are separate. The orchestration's write can fail. |
| Checks | 17 promise checks | 21 promise checks, two known-bug checks and 13 witnesses |
| Cases | 80 | 106 |
| Findings | F1 to F10 | F1 to F13. F11 is new and has high impact. F5 is reachable on a new session without a lost lock. |

## What round 2 changed

| Item | Round 2 head | After round 2 |
|---|---|---|
| Model | One client read. A reset whose delete always works. A lossy replay that always recreates the session. | Two client reads. A delete that can fail. `LossyFail`. A new key at the thrown handoff. |
| Checks | 21 promise checks | 24 promise checks; P6 and P7 are stricter; P5 has one check for the row and one for the head |
| Cases | 106 | 170; every left-out check has its own case that records the violation |
| Findings | F1 to F13 | F1 to F15. F14: a stray Stop. F15: a half-extracted legacy restore is trusted. F11 has three ways in and a form that breaks P2. |

## What round 3 changed

| Item | Round 3 head | After round 3 |
|---|---|---|
| Model | A free choice between "fresh by design" and the lossy replay. One step for a lossy replay that cannot create the session. | The proof is modelled: the sentinel's key and fresh mark, the record of the turn before, and a read that can fail. `LossyFail` and `FailWrite` are separate, and the fatal error can be committed. |
| Checks | 24 promise checks | The same 24; P6 and P5 are stricter. Six path checks pin a counterexample to the path that its finding names. |
| Cases | 170 | 184; six findings use a path check |
| Findings | F1 to F15 | F4e and F4f are new, of the F4 class. F11 has a form where the fatal error replaces the snapshot. F15 needs one failed CMS call. |
| Tests | Setup and readback inside the `it.fails` bodies | Setup and readback in `beforeAll`; one assertion per `it.fails` body |

## Open after round 3

No fourth round was run. The table lists what a reader must not take as reviewed or as closed.

| Item | State |
|---|---|
| The answers to round 3 | Checked by TLC and by reading each named trace. No reviewer has seen the changed model, the new cases or the new text. |
| The published status (Astra I01) | Still derived. A trace of F10, F10b or F10c can use `error` or `running` where the code published the other. |
| The manager's own store read; a restore that throws (Astra I03) | Not modelled. Both are listed as code paths that can break P1, P3 or P6. |
| A reply after the activity's result (Astra B07) | Not modelled. P7 ends at the activity's result. |
| A warm start on a saved error beside an absent head (Astra B06) | The check flags it. No case shows it alone. |
| The proof of "nothing was saved" | Modelled without transcript epochs and without the record of a cancelled attempt. |


## Issue 520: the model moved to the fixed code

Issue 520 fixed findings F2 and F11 in the code. The three review rounds above were on the code before that fix.
This section lists what changed in the packet and what no reviewer of those rounds has seen.

| Item | Change |
|---|---|
| The model | The proposed fixes `lossy-guard` and `first-reset` became the mode flags `F520a` and `F520b`, TRUE on the bound code. Four ghost marks and five witnesses show that the new paths are reached. |
| The cases | Every `find.f2-` and `find.f11-` case expects a pass now (group `fixed`). Each has an `old.520-` twin with the flags off that expects the violation. Three more twins turn one flag off. |
| The cases that needed the old behavior | `wit.lossy-replay`, `wit.fatal`, `wit.fatal-commit` and `find.f4f-stale-failed-write` got configurations where nothing is stored, because the lossy replay starts only there now. |
| The left-out checks | Derived again by runs. Each check that a promise case leaves out still has its own case that shows the violation. |
| New findings | F16: a first-turn reopen drops what a given-up first prompt saved. F17: a folder that a crashed restore left is trusted on a reused session id. F18: a stale first attempt deletes a turn saved under a new key at the same turn index. Each is older than issue 520 and has a comparison case on the code before it. |
| The code map | Re-bound to the commit of issue 520's code. The rows of `Open`, `OpenFail`, `DiscardFail`, `Recov`, `Lossy` and `LossyFail` were written again; the other rows moved by the line shifts. |
| The review of the pull request, round 1 | It found that the reset rule alone left the snapshot of an earlier use of a session id in the store (a restarted system session keeps its id). A first turn that saved nothing then let the next turn resume that conversation. The model could not see it: no configuration had a stored snapshot at a first turn. |
| The answer | The code got the first-turn discard (README, section F2). The model got the constant `Reuse0`, the action `DiscardFail`, the check `Inv_NewSessionStartsFresh`, the cases `tc.reuse`, `tc.reuse-legacy` and `find.f2-reused-id-stale-first-attempt`, the fault `no-first-discard` and the witness `wit.520-first-turn-discards`. The fault shows that the new check sees the reviewer's path. |
| What the runs then showed | A first design of the discard had no condition on the row. TLC found that a stale first attempt then deleted a later turn's save (`Inv_SavedTurnKept` in `tc.stale-attempt-new-safe`). The condition `Current` closed it. F17 and F18 are what remains, and both exist on the code before issue 520. |

The review of this change is the review of the pull request of issue 520. Its findings and answers are in `docs/botdocs/issue-520/implementation-report.md`.
