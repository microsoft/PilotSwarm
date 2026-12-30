# ToolsSandbox Formal Models

This folder holds TLA+ specifications and TLC case tables for PilotSwarm `ToolsSandbox`. The core models are provider-neutral. The named checkout model covers the example repository service.

## Modules

- **`ToolsSandboxLifecycle.tla`**: Models dedicated and shared sandbox rows, member bindings, and multi-scope cleanup rows. Covers external acquire/release races, session purge, retention races, confirmed loss, and retirement.
- **`ToolsSandboxOver.tla`**: Runs on top of `ToolsSandboxLifecycle.tla` and adds the end of a sandbox: when its provider hears that everything that belongs to it can go.
- **`ToolsSandboxCallEnd.tla`**: Models how a command ends and when its folder is free again. It has turns that start again, a Stop, outages, a lost pod and the Cleanup pass.
- **`ToolsSandboxSaveLock.tla`**: Models the lock of a write that runs outside every pod, such as a file save of the portal.
- **`ToolsSandboxStart.tla`**: Models a start that does not end well: the provider refuses it for good, another attempt takes it over, or its process dies.
- **`ToolsSandboxMembers.tla`**: Models several sessions in one sandbox: equal call numbers, two roles, a move to another Worker, and new tool definitions.
- **`ToolsSandboxPodChange.tla`**: Models a pod that is replaced while a Worker looks at the commands of its session, at the start of a turn.
- **`ToolsSandboxCleanupDriver.tla`**: Checks singleton admission, manager recovery, admin control and rolling upgrades.
- **`ToolsSandboxCleanupPass.tla`**: Checks concurrent native activities, lease transfer and completion of one eligible stop.
- **`ToolsSandboxNamedCheckout.tla`**: Checks the example service's checkout ownership, recovery and Worker mount leases.
- **`ToolsSandboxWriterCommitWindows.tla`**: Checks the file-system and lease steps of a Worker-side save into a Windows sandbox checkout: case checks, the temp file, the three-step lease fence, `link` plus `unlink`, `rename`, the three-call fresh identity reads and the case rollback, against stale reads, renames aside and back, 64-bit ids and lost replies.
- **`ToolsSandboxCatalogDiscovery.tla`**: Refines provider-owned built-in discovery (`getExecutorCapabilities`), pinned profile identity (`builtInFamiliesDigest` vs legacy Windows `builtInToolsDigest`) against per-turn grant-restricted invocation catalogs, unfamiliar tool writer-lease enforcement, approved control routing, legacy ceiling preservation, and discovery-independent recovery and release.
- **`ToolsSandboxDefinitionDrift.tla`**: Checks one tool call of a turn whose sandbox starts with a newer image: a tool that became a writer holds the checkout, old input never runs, a read-only caller never writes, the provider gets the tool list of the running image, and the session goes on.
- **`ToolsSandboxScript.tla`**: Checks the script steps of one Workflow in a sandbox: two Workers, one pod, delayed starts, lost leases, a dead Worker, a cancelled run and the time limit of a step.
- **`ToolsSandboxFolderChange.tla`**: Checks a Dedicated session whose folders change while its pod runs: a command runs only in its own folders, one pod exists, no command is ended, and the new folders are reached.
- **Companion extensions in existing folders**:
  - `../session-consistency/TurnConsistency.tla` (`SbxKind`, Promise A on the single-session turn loop).
  - `../workflow/resurrection/SessionResurrection.tla` (batch `rs4`, Promise B on `cms_create_session` restoration and binding enforcement).
  - `../workflow/tool-invocation/WorkflowToolInvocation.tla` (`DeliverResult`, Promise C on shared execution callbacks).

Plain-English promises live in [`promises.md`](promises.md). Code correspondence and formal findings live in [`CORRESPONDENCE-tools-sandbox.md`](CORRESPONDENCE-tools-sandbox.md).

The commit IDs in this folder name development commits. They were combined into one commit for publication, so this repository does not contain them.

## Running and Checking the Packet

Generate no committed `.cfg` files. `gen-cases.py` writes `cases.json`, `cases.tsv`, and `tlc-templates.json`.

```bash
python3 gen-cases.py
./check-packet.sh
TLA_TOOLS=/path/to/tla ./run-tlc.sh
python3 ../tlc_cases.py clean .
```

To run only the named checkout cases, use `TLA_TOOLS=/path/to/tla ./run-tlc.sh results-named ToolsSandboxNamedCheckout`.
The second argument selects an exact module name. Without it, the runner checks all modules.
Compare `executions.tsv` and each `tlc.log` with `expected` in `cases.json`. The runner's exit status alone is not a verdict.

The tables below give the number of distinct states. For a case that must pass, this number is the same in every run. For a case that must fail, TLC stops at its first find, so the number differs from run to run.

## Start folder of a Windows session and the "Tool sandboxes" flag

Section 6b of `ToolsSandboxLifecycle` (scenario `start-folder`) covers the folder that a new Dedicated session is saved with.
Preparing the folder and saving it are separate steps. Between them the default sandbox can change, the owner's mapping can be revoked, and the creator can crash.
A committed reply can be lost; the caller then repeats the creation.

The scenario also covers the owner's flag "Tool sandboxes" (`sessions.tools_sandbox`), which decides if a new session may get a sandbox.
The flag starts on or off and changes up to twice, at any moment. The client checks it before it asks the provider, and the transaction reads it again and decides.
With the flag off, a default sandbox gives a Worker session, and an explicit sandbox is refused. A deleted session that is created again without a choice is refused too if it had a sandbox. If the flag cannot be read, the creation is refused and can be tried again.

The scenario runs alone, so the settings and state counts of the other cases do not change.
It does not model a session without an owner (no default applies to it), named Shared sandboxes, children, a folder that the user names, folder changes other than a clear, the folders and commands of a Worker session, or the pane's short cache and last verified view.

| Case | Expected | Distinct states |
|---|---|---:|
| `tsbx.start.safe` | PASS | 38,836 |
| `tsbx.start.fault.worker-defaults` (the behavior before this change) | `Inv_Start_WindowsNeverGetsLinuxFolders` | 327 |
| `tsbx.start.fault.default-not-rechecked` | `Inv_Start_WindowsNeverGetsLinuxFolders` | 1,655 |
| `tsbx.start.fault.refusal-falls-back` | `Inv_Start_RefusedOwnerNeverGetsFolder` | 314 |
| `tsbx.start.fault.repeat-rewrites-folder` | `Inv_Start_SavedChoiceIsKept` | 503 |
| `tsbx.start.fault.list-skips-provider` | `Inv_Start_RefusedOwnerNeverGetsFolder` | 1,839 |
| `tsbx.start.fault.list-restores-cleared` | `Inv_Start_ClearedFolderStaysCleared` | 1,798 |
| `tsbx.start.fault.flag-read-by-client-only` | `Inv_Start_FlagOffNeverGetsSandbox` | 966 |
| `tsbx.start.fault.unreadable-flag-is-off` | `Inv_Start_SandboxNeverBecomesWorker` | 104 |
| `tsbx.start.fault.restore-skips-flag` | `Inv_Start_FlagOffNeverGetsSandbox` | 5,917 |
| `tsbx.start.wit.listed-without-compute` | `W_NoStartFolderListedWithoutCompute` | 891 |
| `tsbx.start.wit.second-preparation-saved` | `W_NoSecondPreparationSaved` | 5,737 |
| `tsbx.start.wit.changed-default-then-repeat` | `W_NoChangedDefaultThenRepeatedCreate` | 3,599 |
| `tsbx.start.wit.flag-change-decided-by-commit` | `W_NoFlagChangeDecidedByCommit` | 887 |
| `tsbx.start.wit.unreadable-flag-refused` | `W_NoUnreadableFlagRefused` | 122 |

Run on 2026-12-23, TLC 2.19. Failing cases stop at the first violation, so their counts can vary.

## Named sandbox checkouts

`ToolsSandboxLifecycle` treats workspace release as ending a hold and permanently closing a sandbox ID.
`ToolsSandboxNamedCheckout` checks the steps behind that abstraction. It does not model ordinary session clones or the CMS writer lease.

The 59 `tsbx.named.*` cases cover seven independent views. Each has one exhaustive safety case.
The 28 fault controls must violate the specified invariant. The 24 witnesses must reach the state that their negated invariant forbids.

| View | Bound and question |
|---|---|
| `Spec` | One reservation, two generations and two mount receipts. Can a queued operation act on an obsolete record? |
| `RemovalSpec` | One folder, one replacement and one restart. Can removal touch another folder or lose track of a partial removal? |
| `MoveSpec` | Install or removal, one rename and one crash. Can the service verify the destination or safely undo the move? |
| `LeaseSpec` | Two turns. Can a late callback or a delayed delete end the newer lease? |
| `ReceiptSpec` | Two acquisitions in one turn, one or two Workers. Can skewed clocks, replay or a lost answer displace the latest receipt? |
| `HoldSpec` | Two callbacks for the first attachment. Does the second same-turn attachment stay protected until the session ends? |
| `WindowSpec` | Forty grants, a day and a restart. Can the first request obtain a new lease by replay? |

The views assume one service process per root and atomic, durable state-file replacement.
They treat folder identity, publication evidence, Worker liveness and the host's end-of-session notice as inputs.
They do not prove Git inspection, filesystem behavior, authentication or eventual deletion.
An ambiguous release or a lost reply can leave a lease until session end, Worker death or expiry.

## Windows commit path of a Worker-side save

`ToolsSandboxSaveLock` has one step for the look at the lock (`LookAtLock`) and one for the rename (`Rename`).
`ToolsSandboxWriterCommitWindows` checks the steps behind that abstraction in `writeManagedFileAtomicNoFollow` (`packages/sdk/src/managed-file-write.ts`) and its fence `assertArtifactLeaseStillHeld`.
`Mode = "windows"` is `windowsCaseCheck` true. `Mode = "linux"` is the rename path, which must make the calls of `cc094c7` and no others.
`CodeVersion` selects the code:

| `CodeVersion` | Code | Change |
|---|---|---|
| `pre-fix` | `f0e8d9cf0` | `EOPNOTSUPP`, `ENOTSUP`, `ENOSYS` from `link` fall back to `rename`. `EEXIST` refuses. |
| `fixed` | `1a41b51aa` | Those codes refuse. `EEXIST` compares the destination's (`dev`, `ino`) with the temp file. Any `lstat` error counts as not ours. |
| `final` | `2e16ee000` | As `fixed`, but an `lstat` error other than `ENOENT` is rethrown (unknown outcome). |
| `r2` | fold-in `1ad2a8b0d` | Round 2: a rollback unlink error returns an unknown outcome (M02). The rollback identity check, and the check that confirms a negative `EEXIST` identity, open the name and `fstat` it (M03). The Windows pre-commit `lstat` runs before the fence (M03). Linux skips `fstat(tmpFd)` (M04). Identities are JavaScript numbers. |
| `r3` | `2f5961a3e` (`1ad2a8b0d` + `3b127df33` tests + `2e4fa35ea` fix + `2f5961a3e` comments) | As `r2`, with exact identities: every compared (`dev`, `ino`) is read with `{ bigint: true }` (M17). |
| `proposed` | r4: `866759d5a` (`2f5961a3e` + `7e6c434fe` RED test + `5697af761` fix + `866759d5a` P10 test) | As `r3`, but a failed post-create case check never rolls back by name: the new file is kept and reported written, case-ambiguous (`writeCommitted: true`). This is the release candidate. |
| `followup` | `2a76da5b4` and `64abd8850`, on `r3`, not in the release | As `r3`; after a negative `EEXIST` check, refuse only when the temp inode has no other name (link count 1), otherwise unknown (M18). |

Each action is one system call, one database read, or one decision on a reply.
The temp file is five calls (`TmpOpen`, `TmpWrite`, `TmpSync`, `TmpStat`, `TmpClose`), the fence is two (`FenceLook`, `FenceDecide`), and each fresh identity read is three (`EexistFreshOpen`/`RbOpen`, `EexistFreshStat`/`RbStat`, `EexistFreshClose`/`RbClose`): the descriptor keeps the file that the open reached, and close errors are ignored.
Between any two actions another writer can create, replace, delete or symlink the destination, put a directory there, rename it aside and back (`ForeignPark`, `ForeignRestore`), or add a name that differs only by case.
The lease row can be gone, or another holder can have it. After the final lease read that needs a stall (`AllowFenceResidual`).
The writer can crash between any two actions. Every call can fail. `open`, `link`, `rename` and `unlink` can succeed and lose the reply. The reply to the look can arrive after the row changed.
With `StaleReads`, an `lstat` can return the client's cached view of the name. With `LargeFileIds`, file ids reach 2^53, where JavaScript numbers alias.

| Promise | Invariant |
|---|---|
| W1 A save reported as written was written. The writer never removes a file that it reports as written. Exception: another process writes to this save's temp name. | `Inv_W1_ReportedWriteWasWritten` |
| W2 A refused save left none of its content under the destination name at the final check behind the refusal: for an `EEXIST` refusal, its last fresh read; for a rollback refusal (`r3` and earlier), its unlink; otherwise at and after return. (Contract after M18, accepted 2026-12-20.) | `Inv_W2_RefusedWriteLeavesNoContent` |
| W2a (former W2, not promised at `proposed`) None of a refused save's content is ever under the destination name after the refusal. | `Inv_W2a_RefusedWriteLeavesNoContentEver` |
| W3 A save that found no file never replaces a file that another writer created after the check. | `Inv_W3_NoClobberOfConcurrentCreate` |
| W4 No commit after the lease is lost, except when the loss falls after the final lease read and only the commit call follows it. | `Inv_W4_NoCommitAfterLeaseLossBeyondStall` |
| W5 The writer never removes another writer's file (`proposed`, r4: there is no rollback unlink). | `Inv_W5_NeverRemovesForeignFile` |
| W5x (`r3` and earlier, which roll back by name) The case rollback removes another writer's file only when that writer acts between the identity read and the unlink. | `Inv_W5x_RollbackRemovesForeignOnlyInWindow` |
| W6 A returned save leaves no temp file unless a temp-file call or an unlink of the temp file failed. Only a crash leaves one otherwise. | `Inv_W6_TempLeftOnlyAfterCrashOrFailure` |
| L1 On Linux a save makes only the calls of `cc094c7`. | `Inv_L1_LinuxCallsAsCc094c7` |

Caller mapping (`CallerLease`): each outcome ends the write, so each outcome releases the lease. `ok` and `ambiguous_committed` (`writeCommitted: true`) are told as saved, `refused` (`PATH_OUTSIDE_WORKDIR`) and `busy` (`WORKSPACE_BUSY`) as refused. `failed`, and `refused_held` for an unsupported link (`ARTIFACT_READ_FAILED`), are told as an unknown outcome.

The 64 `tsbx.wcw.*` cases run on `proposed` (r4) unless their name starts with `r2.`, `r3.`, `final.`, `fixed.`, `prefix.` or `followup.`, or a witness names `r3` in its note (the rollback witnesses: the rollback exists only at `r3` and earlier). TLC 2.19, exhaustive, fresh run of model `939b78824` in a capped T3 pod on 2026-12-20 03:55Z-04:00Z; all 64 match their expected verdict (25 passes, 39 expected violations).

| Group | Cases |
|---|---|
| Release guarantees (`proposed`) | `proposed.windows-safe` (53,150 distinct states), `proposed.windows-safe-wide` (four foreign actions, 577,333), `proposed.link-unsupported` (35,095), `proposed.linux-safe` (12,703), `proposed.check.precommit-lstat-redundant` (55,705), `proposed.check.replaced-after-open` (three foreign actions, strict W5, 205,456). File ids at 2^53, stale `lstat` views, renames aside and back, lost and replayed replies and lease changes are all enabled. |
| Controls | `proposed.linux-rename-clobbers`; nine faults, each breaking only its own promise, with an isolation pass each (new: `fault.alias-eexist` breaks W1, `fault.alias-rollback` breaks W5). |
| Scope, exception and residual | `proposed.find.existing-file-last-writer-wins`; `proposed.exc.tmp-name-replaced` and its isolation pass; `proposed.find.m18-refused-then-restored` and `r3.find.m18-rollback-refused-then-restored` (W2a, the M18 residual). |
| Findings at `1ad2a8b0d` | `r2.find.m17-alias-eexist` (W1), `r2.find.m17-alias-rollback` (W5); control `r2.find.m17.control` passes with small ids. |
| Findings at `2e16ee000` | `final.find.m02-rollback-unlink-reply-lost` (W1), `final.find.m03-stale-negative-after-replay` (W2), `final.find.m03-stale-positive-rollback` (W5), `final.find.m03-fence-window` (W4), `final.find.m04-linux-fstat` (L1); two controls without stale reads; `final.find.others`, `final.find.linux-others`. |
| Earlier findings | formal-finding-6, -7, -8 at `pre-fix` and `fixed`, with isolation passes over W2, W3, W5, W6. |
| Follow-up | `followup.windows-safe` (on `r3`): with the link-count check W2a holds on the `EEXIST` path with two foreign actions. It does not cover the `r3` rollback variant (`r3.find.m18-rollback-refused-then-restored`), which needs three, and which r4 removes. |
| Witnesses | Thirteen, each reached: concurrent create refused, unsupported link refused (now `refused_held`), crash between link and unlink, stalled commit after lease loss, rollback removed own file, unlink residual, own link recovered after `EEXIST`, rollback reply lost answered as unknown, stale read then written, other holder refused, replacement after the rollback's open (M03), unsupported link held (M19), parked link answered unknown (follow-up). |

Findings:

- **formal-finding-6** (`pre-fix`, closed at `1a41b51aa`). If `link` answers `EOPNOTSUPP`, `ENOTSUP` or `ENOSYS`, the code falls back to `rename`, and W3 fails (`prefix.link-unsupported-fallback-clobbers`).
- **formal-finding-7** (`pre-fix`, closed at `1a41b51aa`). A replayed `EEXIST` after our own link is reported as a refusal while the file is in place. W2 fails (`prefix.link-replay-eexist-refuses-own-file`).
- **formal-finding-8** (`fixed`, closed at `2e16ee000`). After a replayed `EEXIST`, an `lstat` error other than `ENOENT` counts as "not ours". W2 fails (`fixed.find.eexist-lstat-error-refuses-own-file`).
- **formal-finding-9** (M02, `final`, closed at `1ad2a8b0d`; same finding as `2cdf1d242`). The case rollback unlinks this save's file and loses the reply; the save reports `writeCommitted: true`. W1 fails (`final.find.m02-rollback-unlink-reply-lost`).
- **formal-finding-10** (M03, `final`, closed at `1ad2a8b0d`). A replayed `EEXIST` meets a cached negative `lstat`; the save is refused while its file is in place. W2 fails (`final.find.m03-stale-negative-after-replay`).
- **formal-finding-11** (M03, `final`, closed at `1ad2a8b0d`). The rollback `lstat` returns the cached identity of this save's file after another writer replaced it; the unlink removes the other writer's file. W5 fails (`final.find.m03-stale-positive-rollback`).
- **formal-finding-12** (M03, `final`, closed at `1ad2a8b0d`). On Windows the pre-commit `lstat` ran after the final lease read. W4 fails (`final.find.m03-fence-window`).
- **formal-finding-13** (M04, `final`, closed at `1ad2a8b0d`). Linux calls `fstat(tmpFd)`. L1 fails (`final.find.m04-linux-fstat`).
- **formal-finding-14** (M17, `r2`, closed at `2e4fa35ea`). File ids that differ only at or above 2^53 compare equal as JavaScript numbers. A real `EEXIST` on another writer's file is reported as written (W1 fails, `r2.find.m17-alias-eexist`), or the rollback removes another writer's replacement (W5 fails, `r2.find.m17-alias-rollback`). The same comparison guarded the P17 removal of a created directory (outside this model; RED test `R3-ID2`). Control: with small ids `r2` keeps every promise (`r2.find.m17.control`).
- **formal-finding-15** (M18, `proposed`, documented residual; follow-up on its own branch). Our link replays as `EEXIST`; another writer renames it aside; both identity reads find nothing; the save returns a refusal; after the return the writer renames our file back, so it is under the name after the refusal. W2a fails (`proposed.find.m18-refused-then-restored`); W2, narrowed to the final fresh check, holds. The follow-up's link-count check keeps W2a (`followup.windows-safe`).
- **formal-finding-17** (silent data loss, `r3`, closed in r4 at `5697af761`). The case rollback's fresh open reaches our file; another writer atomically replaces the name with its only copy; `fstat` still sees our inode; the unlink by name deletes the other writer's file, and the save returns `writeCommitted: false`. W5 fails (`r3.find.replaced-after-rollback-open`). r4 keeps the case-ambiguous file and reports it written; `proposed.check.replaced-after-open` passes with three foreign actions.
- **formal-finding-16** (M19, model). The unsupported-link refusal is `refused_held`, not `refused`: the caller holds the lease (`wit.unsupported-held`). No code change.

M03 (round 2 review): the fresh reads are three calls each. Another writer can replace the name between the rollback's `open` and its `unlink`; the descriptor still names this save's file, so the unlink removes the replacement (`wit.replaced-after-rollback-open`, at `r3`). That was formal-finding-17; r4 removes the rollback, so W5 has no window at all. The outer residual (`stalled` of `ToolsSandboxSaveLock`) starts at the fence's lease read.

A look without an answer refuses `WORKSPACE_BUSY`: nothing was changed.
When the first check found a file, the save replaces whatever has the name at commit (last writer wins, `proposed.find.existing-file-last-writer-wins`).
A crash between `link` and `unlink` leaves the file and one temp file (`wit.crash-between-link-and-unlink`). The lock of the dead process ends by its age (`ToolsSandboxSaveLock`).

Documented exception (temp name ownership): the temp name is `.<leaf>.ps-<12 hex>.tmp`, created with `O_EXCL`. No other PilotSwarm writer touches it. A process that writes to it before the commit (`AllowTmpReplace`, for example the sandbox agent on the same share) gets its bytes reported as this save's (`proposed.exc.tmp-name-replaced`). Every other promise still holds. That process can overwrite the destination right after the commit anyway, so the exception gives it no new power.

Assumptions of the fix (environment, not code): the save runs in the Linux Worker on its NFSv4.1 mount of the file server (as tested: `nfsvers=4.1,hard,lookupcache=positive,nconnect=4,rsize/wsize=1MiB,acdirmin=1,acdirmax=1`, no `nocto`).
- `open()` revalidates: close-to-open consistency (no `nocto`) sends a GETATTR on every open, so a fresh read sees the server's current entry; `lstat` can still come from the attribute cache (`StaleReads`).
- Inode numbers are server fileids: the Linux NFS client reports the NFSv4 `fileid` attribute as `st_ino`, so (`dev`, `ino`) read as bigint identifies a file on that export.
If either fails (for example a `nocto` mount, or an SMB mount with `noserverino`), W2 and W5 fall back to the stale-read findings above. Each destination must check its mount options; the code does not guarantee them.

The model does not cover the parent directory walk, directory creation and its rollback (the P17 directory identity is covered by RED test `R3-ID2` only), file contents beyond "ours or not", staleness of the case-check `readdir`, inode reuse, hard links made by another writer, the lease protocol or the caller's lease finalization (only the outcome mapping).

## A newer image during a turn

`ToolsSandboxCallEnd` and `ToolsSandboxMembers` have only calls that write. `ToolsSandboxDefinitionDrift` covers where the class comes from.
A turn opens with the definitions of one image. The sandbox can start later in the turn, also more than once in one call, and then runs a newer image. The second and the third image have the same revision: the operator forgot to raise it.
The model has one tool, one call at a time and one checkout that another session can lock. Images have any class and one of two inputs.
A provider refuses a tool list with a tool that the running image does not have. The model does not cover a lost call, or the retry of a recorded call, which needs the same `startId` and so the same image.

| Case | Expected | Distinct states |
|---|---|---:|
| `tsbx.drift.safe` | PASS | 734,016 |
| `tsbx.drift.fault.class` | `Inv_Drift_WriterHoldsCheckout` | 47,510 |
| `tsbx.drift.fault.input` | `Inv_Drift_InputFitsImage` | 46,503 |
| `tsbx.drift.fault.reader` | `Inv_Drift_ReaderNeverWrites` | 47,563 |
| `tsbx.drift.fault.checked-once` | `Inv_Drift_WriterHoldsCheckout` | 299,083 |
| `tsbx.drift.fault.frozen` | `Live_Drift_SessionGoesOn` | 186,415 |
| `tsbx.drift.fault.old-list` | `Inv_Drift_ListFitsImage` | 15,404 |
| `tsbx.drift.fault.revision-only` | `Inv_Drift_WriterHoldsCheckout` | 74,082 |
| `tsbx.drift.wit.raised-class` | `W_NoRaisedClass` | 47,587 |
| `tsbx.drift.wit.reader-refused` | `W_NoReaderRefused` | 27,711 |
| `tsbx.drift.wit.refusal-then-run` | `W_NoRefusalThenRun` | 231,566 |

Each fault case takes out exactly one check.

Run on 2026-12-25, TLC 2.19. Failing cases stop at the first violation, so their counts can vary.

## How a command ends

`ToolsSandboxCallEnd` has one session with its turns and pods, and another session that wants the same folder. The row of a call has two facts and one mark:

| Field | Question | Who reads it |
|---|---|---|
| `end` | How did it end? A result, cut, or never started | The agent and the portal |
| `tree` | Can a process of it still write? | The lock of the folder |
| `mark` | Was its end ordered? | Whoever asks the pod about it, and a turn before it waits |

The rules are a list in the module (`AllRules`). Each fault case takes out exactly one rule (`Without`), and one promise breaks. `World` says what can go wrong in a case.

- **No answer writes nothing.** The turn asks again, and after the turn the Cleanup pass asks.
- **Only the confirmed release of a pod is a proof** for a command whose process nobody can see. A report that the pod is lost only starts its stop.
- **A turn waits only for its own commands,** and only for those whose end nobody ordered.
- **The write that ends a turn for good orders the end of its commands.** This is true for a normal end, a Stop, and a turn that is given up because its Worker is gone. This write is repeated until it succeeds, so the order is not lost.
- **The agent reads what is known.** While a process of a cut command can still write, it reads "it may still run". When its pod goes away, a command first waits for the confirmed release, and then it reads "cut". The call closes its row itself only when the release does not come in time. The model allows both orders, so this choice changes no promise.
- **Only the attempt that runs the turn starts commands.** A Worker that lost the turn and does not know it yet can record a call until the next attempt starts, and that attempt finds it. After that, the call is refused.
- **A call that is recorded after its run was over is not sent.** It closes its own row as "never started". The write that ended the turn could not see this row.
- **Who stops waiting closes the row.** The one who ordered an end waits a short time for it, and a call that has to answer does too. Then the row says that the command may still run. The lock and the mark stay. If the one who gave the order died, the Cleanup pass closes the row.
- **The end of a turn is an order, a cut is not.** When a Worker stops in an orderly way, its commands go on, and the next attempt takes their results.
- **A folder that is refused for good ends the turn like every other end,** also when this attempt never began. The refusal is the answer to the person, and it orders the end of the commands of the earlier attempts.
- **A turn that waits keeps its name.** A folder or a budget can refuse an attempt for a while. The next attempt has the same name, so it finds what the turn already ran.
- **A name ends with its turn.** A turn that worked, was stopped or failed for good leaves its name to nobody, and a new conversation ends the turn that waits. If the held message comes again, the new turn has its own name. The model also gets the list of what the earlier turns ran for the message. After a turn that failed for good, the next turn always gets this list, because a command of it can have ended while nobody listened. If that next turn is stopped, or its folder is refused, the turn after it gets the list too: no conversation has it yet. A stopped turn itself leaves no name. A Stop, a time limit and the wait before the turn look only at the own name.
- **The end of a turn also ends each command of the session that still waits,** also one of an earlier turn. Turns of a session run one after the other, so nobody waits for such a command. Without this order it would keep its pod for ever. This write can also come late, from a Worker that lost the turn. Then it ends nothing of a newer attempt or a newer turn.
- **The idle stop may end a pod** when nobody waits for a command in it.
- **A finished command loses its arguments and its result only when no turn needs them.** A turn that ended well has them in a saved conversation. The row stays, so nothing runs a second time.

A command does not have to end by itself. The fairness covers only PilotSwarm, the cluster and the connection.

The model has no clock and no queue. It also does not have scripts (`ToolsSandboxScript`), a delete or a restore of the session (`ToolsSandboxLifecycle`), and calls of the portal.

| Case | Expected | Distinct states |
|---|---|---:|
| `tsbx.end.safe` | PASS | 37,829,769 |
| `tsbx.end.live` | PASS | 47,087 |
| `tsbx.end.live-kept` | PASS | 1,302,984 |
| `tsbx.end.live-ended` | PASS | 31,660 |
| `tsbx.end.safe-late` | PASS | 190,150 |
| `tsbx.end.live-restart` | PASS | 87,396 |
| `tsbx.end.live-refused` | PASS | 384,677 |
| `tsbx.end.fault.refusal-ends-turn` | `Live_NoCommandWithoutTurn` | 1,366 |
| `tsbx.end.safe-held` | PASS | 602,370 |
| `tsbx.end.live-held` | PASS | 13,443 |
| `tsbx.end.safe-late-end` | PASS | 408,833 |
| `tsbx.end.fault.late-end-spares-newer` | `Inv_OnlyAnOrderEnds` | 64 |
| `tsbx.end.safe-empty` | PASS | 392,070 |
| `tsbx.end.safe-empty-pods` | PASS | 14,428,905 |
| `tsbx.end.fault.empty-told` | `Inv_ModelKnowsItsCalls` | 196 |
| `tsbx.end.fault.empty-told-held` | `Inv_ModelKnowsHeldWork` | 1,185 |
| `tsbx.end.wit.empties` | `Wit_Empties` | 97 |
| `tsbx.end.fault.name-ends-with-turn` | `Prop_ServersOfOthersStay` | 12,542 |
| `tsbx.end.fault.earlier-names-listed` | `Inv_ModelKnowsHeldWork` | 740 |
| `tsbx.end.fault.failed-turn-told` | `Inv_ModelKnowsFailedTurn` | 216 |
| `tsbx.end.safe-three-turns` | PASS | 109,738 |
| `tsbx.end.fault.stop-keeps-names` | `Inv_ModelKnowsFailedTurn` | 1,329 |
| `tsbx.end.wit.names-outlive-a-stop` | `Wit_NamesOutliveAStop` | 9,060 |
| `tsbx.end.fault.end-takes-all` | `Live_NoCommandWithoutTurn` | 3,697 |
| `tsbx.end.fault.held-keeps-name` | `Inv_ModelKnowsItsCalls` | 248 |
| `tsbx.end.live-kept-one` | PASS | 15,187 |
| `tsbx.end.live-late` | PASS | 211,431 |
| `tsbx.end.fault.ended-session-orders` | `Live_EndedSessionLeavesNothing` | 153 |
| `tsbx.end.fault.turn-is-its-start` | `Live_NoCommandWithoutTurn` | 436 |
| `tsbx.end.fault.late-result` | `Inv_ResultIsKept` | 567 |
| `tsbx.end.fault.ask-on` | `Live_FolderGetsFree` | 160 |
| `tsbx.end.fault.mark-first` | `Inv_WaitsInVainOnce` | 59 |
| `tsbx.end.fault.mark-again` | `Live_StopArrives` | 688 |
| `tsbx.end.fault.own-only` | `Live_MessageReachesModel` | 4,605 |
| `tsbx.end.fault.list-of-calls` | `Inv_ModelKnowsItsCalls` | 47 |
| `tsbx.end.fault.marked-no-wait` | `Inv_WaitsInVainOnce` | 72 |
| `tsbx.end.fault.over-turn-ends` | `Live_NoCommandWithoutTurn` | 440 |
| `tsbx.end.fault.order-lost` | `Live_NoCommandWithoutTurn` | 432 |
| `tsbx.end.fault.early-end` | `Live_NoCommandWithoutTurn` | 244 |
| `tsbx.end.fault.newest-attempt-orders` | `Live_NoCommandWithoutTurn` | 503 |
| `tsbx.end.fault.late-call-unsent` | `Live_NoCommandWithoutTurn` | 243 |
| `tsbx.end.fault.old-attempt-beside-new` | `Inv_ModelKnowsItsCalls` | 24 |
| `tsbx.end.fault.cut-is-no-order` | `Inv_OnlyAnOrderEnds` | 56 |
| `tsbx.end.fault.ender-closes` | `Live_StoppedCommandHasAnEnd` | 153 |
| `tsbx.end.fault.own-close-unordered` | `Inv_PortalGetsTheEnd` | 319 |
| `tsbx.end.fault.idle-stops-ordered` | `Live_EndedCommandFreesFolder` | 665 |
| `tsbx.end.fault.idle-stops-unknown` | `Live_FolderGetsFree` | 724 |
| `tsbx.end.fault.tree-holds` | `Inv_NeverTwoWriters` | 132 |
| `tsbx.end.fault.restart-no-proof` | `Inv_NeverTwoWriters` | 421 |
| `tsbx.end.fault.loss-is-no-proof` | `Inv_NeverTwoWriters` | 133 |
| `tsbx.end.fault.release-is-proof` | `Inv_NeverTwoWriters` | 267 |
| `tsbx.end.fault.next-pod-after` | `Inv_OnePod` | 44 |
| `tsbx.end.fault.next-pod-after-loss` | `Inv_PodsNeverWriteTogether` | 982 |
| `tsbx.end.fault.note-of-open` | `Inv_ModelKnowsWhatStillRuns` | 314 |
| `tsbx.end.fault.words-follow-tree` | `Inv_NoFalseEnd` | 284 |
| `tsbx.end.fault.closed-id` | `Inv_NeverStartedNeverRuns` | 89 |
| `tsbx.end.fault.sent-once` | `Inv_NeverStartedNeverRuns` | 222 |
| `tsbx.end.fault.store-tells` | `Inv_PortalGetsTheEnd` | 86 |
| `tsbx.end.fault.one-end` | `Inv_PortalGetsTheEnd` | 40 |
| `tsbx.end.fault.first-close-tells` | `Inv_PortalGetsTheEnd` | 69 |
| `tsbx.end.limit.restart-kept` | `Live_FolderGetsFree` | 251 |
| `tsbx.end.limit.stuck-kept` | `Live_EndedCommandFreesFolder` | 213 |
| `tsbx.end.limit.server-keeps` | `Live_FolderGetsFree` | 15,673 |
| `tsbx.end.limit.last-attempt-lives` | `Live_NoCommandWithoutTurn` | 784 |
| `tsbx.end.limit.own-end-untold` | `Not_EachEndReachesPortal` | 71 |
| `tsbx.end.limit.last-word-is-open` | `Not_EachCutIsRead` | 265 |
| `tsbx.end.wit.stopped-command-lives-on` | `Wit_StoppedCommandLivesOn` | 1,060 |
| `tsbx.end.wit.result-after-outage` | `Wit_ResultAfterOutage` | 8,378 |
| `tsbx.end.wit.cut-then-next-pod` | `Wit_CutThenNextPod` | 6,690 |
| `tsbx.end.wit.new-turn-beside-old-command` | `Wit_NewTurnBesideOldCommand` | 2,653 |

Run on 2026-12-28, TLC 2.19. Failing cases stop at the first violation, so their counts can vary. The five cases with `empty` in their name ran on 2026-12-30.

Three of the `limit` cases show what stays with a person: **Restart sandbox** frees such a folder. The other two show that the agent does not read each end, and that the portal can miss one.

## The lock of a save

`ToolsSandboxSaveLock` covers a write that no pod can answer for. It writes a temp file, looks if the lock is still its own, and renames the file. A delete or a new folder has no temp file, but it needs the same look first.
The lock has an age: it is good for 45 seconds from the moment it was given or last asked for. The look asks for it and makes it young again, in one statement. A lock that is over never comes back, so a slow save is refused also when nobody took its folder. An answer that comes late does not count. An old lock is no conflict for another writer. So nobody has to report that a process lives, and it does not matter how it ended. A process that only stood still finds out at its look, and writes nothing.
The time limit of a save answers the person and keeps the lock, because the write can still end. If the storage hangs and the killed operation does not end, its process keeps the lock young until its end.
The database can miss the release, and the answer to a reservation can be lost. Nobody tries again: the lock ends by its age.
A session that leaves the sandbox waits for a young lock of its save. Behind an old one it leaves at once, because nothing can come back.
A folder can have no lock, and an agent never asks for one. So the write compares the file after the answer about its lock, right before the rename: a newer file stays (`tsbx.save.no-lock`).

| Case | Expected | Distinct states |
|---|---|---:|
| `tsbx.save.safe` | PASS | 2,877 |
| `tsbx.save.fault.same-file` | `Inv_NewerFileStays` | 40 |
| `tsbx.save.no-lock` | PASS | 2,877 |
| `tsbx.save.fault.compare-last` | `Inv_NewerFileStays` | 46 |
| `tsbx.save.fault.note-first` | `Inv_AgentHearsOfChange` | 37 |
| `tsbx.save.fault.look-before-rename` | `Inv_OldSaveOverwritesNothing` | 523 |
| `tsbx.save.fault.direct-looks-too` | `Inv_OldSaveOverwritesNothing` | 236 |
| `tsbx.save.fault.look-renews` | `Inv_OldSaveOverwritesNothing` | 247 |
| `tsbx.save.leave` | PASS | 814 |
| `tsbx.save.fault.over-stays-over` | `Inv_OldSaveOverwritesNothing` | 288 |
| `tsbx.save.fault.late-answer-is-no` | `Inv_OldSaveOverwritesNothing` | 76 |
| `tsbx.save.fault.limit-outlasts-write` | `Inv_OldSaveOverwritesNothing` | 78 |
| `tsbx.save.fault.renewed-while-it-runs` | `Inv_OldSaveOverwritesNothing` | 86 |
| `tsbx.save.fault.young-lock-holds` | `Inv_LivingSaveKeepsLock` | 8 |
| `tsbx.save.fault.old-lock-is-free` | `Live_FolderGetsFree` | 51 |
| `tsbx.save.fault.lock-until-write-ends` | `Inv_OldSaveOverwritesNothing` | 42 |
| `tsbx.save.limit.stalled-rename` | `Wit_StalledRename` | 254 |
| `tsbx.save.limit.stalled-delete` | `Wit_StalledDelete` | 330 |
| `tsbx.save.limit.no-storage-no-database` | `Inv_OldSaveOverwritesNothing` | 94 |
| `tsbx.save.wit.late-save-refused` | `Wit_LateSaveRefused` | 308 |
| `tsbx.save.wit.slow-save-refused-after-leave` | `Wit_SlowSaveRefusedAfterLeave` | 141 |
| `tsbx.save.wit.saved-after-answer` | `Wit_SavedAfterAnswer` | 170 |

Run on 2026-12-28, TLC 2.19. Failing cases stop at the first violation, so their counts can vary.

## Several sessions in one sandbox

`ToolsSandboxMembers` has two sessions, and the portal of one of them. Their calls can have the same number. One session moves to a Worker with a newer image, and a session can leave. In four cases a second portal gets requests of the first session. It takes the channel only when no command of the first portal is open, or when the time limit of that command is over.
A call only runs or is over here. How it ends is the subject of `ToolsSandboxCallEnd`.

| Case | Expected | Distinct states |
|---|---|---:|
| `tsbx.members.safe` | PASS | 1,848,774 |
| `tsbx.members.live` | PASS | 29,422 |
| `tsbx.members.fault.full-name` | `Inv_NobodyElseEndsOrReadsACall` | 24 |
| `tsbx.members.fault.epoch` | `Inv_OldWorkerDoesNothing` | 46 |
| `tsbx.members.fault.one-writer` | `Inv_OneWriterPerFolder` | 45 |
| `tsbx.members.fault.only-members` | `Inv_OnlyMembersWrite` | 199 |
| `tsbx.members.fault.tools-accepted` | `Inv_RunsWithAcceptedTools` | 27 |
| `tsbx.members.fault.ask-with-old-tools` | `Live_NewToolsArrive` | 29,422 |
| `tsbx.members.fault.ask-changes-nothing` | `Inv_RunsWithAcceptedTools` | 263 |
| `tsbx.members.portals` | PASS | 26,733 |
| `tsbx.members.fault.portal-waits` | `Inv_NobodyElseEndsOrReadsACall` | 155 |
| `tsbx.members.fault.wait-ends` | `Live_PortalGetsItsTurn` | 21,861 |
| `tsbx.members.wit.portal-takes-over` | `Wit_PortalTakesOver` | 151 |
| `tsbx.members.wit.same-number` | `Wit_SameNumberInTwoSessions` | 303 |
| `tsbx.members.wit.move-leaves-portal-call` | `Wit_MoveLeavesPortalCall` | 819 |
| `tsbx.members.wit.new-tools-after-old-call` | `Wit_NewToolsAfterOldCall` | 2,688 |

Run on 2026-12-27, TLC 2.19. Failing cases stop at the first violation, so their counts can vary.

## A pod that changes at the start of a turn

`ToolsSandboxPodChange` has one turn start. The Worker lists the commands that its session left in the pod, takes the channel, and asks about each command.
Between any two steps the pod can stop, and another session of the Shared sandbox can start the next one. Another Worker can also take the channel.
The turn may be refused only if another Worker took the channel after this one had it. A stop can have taken it away again since then.
The commands of a replaced pod have ended, and the new pod is never asked about them.
`tsbx.podchange.fault.replaced-has-ended` is the code before this rule: it took the replaced pod for another Worker.

The model has one turn start and two commands. It does not cover a session that leaves, or the report of a lost pod. An order to end a command is not in it either: `cancelCall` asks in the same way.

| Case | Expected | Distinct states |
|---|---|---:|
| `tsbx.podchange.safe` | PASS | 35,382 |
| `tsbx.podchange.fault.replaced-has-ended` | `Inv_RefusedOnlyForAnotherWorker` | 2,865 |
| `tsbx.podchange.fault.looks-at-owner` | `Inv_AnotherWorkerIsNotMissed` | 3,968 |
| `tsbx.podchange.fault.pod-first` | `Inv_AnotherWorkerIsNotMissed` | 5,198 |
| `tsbx.podchange.fault.asks-own-pod` | `Inv_NewPodIsNotAsked` | 1,398 |
| `tsbx.podchange.fault.release-first` | `Inv_EndedIsOver` | 1,564 |
| `tsbx.podchange.wit.before-channel` | `Wit_PodChangesBeforeChannel` | 1,388 |
| `tsbx.podchange.wit.between-questions` | `Wit_PodChangesBetweenQuestions` | 4,061 |
| `tsbx.podchange.wit.other-worker-in-new-pod` | `Wit_AnotherWorkerInNewPod` | 1,389 |

Run on 2026-12-28, TLC 2.19. Failing cases stop at the first violation, so their counts can vary.

## Workflow scripts in a sandbox

`ToolsSandboxScript` is the protocol for a script that runs in the pod while its Worker answers its requests (`packages/sdk/src/workflow/sandbox-runner.ts`).
The engine gives a step to a Worker. The Worker takes a place in the pod, the database allows the attempt, and only then the start goes out. A script makes at most one tool call. This is a command in the pod, a call of a tool server that all scripts share, or a tool on the Worker.
The engine's leases of the session and of the step can end while the Worker lives. They decide the place only. The channel of the pod, the attempt in the database and the proof of an end keep the promises.
Only the start of a step and the end of a run may take the channel, and each only once (`Open` or `Place`, `CleanOpen`). An execution ends its script with its own epoch (`CancelOwn`).
An execution takes the channel only while the attempt that it saw is the newest one, so an old one never ends a newer script. Its order to end older attempts has the same condition (`OrderFenced`). The database allows an attempt only with the channel.
Until an execution has the channel, a lost Worker can still write a call of the older attempt. So the execution looks once more after it has the channel (`LookedAgain`), and only then the attempt counts.
The end of a command waits for nobody. The end of an open call of a tool server ends the server, so it waits for the calls of the other scripts (`KillCall`).
A step succeeds only when nothing of its script is left. After a timeout or a cancellation, it may keep its result without the proof (`Store`), and the end of the run cleans up.
The next step begins only when nothing of the decided one lives in the pod, whatever its result was (`Route`). The clean-up pass ends what is left (`CleanOrdered`). It waits for the calls of a shared tool server too (`PassQueues`).
The catch-all step after an end with a wrong output waits in the same way. The model does not have this case.
The look and the result of a late execution are one step in the model (`LateRetry`). In the code a call can come between them. It is written before the result, so `Route` waits for it.
When the pod starts again (`PodRestart`), its processes are gone, and a command that ran is told as cut.
The model does not cover a full pod, a Worker without a free place (the same answer), a lost pod, an end that nobody can ever prove (then the step does not start again until the pod is gone), and a tool that was admitted before its attempt became old: such a tool can still finish.
The observer of background jobs (what is older than 70 minutes) is not modelled either. `test/local/tools-sandbox-script-leftover-pg.test.js` covers it.

| Case | Expected | Distinct states |
|---|---|---:|
| `tsbx.script.two-steps-safe` | PASS | 8,703,822 |
| `tsbx.script.one-step-safe` | PASS | 315,048 |
| `tsbx.script.one-step-ends` | PASS | 270,204 |
| `tsbx.script.fault.start-before-commit` | `Inv_Script_Allowed` | 65 |
| `tsbx.script.fault.delayed-start` | `Inv_Script_OneAtATime` | 85,081 |
| `tsbx.script.fault.no-proof` | `Inv_Script_OneAtATime` | 18,698 |
| `tsbx.script.fault.broken-connection-is-proof` | `Inv_Script_OneAtATime` | 1,915 |
| `tsbx.script.fault.attempt-stolen` | `Inv_Script_NoTheft` | 5,544 |
| `tsbx.script.fault.tool-without-attempt` | `Inv_Script_OldStartsNoTool` | 3,024 |
| `tsbx.script.fault.result-without-attempt` | `Inv_Script_OldStoresNothing` | 23,997 |
| `tsbx.script.fault.cleanup-next-to-sibling` | `Inv_Script_SiblingUnharmed` | 335,271 |
| `tsbx.script.fault.pass-next-to-sibling` | `Inv_Script_SiblingUnharmed` | 3,015,281 |
| `tsbx.script.fault.command-waits-for-sibling` | `Inv_Script_CommandsEndAlone` | 26,969 |
| `tsbx.script.fault.old-execution-takes-channel` | `Inv_Script_SiblingUnharmed` | 1,078 |
| `tsbx.script.fault.late-order` | `Inv_Script_SiblingUnharmed` | 1,712 |
| `tsbx.script.fault.one-look-only` | `Inv_Script_AttemptAlone` | 29,802 |
| `tsbx.script.fault.next-step-beside-command` | `Inv_Script_NextAlone` | 946 |
| `tsbx.script.fault.reserved-for-ever` | `Live_Script_OrphanEnds` | 6,450 |
| `tsbx.script.fault.call-without-script` | `Live_Script_RunLeavesNothing` | 5,876 |
| `tsbx.script.fault.workers-fight` | `Live_Script_StepEnds` | 21,524 |
| `tsbx.script.fault.step-twice-on-one-worker` | `Inv_Script_FaultsAreSurvived` | 199,820 |
| `tsbx.script.fault.old-worker-ends-new-script` | `Inv_Script_SiblingUnharmed` | 126,402 |
| `tsbx.script.fault.first-cleanup-takes-again` | `Inv_Script_SiblingUnharmed` | 81,487 |
| `tsbx.script.fault.newer-epoch-of-one-worker` | `Inv_Script_OldStartsNoTool` | 189,212 |
| `tsbx.script.fault.success-without-proof` | `Inv_Script_ResultLeavesNothing` | 503 |
| `tsbx.script.fault.failure-without-proof` | `Inv_Script_ResultLeavesNothing` | 551 |
| `tsbx.script.fault.late-retry-ends-nothing` | `Inv_Script_ResultLeavesNothing` | 1,060 |
| `tsbx.script.fault.cut-command-is-over` | `Inv_Script_UncertainStays` | 2,445 |
| `tsbx.script.wit.late-retry` | `W_NoLateRetry` | 1,031 |
| `tsbx.script.wit.unsure-call` | `W_NoUnsureCall` | 2,610 |
| `tsbx.script.wit.second-attempt` | `W_NoSecondAttempt` | 132,716 |
| `tsbx.script.wit.late-start` | `W_NoLateStart` | 769 |
| `tsbx.script.wit.two-workers` | `W_NoTwoWorkers` | 4,103 |
| `tsbx.script.wit.cleaned-call` | `W_NoCleanedCall` | 20,160 |

## A stop that ends whatever runs, and the end of a session

A person can always stop a sandbox. When a session ends, its own sandbox stops in the same way; in a Shared sandbox, only its commands end.
The setting `EndedSession` (`FALSE` in every other case) says that the session is completed, cancelled or failed, and that its command never ends by itself.

`ToolsSandboxLifecycle` has the stop (`RequestToolsSandboxComputeStop`, `SweepEndedDedicatedSession`): no call and no member that leaves holds the pod, and the stop marks no call. `CompleteToolsSandboxComputeStop`, the confirmed release, ends them.
A lost pod takes the same way: the report starts the stop, and nobody has to confirm anything.
The model has no clock, so the stop after the end of a session comes at any time.

| Case | Expected | Distinct states |
|---|---|---:|
| `tsbx.stop.liveness.lost-pod-leaves-stopped-sandbox` | PASS | 53,654 |
| `tsbx.stop.fault.loss-starts-no-release` | `Prop_Stop_LostPodLeavesStoppedSandbox` | 5,377 |
| `tsbx.stop.fault.late-old-loss-stops-sandbox` | `Inv_Stop_P5_OldAllocationSignalsNeverAffectNewAllocation` | 1,447 |
| `tsbx.stop.ended-session-safe` | PASS | 53,654 |
| `tsbx.stop.liveness.ended-session-pod-goes` | PASS | 53,654 |
| `tsbx.stop.fault.ended-keeps-busy-guard` | `Prop_Stop_EndedSessionPodGoes` | 5,005 |
| `tsbx.stop.fault.release-leaves-call-open` | `Inv_Stop_GoneLeavesNoOpenCall` | 1,770 |
| `tsbx.stop.shared-person-stop-safe` | PASS | 1,500,736 |
| `tsbx.stop.liveness.pod-goes-without-members` | PASS | 14,480 |
| `tsbx.stop.fault.pod-waits-for-members` | `Prop_Stop_PodGoesWithoutItsMembers` | 4,600 |

Run on 2026-12-26, TLC 2.19. Failing cases stop at the first violation, so their counts can vary.

## New folders for a running pod

A pod keeps its mounts. `ToolsSandboxFolderChange` covers what happens when the folders of a Dedicated session change: the first command of the agent with the new folders stops the pod, and the next pod gets them.
Two commands of one turn can see the difference at the same time. The portal sends commands too, also late ones with the old folders, but it never stops a pod. The folders change up to three times, also back.
Two faults can happen in all: a Worker is lost at any step, also during a start; a new pod does not start; or a background command starts after the check of a person's change.
It does not cover the idle stop, a lost pod, the cleanup queue (`ToolsSandboxLifecycle` has them), or a turn of a lost Worker that still sends commands (a known limit).

| Case | Expected | Distinct states |
|---|---|---:|
| `tsbx.move.safe` | PASS | 43,568 |
| `tsbx.move.fault.tool` | `Inv_JobIsReachable` | 259 |
| `tsbx.move.fault.busy` | `Inv_RunsInItsFolders` | 469 |
| `tsbx.move.fault.portal` | `Prop_CurrentPodStays` | 248 |
| `tsbx.move.fault.again` | `Prop_CurrentPodStays` | 1,040 |
| `tsbx.move.fault.two-pods` | `Inv_OnePod` | 186 |
| `tsbx.move.fault.starting` | `Prop_NewFoldersReached` | 38,354 |
| `tsbx.move.fault.no-return` | `Inv_WayBack` | 790 |
| `tsbx.move.wit.move-and-back` | `W_NoMoveAndBack` | 6,094 |
| `tsbx.move.wit.failed-start` | `W_NoFailedStart` | 1,110 |
| `tsbx.move.optional.dedicated` | PASS | 373,348 |
| `tsbx.move.optional.shared` | PASS | 1,240 |
| `tsbx.move.fault.optional-refuses` | `Inv_OptionalRefusesNothing` | 447 |
| `tsbx.move.fault.ping-pong` | `Prop_CommandIsAnswered` | 46,352 |
| `tsbx.move.fault.own-list` | `Inv_UsesPodList` | 44 |
| `tsbx.move.wit.optional-back` | `W_NoBackInNextPod` | 895 |

Each fault case takes out exactly one check.

Run on 2026-12-28, TLC 2.19. Failing cases stop at the first violation, so their counts can vary.

## Cancel marks during shutdown

`ToolsSandboxCancelDrain` separates a pending cancel write from its commit, catalog close and a replacement Worker's read.
`ToolsSandboxCallEnd` writes the mark in one step, so it does not have these boundaries.

| Action | Boundary |
|---|---|
| `TrackCancelMark`, `CommitCancelMark` | The journal registers the write on abort. The catalog later commits `cancel_requested_at`. |
| `AwaitCancelMarks`, `CloseCatalog` | After shutdown stops producing aborts, wait for pending writes before closing the catalog. |
| `Move`, `ReconcileNotStarted` | The replacement reads the row. A call that did not start is closed, and nothing sends it again. The cancellation mark decides whether the agent reads "cancelled" or "failed". |

`CancelIsTold` holds for an orderly handoff when the write commits within budget.
The `untracked` control loses the write on close. Timeout, write failure and an overlapping reader remain counterexamples to an unconditional guarantee.

## Cleanup supervision

The driver schedules visits. The pass separates a claim from the provider call and the later database commit.
Separating the two protocols lets TLC explore recovery without multiplying every controller state by every lease state.

| Boundary | What can race |
|---|---|
| Start | A restart, a lost reply or a package update can leave two start requests outstanding. A paused run still occupies its slot. |
| Dispatch | A missing dispatch can be re-driven before begin without resuming a pause. Recovery waits for an admin to resume a paused dead controller. |
| Upgrade | The native entry recognizes the SDK marker, not the current YAML. An older run raises the floor before returning `retire`. |
| Visit | The Worker validates the live run, manager lifetime and exact pending visit. Each local attempt gets a fresh owner token. |
| Claim | Abort stops the next claim. A claim already in flight can outlive its run. |
| Release | The provider can close the resource but lose the reply. A separate provider sweep can close the same resource. |
| Commit | Expiry permits takeover. Transfer, completion and retention re-arm invalidate the previous owner's write. |

## Start keys after clock rollback

`GenerationSpec` follows two callers within one manager lifetime. The first two runs end.
If the second timestamp sorts before the first, the old rule repeatedly finds the second run's receipt.
`GenerationKey` uses the lifetime and next generation instead. `Start` advances the control row with admission, never on receipt replay.
W16 reaches the third dispatch after rollback.

## Delayed writes

`FenceSpec` separates the initial manager and pass reads from each write.
It explores replacement between reads, replacement after entry, and a pause or stop while a pass waits.
The model checks the write under the applicable locks, in order: control row, manager session, run, visit.

| Actions | Required guard |
|---|---|
| `AttachDefinition`, `RepairRun`, `RedriveRun` | Match the invocation's lifetime to the locked manager. Repair and re-drive also require the exact run and its attested lifetime. |
| `WriteSummary`, `WriteFloor`, `CurrentVisit` | Require the same live manager lifetime, marked run and pending visit. A pause or stop prevents a floor raise. |

W13 rejects a stale repair. W14 rejects a delayed pass after replacement. W15 permits a current write.
These checks do not revoke an existing queue lease. `ToolsSandboxCleanupPass.Settle` still checks its own token.

## What supplies progress

`RunRecovers` assumes the manager's session eventually stays live, holds and pauses clear, and controllers stop failing.
Fair periodic ensures reach a current Worker, probes succeed and each visit finishes. Notices supply no progress.
The regular look of each Worker starts and repairs the run, and a turn of the manager makes the same check. So the run needs no model and no turn. If only the manager did it, somebody who stops its first turn would leave no run (`tsbx.cleanup.driver.manager-only`).
The manager itself gets its timer in the end, also after a Stop of its first turn (`ManagerGetsItsTimer`, `tsbx.cleanup.driver.manager-timer`). `tsbx.cleanup.driver.stop-is-final` is the code before.

| Existing assumption | Replacement for the Worker timer |
|---|---|
| `ToolsSandboxLifecycle.StopFairness` | Recurring visits observe jobs and sweep idle sandboxes before `Claim`. Expired leases and deferred rows become eligible again. |
| `ToolsSandboxCallEnd.Fair` | The selected Worker asks about open calls and sweeps idle sandboxes. An answer still requires provider progress. `EventualCommit` supplies the confirmed release step. |

The pass assumes fair service for one due row, advancing clocks and eventual provider confirmation.
At least one provider Worker must remain available. An attempt must sometimes survive long enough to commit.
Every provider Worker must offer the same providers, and each provider must see every allocation it serves.
`tsbx.cleanup.pass.mixed` checks detection only. Witness W6 counts a providerless visit while the stop remains due.
The model does not assume a Worker capability registry or a startup fingerprint check.
The host's leftover check cannot complete a row. The models do not prove batch fairness or impose a time bound.

Sandbox checkout cleanup requires a supported host. Off Linux, the repository service refuses to create or reconcile a checkout. It also refuses to release an unfinished reservation if the checkout folder exists. On any host, the service refuses to retain or reconcile a checkout unless it can verify that the checkout root is case-sensitive. These refusals leave the reservation and checkout unchanged. They do not count as a successful `WorkspaceRetainForSandbox` or `WorkspaceReleaseSandbox`. Cleanup can make progress only when a supported host can complete the release.

Each repository service instance serializes checkout changes. Progress assumes that earlier requests finish.
A queued reconcile release without a workspace reference must check under the lock that the current reservation is still `preparing`.
`ToolsSandboxLifecycle.WorkspaceReleaseSandbox` ends the hold and prevents reuse of the ID even when the service preserves the checkout.
Discarding preserved files does not reopen the ID or change the lifecycle model's state.

## Results of the lifecycle model

| Case | Expected | Distinct states |
|---|---|---:|
| `tsbx.life.dedicated-safe` | PASS | 498,112 |
| `tsbx.life.shared-members-safe` | PASS | 55,729 |
| `tsbx.life.shared-name-reuse-safe` | PASS | 404,237 |
| `tsbx.life.shared-loss-retire-safe` | PASS | 9,042,656 |
| `tsbx.fault.skip-precall-intent` | `Inv_NoUntrackedAllocation` | 13 |
| `tsbx.fault.unfenced-acquire-reply` | `Inv_DeletedLifetimeNeverRunsOrAcquires` | 34 |
| `tsbx.fault.cleanup-by-session-id` | `Inv_ActiveAllocationProtectedFromStaleCleanup` | 127 |
| `tsbx.fault.unseen-release-not-closed` | `Inv_ConfirmedCleanupMeansPermanentClosure` | 42 |
| `tsbx.fault.unserialized-join-delete` | `Inv_DeletedSandboxNeverJoined` | 51 |
| `tsbx.fault.member-leave-releases-box` | `Inv_ActiveAllocationProtectedFromStaleCleanup` | 156 |
| `tsbx.find.delete-ignores-purged-detach` | `Inv_SharedDeleteWaitsForAllDetachments` | 101 |
| `tsbx.find.delete-preparing-leaks-ws` | `Inv_WorkspaceHoldConsistentWithLifecycle` | 12 |
| `tsbx.find.b1-retire-reopens-deleted` | `Inv_DeletingAlwaysHasActiveCleanup` | 973 |
| `tsbx.find.retire-during-deleting` | `Inv_WorkspaceHoldConsistentWithLifecycle` | 120 |
| `tsbx.find.m5-late-retain-leaks-hold` | `Inv_WorkspaceHoldConsistentWithLifecycle` | 54 |
| `tsbx.fault.repeat-releases-folders` | `Inv_WorkspaceHoldConsistentWithLifecycle` | 34 |
| `tsbx.fault.repeat-releases-kept-files` | `Inv_WorkspaceHoldConsistentWithLifecycle` | 107 |
| `tsbx.find.m5-abort-preparing-frees-name` | `Inv_NameNeverFreedWhileRetentionUnresolved` | 19 |
| `tsbx.fault.transport-outage-triggers-loss` | `Inv_ConfirmedLossSingleReleaseNoReplacement` | 49 |
| `tsbx.fault.auto-replace-on-loss` | `Inv_ConfirmedLossSingleReleaseNoReplacement` | 306 |
| `tsbx.fault.retire-deletes-workspace` | `Inv_WorkspaceHoldConsistentWithLifecycle` | 124 |
| `tsbx.wit.dedicated-delete-and-restore` | `W_NoDedicatedDeleteAndRestoreReached` | 17,734 |
| `tsbx.wit.release-before-create-closed` | `W_NoReleaseBeforeCreateClosedReached` | 49 |
| `tsbx.wit.shared-detach-and-purge` | `W_NoSharedDetachAndPurgeReached` | 142,192 |
| `tsbx.wit.b1-loss-then-delete-completes` | `W_NoLossThenDeleteCompletesReached` | 180,668 |
| `tsbx.wit.m5-preparing-race-and-retire` | `W_NoPreparingRaceAndRetireReached` | 28,950 |
| `tsbx.stop.dedicated-safe` | PASS | 89,408 |
| `tsbx.stop.dedicated-resurrect-safe` | PASS | 645,680 |
| `tsbx.stop.shared-two-members-safe` | PASS | 35,954,480 |
| `tsbx.stop.shared-two-members-purge-safe` | PASS | 80,250,440 |
| `tsbx.stop.shared-loss-safe` | PASS | 1,286,812 |
| `tsbx.stop.fault.acquire-during-stopping` | `Inv_Stop_P1_NeverTwoLiveAllocations` | 568 |
| `tsbx.stop.fault.clears-alloc-before-release` | `Inv_Stop_P1_NeverTwoLiveAllocations` | 553 |
| `tsbx.stop.fault.ignores-busy-job-or-lease` | `Inv_Stop_P2_IdleStopNeverEndsWork` | 370 |
| `tsbx.stop.fault.uses-skewed-worker-clock` | `Inv_Stop_P2_IdleStopNeverEndsWork` | 307 |
| `tsbx.stop.find.bug2-join-during-stopping-refused` | `Inv_Stop_P3_StoppedSandboxCanAlwaysReacquireAndRun` | 824 |
| `tsbx.stop.fault.sandbox-keyed-closure-blocks-reacquire` | `Inv_Stop_P3_StoppedSandboxCanAlwaysReacquireAndRun` | 1,337 |
| `tsbx.stop.fault.delete-during-stopping-double-or-revert` | `Inv_Stop_P4_DeleteOrRetireDuringStoppingSingleReleaseToDeleted` | 348 |
| `tsbx.stop.wit.refused-by-running-bg-job` | `W_NoStopRefusedByRunningBgJob` | 471 |
| `tsbx.stop.wit.stopped-reacquired-and-call-ok` | `W_NoStoppedReacquiredAndCallSucceeded` | 16,228 |
| `tsbx.stop.repin-and-control-read-ded-safe` | PASS | 831,480 |
| `tsbx.stop.repin-and-control-read-shr-safe` | PASS | 7,959,784 |
| `tsbx.stop.liveness.control-read-poll-never-prevents-idle-stop` | PASS | 14,362 |
| `tsbx.stop.fault.repin-running-allocation` | `Inv_Stop_RepinOnlyOnNewCompatibleAllocation` | 170 |
| `tsbx.stop.fault.repin-ignores-incompatible-offer` | `Inv_Stop_RepinOnlyOnNewCompatibleAllocation` | 39 |
| `tsbx.stop.find.stm2-null-snapshot-before-first-mint` | `Inv_Stop_RepinOnlyOnNewCompatibleAllocation` | 37 |
| `tsbx.stop.fault.control-read-wakes-stopped` | `Inv_Stop_ControlReadNeitherWakesNorResetsIdle` | 37 |
| `tsbx.stop.fault.control-read-resets-idle-liveness` | `Prop_Stop_ControlReadPollNeverPreventsIdleStop` | 9,095 |
| `tsbx.stop.wit.repin-and-control-read-ok` | `W_NoRepinAndControlReadReached` | 11,859 |
| `tsbx.stop.stopping-wait-ded-safe` | PASS | 285,436 |
| `tsbx.stop.stopping-wait-shr-safe` | PASS | 9,004,138 |
| `tsbx.stop.liveness.stopping-wait-mints-and-runs` | PASS | 4,524 |
| `tsbx.stop.liveness.stopping-wait-shared-mints-and-runs` | PASS | 16,282 |
| `tsbx.stop.fault.sw-runs-on-stopping-old-alloc` | `Inv_StopWait_NoCallRunsOnOldOrDoubleMints` | 208 |
| `tsbx.stop.fault.sw-unserialized-wake-double-mints` | `Inv_Stop_P1_NeverTwoLiveAllocations` | 21,476 |
| `tsbx.stop.find.sw-b1-warm-or-stopped-race-fails-busy` | `Inv_StopWait_ArrivingCallNeverFailsStoppingRace` | 250 |
| `tsbx.stop.wit.stopping-wait-minted-new-and-ran` | `W_NoStoppingWaitMintedNewAllocAndRan` | 98,445 |

Run on 2026-12-26, TLC 2.19. Failing cases stop at the first violation, so their counts can vary.

The end of a sandbox (`ToolsSandboxOver`), run on 2026-12-28:

| Case | Result | Distinct states |
|---|---|---:|
| `tsbx.over.dedicated-safe` | PASS | 483,674 |
| `tsbx.over.dedicated-restored-safe` | PASS | 6,027,302 |
| `tsbx.over.shared-safe` | PASS | 71,792 |
| `tsbx.over.liveness.end-comes` | PASS | 274,270 |
| `tsbx.over.fault.entry-at-stop` | `Inv_EntryOnlyForTheEnd` | 1,572 |
| `tsbx.over.fault.entry-at-delete-request` | `Inv_NoPodAfterTheEnd` | 419 |
| `tsbx.over.fault.entry-after-folders` | `Inv_EntryOnlyForTheEnd` | 13 |
| `tsbx.over.fault.over-while-program-works` | `Inv_NoTurnIsLost` | 440 |
| `tsbx.over.fault.start-after-over` | `Inv_NoPodAfterTheEnd` | 532 |
| `tsbx.over.fault.second-entry-at-delete` | `Prop_OneEntryForGood` | 854 |
| `tsbx.over.fault.failed-call-is-done` | `Inv_DoneMeansDeleted` | 74 |
| `tsbx.over.witness.end-then-delete` | `Wit_EndThenDelete` | 213,710 |
| `tsbx.over.fault.word-stops-the-pod` | `Inv_NoTurnLosesItsPod` | 719 |
| `tsbx.over.fault.hidden-end-stays` | `Prop_TheEndComes` | 8,890 |

`tsbx.stop.shared-two-members-safe` needs 20 to 40 minutes and `tsbx.stop.shared-two-members-purge-safe` 55 to 75. Run the second one once before a release (`TLC_CASE_SECONDS=7200`).
Four more cases can need more than the 300 seconds that the runner allows: `tsbx.end.safe`, `tsbx.life.shared-loss-retire-safe`, `tsbx.stop.stopping-wait-shr-safe` and `tsbx.stop.repin-and-control-read-shr-safe`. With `TLC_CASE_SECONDS=1200` they end. `tsbx.end.live-refused` and `tsbx.end.live-late` need more: 25 and 19 minutes with 2 workers and 7 GB of memory on 2026-12-28. Use `TLC_CASE_SECONDS=2400` for them.
`tsbx.end.live-kept` needs 47 minutes with 4 workers, 12 GB of memory and `-lncheck final` (2026-12-28). It needs more than an hour with the settings of the runner. The same case with one command (`tsbx.end.live-kept-one`) passes.
Smaller cases cover the late removal of rows with one member (`tsbx.stop.shared-loss-safe`) and with one allocation (`tsbx.life.shared-members-safe`).

## Provider-owned catalog discovery

`ToolsSandboxMembers` takes the tool definitions of a Worker as an input, and its calls only write.
`ToolsSandboxLifecycle` abstracts profile repin checks behind `provProfileOfferCompat`.
`ToolsSandboxCatalogDiscovery` discharges both assumptions without modifying unrelated model semantics.

The model separates pinned profile identity from the per-turn invocation catalog.

- **Pinned profile identity**: `builtInFamiliesDigest` covers all effective family definitions. Legacy Windows `builtInToolsDigest` covers only the PowerShell subset. Running allocations keep their immutable allocation pin across profile retirement.
- **Per-turn invocation catalog**: grants limit the tools for one model family on one turn. Model switches and grant narrowing do not change `builtInFamiliesDigest`.

During a stopped mint, the authority commits the revised snapshot before the provider allocates compute. Failed discovery and invalid supplied evidence cannot commit an empty pin. A valid empty pin is allowed.

Same-revision mints intersect exact names. If `view` is pinned and a candidate offers only `View`, the new pin contains neither name. A later mint cannot restore `view`.

Each mint requires the same walls. A new revision can bring other tools and definitions, in both directions, if it has a digest of them. A legacy pin adopts the new family digest, and a Windows pin also keeps the supplied prior-format digest. On one revision, other definitions refuse.

| Scenario | Exhaustive safety case | Scope |
|---|---|---|
| `standard-switch` | `tsbx.cat.standard-switch-safe` | Provider narrowing, writer leases, model-family switching, grant narrowing and discovery-independent recovery. |
| `empty-and-minimal` | `tsbx.cat.empty-and-minimal-safe` | Empty and absent descriptors, a single-family provider, static controls and invalid offer rejection. |
| `legacy-migration` | `tsbx.cat.legacy-migration-safe` | Legacy turn verification and the provider's physical-identity obligation for running allocations without families. |
| `hostile-wire` | `tsbx.cat.hostile-wire-safe` | Probe timeouts, lost replies, profile update races, worker crashes and stale replies. |
| `stopped-mint` | `tsbx.cat.stopped-mint-safe` | Two mint attempts, so up to three revisions, a new revision with other tools, other walls with and without a new revision, a change without a new revision, durable pin commit and provider outcomes. |
| `windows-child` | `tsbx.cat.windows-child-safe` | The native child filter and pre-tool hook deny both shell families. |

The packet has six safety cases with deadlock checking, plus fault controls and non-vacuity witnesses.
Run only this module with `TLA_TOOLS=/path/to/tla ./run-tlc.sh results-cat ToolsSandboxCatalogDiscovery`.

Not modelled: multi-member writer-lease liveness, session resurrection, cleanup queues, exact digest bytes and host-private AKS details. The stopped-mint slice does not model concurrent lifecycle writers.

