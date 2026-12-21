# Batch 3 (`batch3-2026-12`): seven fixes in one pull request

| Item | Value |
| --- | --- |
| Repository | `microsoft/PilotSwarm` |
| Combined branch | `waldemort/batch3-2026-12` |
| Base (`origin/main`) | `e72cfe00e24789d31ffe01a3d436da98e38e20dc` (0.8.25) |
| Pull requests in the batch | 7: `#510`, `#511`, `#514`, `#523`, `#522`, `#521`, `#508` |
| Pull requests left out | 3: `#525` (issue `#520`), `#519` (issue `#516`) and `#524` (issue `#517`), see "Excluded pull requests" |
| How to merge | As a squash commit. The branch holds reverts of pull requests `#519` and `#524`. |
| Release note | Stop every worker, deploy, then start them, because of orchestration 1.0.88. |
| Full test run | No test fails because of the batch. In the final run (run 5), 5 tests fail on PostgreSQL and 30 on HorizonDB, for other reasons. See [all-providers-report.md](all-providers-report.md). |

This batch combines seven pull requests into one. Each pull request fixes one GitHub issue.
Every pull request of the batch keeps its behavior, its tests and its documents.
Three pull requests are left out. `#525` and `#519` each make one existing test fail.
The owner dropped `#524` (issue `#517`) on 2026-12-13: an interrupted wait always resumes, by design.

Merge the batch pull request as a squash commit. The branch holds reverts of pull requests `#519` and `#524`.
A merge commit would need a revert of the first revert before `#519` can merge later.

## Open points for the owner

These points need a decision or a look from @affandar. None of them blocks the build.

| # | Point | What it means | What this batch did |
| --- | --- | --- | --- |
| 1 | Issue `#520` is left out | Pull request `#525` makes one existing test fail. The reason is in "Excluded pull requests". | Left `#525` open and unchanged. It can follow as its own pull request once the test line is decided. |
| 2 | Issue `#516` is left out | Pull request `#519` makes one existing test fail. The full all-providers run found it. The reason is in "Excluded pull requests". | Reverted its merge on the branch. Left `#519` open and unchanged. It can follow as its own pull request once the test line is decided. |
| 3 | Issue `#317`: the lock of the filesystem session store | Another worker takes the lock over after 60 seconds, also from a holder that still runs. A stalled old-format write can then replace a versioned save. The lock is older than pull request `#508`. The blob store, which production uses, is not affected. | Accepted by the owner on 2026-12-13; follow-up issue `#527`. No code change. It is decision OD-1 in the issue's design document. |
| 4 | Issue `#518` edits two existing tests | The owner allowed the edit and asked to review it. | Listed both tests in "Existing tests changed (for owner review)". |
| 5 | The blob store tests against real Azure storage did not run | The dev workspace has no Azure storage account for tests. The conditional old-format upload of `#508` ran against an in-memory container that enforces the same conditions. | Listed `npm run test:local:snapshot-blob` as not run. Nothing was faked. |
| 6 | The turn consistency model describes main, not the merged code | The model of `#507` has switches for three changes of this batch. Its default cases keep those switches off. | Ran all 184 cases as written. The re-bind to the merged code is a follow-up, see "Formal models". |
| 7 | An independent audit reported eight findings | The batch workflow's own audit did not finish: its model was rate-limited. A separate read-only audit then ran on head `02f91ea5`. | Five findings are fixed, each with tests. One is a follow-up. The owner accepted one (point 3). One waits for the owner: point 8. A second review then read the fixes, and its findings are handled too. The wait part of finding 5 and ruling R5 (b) no longer apply: `#517` is removed. See "Audit findings and what was done" and "Review of the audit fixes". |
| 8 | Issue `#513`: the recorded first message has one new field | The stored `user.message` event of a first prompt carries `bootstrap: true`. Event readers receive that added field. The audit asks for the owner's approval. | Kept the field. No code changed. |
| 9 | Issue `#518`: a failed image check has a new reason value | A failed image-support check is now stored with the reason `vision_check_failed`. Before, it was stored as `no_vision_support`, which was not true. This is a new value of an existing event field. Not yet approved by the owner. | Kept the value, by the coordinator's ruling. The event no longer carries the upstream error text. The vision lookup keeps its internal `lookupError`. |

## Audit findings and what was done

An independent read-only audit ran on head `02f91ea5`. It read the code and ran no test.
It reported 4 blockers and 4 important findings. Each finding was checked against the code.
Findings 5 to 8 were also checked with tests or against main.

| # | Severity | Issue | Finding | Status | What was done |
| --- | --- | --- | --- | --- | --- |
| 1 | Blocker | `#513` | The worker reads the transcript to detect a first prompt that runs again. A handoff can hide a real repeat of the first prompt. A failed transcript read can record the first prompt twice. | Fixed | The orchestration keeps the mark in 1.0.88, and the worker no longer reads the transcript. The owner chose this fix on 2026-12-13. See "Finding 1" below, and "Review of the audit fixes" for its second round. |
| 2 | Blocker | `#317` | Filesystem store only: a stalled writer can replace a newer snapshot after another worker took its lock. | Accepted by the owner; follow-up `#527` | No change. It is open point 3 and decision OD-1 of the issue's design document. The lock is older than this batch. |
| 3 | Blocker | `#513` | The recorded first message carries the new field `bootstrap: true`. | Kept for the owner | No change. It is open point 8. |
| 4 | Blocker | `#518` | A failed image check stores a new reason value and the raw error text of the upstream service. | Fixed | The stored event no longer carries the error text. The warn trace keeps it. The reason value `vision_check_failed` stays, see open point 9. |
| 5 | Important | `#466`, `#515` | A child that used up its retries is recoverable, but its parent treats it as ended. | Fixed for `wait_for_agents` and the child count | Proven with tests, then fixed in orchestration 1.0.88. The part about an interrupted wait no longer applies: `#517` is removed. See the next section. |
| 6 | Important | `#193` | On a delete that a parent asked for, the parent's record `session.child_cleanup_completed` is written before the database delete. | Follow-up | No change. Main has the same order, see "Finding 6" below. |
| 7 | Important | `#515` | When the count at creation refuses a spawn, the orchestration path answers with a generic failure text. | Fixed | Orchestration 1.0.88 answers with the limit's words, as the in-turn path does. |
| 8 | Important | `#317` | `SessionManager` gains a public accessor for the idle-sweep skip counter. | Fixed | The accessor is removed. The counter is a private field, and the tests of the issue read the field. |

| # | Commit | Test |
| --- | --- | --- |
| 1 | `ea435651b`, then `15a2d5d0a` | `opening-prompt-record.test.js` (30 cases, the two audit cases among them) and `opening-prompt-native.test.js` (10 cases on the real orchestration). Ten record cases fail on the commit before the first fix. The second round adds `opening-prompt-gates.test.js` (5 cases on the real orchestration) and makes `opening-prompt-held.test.js` 21 cases. |
| 4 | `001898a08` | `copilot-sdk-v2-vision-attachments.test.mjs`, the two "failed model list read" cases: they pin the event's fields. |
| 5 | `13a8fdee1` | `retry-exhausted-child-parent.test.js`: the cases for the listing refresh, `wait_for_agents` and the child count. Its two cases for an interrupted wait left the branch with `#517`. |
| 7 | `eabc5a962` | `retry-exhausted-child-parent.test.js`, two more cases. One of them fails on the commit before the fix. |
| 8 | `093c58207` | `turn-lifecycle.test.js`, the six cases of issue `#317`: the same counts, read from the private field. |

### Finding 1: the later attempts of a session's first prompt

A session that an agent or a Workflow starts records its first prompt once, with a marker (issue `#513`).
A turn that fails runs again, and each run is an attempt. Only the first attempt carried the bootstrap flag.
For a later attempt the worker read the transcript, to tell it from a new message with the same text.

Before the fix, a real repeat of the first prompt could be lost.

| Step | What happens | Records of the text in the child's transcript |
| --- | --- | --- |
| 1 | A manager starts child C with the task T. The first attempt records T, marked. | 1 |
| 2 | Later, another prompt of C loses its connection four times. The orchestration writes a handoff event. No turn starts after it. | 1 |
| 3 | The manager sends T again, as a new message. | 1 |
| 4 | The worker reads the transcript: a marked record of T, a newer handoff, and no turn after it. It takes the message for a later attempt of the first prompt. | 1 (wrong: the repeat is missing) |

A second fault: when that transcript read failed at a real later attempt, the worker recorded T twice.

With the fix, the worker decides from the turn's input alone.

| Step | What happens | Records of the text in the child's transcript |
| --- | --- | --- |
| 1 and 2 | As above. | 1 |
| 3 | The manager sends T again. The message has no bootstrap flag. | 1 |
| 4 | **The worker reads no transcript. A first attempt of a message without the flag is recorded.** | 2: the marked record and the repeat |

| What changed | Where |
| --- | --- |
| Every attempt of a prompt keeps its bootstrap flag: a retry, and the fresh attempt after a lossy handoff | Orchestration 1.0.88, `orchestration/turn.ts` |
| Once a record step confirmed the record, every later attempt of that prompt carries the bit `promptRecorded` | Orchestration 1.0.88: the owed retry in `orchestration/state.ts` keeps it across continue-as-new |
| The worker gives the first prompt's record to turn start on every attempt, unless `promptRecorded` is set | `session-proxy.ts`. The transcript helpers are removed. |
| The record of a kickoff that a gate holds has its sender and the marker | Orchestration 1.0.88, the hold path in `orchestration/turn.ts` |
| A new model of the attempts, `OpeningPrompt` | `docs/formal/session-orchestration`: 12 cases, and 25 after the second round |

"Recorded once" rests on two facts. Turn start writes a record without client ids only on a turn's first start.
A thrown attempt keeps the turn number, and a returned error raises it.
So attempts at one turn number leave one record, and `promptRecorded` covers the raised turn number.

`promptRecorded` is one new optional field on the input of the existing turn activity.
The fix could not keep "recorded once" without it: after a returned error, turn start would write the record again.
The first form of this fix set the bit whenever an attempt returned an error. "Review of the audit fixes" says why that was wrong, and what sets the bit now.

| Known limit | What happens |
| --- | --- |
| A later attempt that orchestration 1.0.87 or older built | It has no flag, and the worker reads no transcript. A retry after a first attempt that failed before the record leaves no row. A fresh attempt after a lossy handoff is recorded as a second copy. |
| A plain first message of an agent | It no longer gets the marker. Only a kickoff has it. |
| Three cases of a first prompt that a gate holds | The row can be missing or can show twice. See "The exact guarantee for the first prompt". It is follow-up 3. |

The issue's design document has the full rule and the relaxed rule: [design](../issue-513/design-spec.md).

### Finding 5: a child that used up its retries, as its parent sees it

A child session whose prompt fails three times parks in state `error`. Its next prompt runs it again.
The child tells its parent `type=failed state=failed`, and the parent remembers the child as `failed`.
After each of its own turns, the parent reads a fresh listing of its children.

Before the fix, the parent kept the remembered `failed` over every later listing.

| Step | What happens | The parent's status for the child |
| --- | --- | --- |
| 1 | The parent starts child C and tracks it. | `running` |
| 2 | C fails its prompt three times and parks in `error`. It sends the failure notice. | `failed` |
| 3 | The parent's next turn sends C the task again, and C runs. | `failed` |
| 4 | The parent's turn ends. The listing shows C as `running`. The parent keeps `failed`. | `failed` (wrong) |
| 5 | The parent calls `wait_for_agents` on C. | The call is answered at once, with the old failure. |

The wrong status had one more effect.
On the orchestration path, the parent's own count for the 100-child limit left C out.

With the fix, the same steps end in the right result.

| Step | What happens | The parent's status for the child |
| --- | --- | --- |
| 1 to 3 | As above. | `failed` |
| 4 | The parent's turn ends. The listing shows C as `running`. **The parent takes the listing.** | `running` |
| 5 | The parent calls `wait_for_agents` on C. | The parent waits for C. |

The audit named a third effect, on an interrupted wait. It existed only with the rule of issue `#517`.
That part no longer applies: `#517` is removed, and an interrupted wait always resumes.

The fix is in the parent's handling, not in the child's message.

| Question | Evidence | Decision |
| --- | --- | --- |
| Change the child's message? | Main sends the same `state=failed` for a failure that no retry can fix. That child parks and recovers in the same way. A parent on frozen 1.0.87 reads the same message. | No. The message stays. |
| Change the parent's handling? | The wrong status comes from one rule of `refreshTrackedSubAgents`: a remembered ended status wins over every listing. | Yes. A listing that shows the child at work again replaces a remembered `failed`. |
| Which count decides the limit? | The session catalog counts a child in state `error`. Both spawn paths count again when the child is created, under the session's lock. | The count at creation decides on both paths. The orchestration path now answers with the limit's words (finding 7). |

"At work again" means that the listing shows `running`, `waiting`, `idle` or `input_required`.
A listing that shows `error` or `failed` keeps the remembered `failed`.

| Case that the fix does not change | What happens |
| --- | --- |
| The child is parked in `error` and gets no prompt | The parent's list says `failed`, as issue `#466` specified. A `wait_for_agents` on the child is settled, as for an idle child. |
| The limit while the child is parked | The parent's own count leaves the child out. The count at creation holds it, and the refusal has the limit's words. |
| The child is in a retry backoff after a new prompt | Its status reads `error`, as for a parked child. The parent keeps `failed` until the child runs or reports. A `wait_for_agents` is answered at once, as on main. |
| The parent's list has no status of its own for a parked child | A new status value in the list and in the notice would give one. That is a wider change, see follow-up 1. |

### Finding 6: the parent's cleanup record and the delete

The audit read the order in `cancelSession` as new. Main has the same order.

| Code | Order of the steps |
| --- | --- |
| Main at `e72cfe00` | The parent's record, then the command response "Session deleted", then the database delete. A failed delete is only logged. |
| This batch (issue `#193`) | The parent's record, then the database delete, then the command response. A failed delete gives an error response and state `failed`. |

Issue `#193` moved the command response behind the delete. It did not move the parent's record.
The parent's record is written before the delete on main too, so the batch does not change it. It is follow-up 2.

### Follow-ups from the audit

| # | Follow-up |
| --- | --- |
| 1 | Give the parent's list its own status for a child that is parked in `error`. Then the parent's own count holds the child while it is parked. |
| 2 | Issue `#193`: write the parent's record `session.child_cleanup_completed` after the database delete, or correct it when the delete fails. |
| 3 | Issue `#513`: one confirmed, idempotent write for held prompts. It closes the three hold cases of "The exact guarantee for the first prompt". An ordinary held prompt on main has the same cases. |
| 4 | Issue `#515`: let the orchestration path ask the catalog for the child count before it refuses a spawn. No activity of today returns that count. See ruling R5 (a). |
| 5 | Tell a parked child from a child in a retry backoff, for `wait_for_agents` and for the parent's own count. The listing's status reads `error` for both. See ruling R5 (b). |

## Review of the audit fixes

A second independent review read the audit fixes at head `1dd04397`. It read the code and ran no test.
It confirmed three things: no existing test was edited, no frozen version changed, and findings 7 and 8 are fixed.
It reported three blockers, two important findings and one minor finding. The coordinator ruled on each, as R1 to R6.

| Ruling | Issue | Finding of the review | Status | What was done |
| --- | --- | --- | --- | --- |
| R1 | `#513` | An attempt that returned an error set the bit `promptRecorded`. An error before turn start then lost the first prompt. | Fixed | The bit now comes from a record step. Commit `15a2d5d0a`. |
| R2 | `#513` | A gate that held a later attempt lost the record, or wrote it twice. | Fixed | The hold path reads the same bit. Commit `15a2d5d0a`. |
| R3 | `#513` | The model assumed that an error follows turn start. It had no gate. | Fixed | `OpeningPrompt` has both, in 25 cases. It found one more trace, and the fix covers it. |
| R4 | `#518` | The reason value `vision_check_failed` is a contract change without the owner's approval. | Kept for the owner | Open point 9 and the issue's design document say that it is not yet approved. Commit `a121b5929`. |
| R5 (a) | `#515` | The orchestration path can refuse a spawn from the parent's own list, without the catalog's count. | Open | A test shows it, as an expected failure. A fix needs a new activity. Commit `32c838555`. |
| R5 (b) | `#466` | A child in a retry backoff reads `error`. The parent dropped the rest of a wait for it. | No longer applies: `#517` is removed | An interrupted wait always resumes. Commits `8221eca59` and `3bb8fae3a` are reverted with the rule. The `wait_for_agents` part is follow-up 5. |
| R6 | `#513` | The changelog and two documents overstated "recorded once". | Fixed | They say one record for each first prompt. Commit `15a2d5d0a`. |

### R1 and R2: the first prompt's record after an early error or a gate

A turn that fails runs again, and each run is an attempt. Turn start is the database step that starts a turn and writes its prompt record.
At `1dd04397` the orchestration took every returned error as proof that turn start had run.

| Step | What happens at `1dd04397` | Records of the first prompt |
| --- | --- | --- |
| 1 | A manager starts child C with the task T. Attempt 1 cannot get the session lock, and returns an error before its turn start. | 0 |
| 2 | The orchestration sets `promptRecorded` for the retry. | 0 |
| 3 | The retry runs with the bit. The worker gives turn start no prompt record. The model answers. | 0 (wrong: the first prompt is missing) |

With the fix, the bit means that a record step confirmed the record.

| Step | What happens with the fix | Records of the first prompt |
| --- | --- | --- |
| 1 | As above. The result of attempt 1 does not say that a record exists. | 0 |
| 2 | **The orchestration sets no bit.** | 0 |
| 3 | The retry runs without the bit. Turn start writes the marked record. The model answers. | 1 |

Two steps can write the record: turn start, and the hold path when a gate refuses an attempt. Both read the same bit.

| Who | What it does |
| --- | --- |
| The worker, in an attempt's result | An error result and a gate's wait say whether the record exists. |
| The worker, when an attempt ends before its turn start | It reads the session row: did this turn number already start? An earlier attempt may have started it and then thrown. |
| The orchestration, after an error result | It gives the result's bit to every later attempt. It never sets a bit of its own. |
| The orchestration, in the hold path | It writes the record only when the refused attempt's result has no bit. |

| Case of a gate on a later attempt | At `1dd04397` | With the fix |
| --- | --- | --- |
| Attempt 1 throws before turn start. The workspace gate holds the retry. | No record | 1 record, written by the hold path |
| Attempt 1 records the prompt and throws. A gate holds the retry. | The budget gate wrote a second record | 1 record |
| Attempt 1 records the prompt and returns an error. The budget gate holds the retry. | 2 records | 1 record |
| Four attempts lose the connection. The workspace gate holds the fresh attempt. | 2 records | 1 record |

The model found one more trace on the first form of this fix: a record, a throw, then an error before turn start.
That form read the session row only when a gate refused. The read now runs whenever an attempt ends before its turn start.

| New in this round | Where |
| --- | --- |
| One optional field of the turn activity's result, `promptRecorded` | Only an error result or a gate's wait of a first prompt's attempt has it. |
| One read of the session row | Only when a first prompt's attempt ends before its turn start. |

### The exact guarantee for the first prompt

A session's first prompt has one record, except in three cases. Each of them needs a gate that holds the prompt.

| Hold case | Result | On main, for an ordinary held prompt |
| --- | --- | --- |
| (a) The hold's event write fails. The writer is best-effort. | No record | The same |
| (b) The hold activity's reply is lost after its write, and the activity runs again. | Two records | The same |
| (c) An abandoned attempt starts its turn late, after the hold's write. | Two records | The same |

Each case changes the transcript only: the model still gets the prompt. Before this batch, main recorded no first prompt at all.
The follow-up is one confirmed, idempotent write for held prompts (follow-up 3).

A third read-only review traced 14 paths of the first prompt at head `dafe988f`. Thirteen end with exactly one record, and a real repeat adds its own record.
It reported case (a) as a blocker. The coordinator ruled it a follow-up, for the reasons above.
It also confirmed four things. The session-row read fits the worker, and frozen versions ignore the new fields. The wait fix adds no endless wait, and no owner rule is broken.

Tests: `opening-prompt-gates.test.js` has 5 cases on the real orchestration and the real database. The 4 cases written first fail at `1dd04397`.
`opening-prompt-held.test.js` has 21 cases with the real turn activity and the real turn end. At `1dd04397`, 7 of the first 20 fail.

### R5: the child limit and the wait, for a child in state `error`

Part (a) is the limit on the orchestration path. Two cases were tested on the real orchestration code.

| Case | Result at `1dd04397` | Decision |
| --- | --- | --- |
| 99 children at work and one parked in `error`; a spawn on the orchestration path | Refused, with the limit's words. The parent's own list counts 99, and the count at creation counts 100. | Right. The test stays as a passing test. |
| The parent's own list holds 100 entries, and the catalog counts fewer | Refused from the own list, before the catalog is asked | Open. The test stays as an expected failure. |

The second case is not fixed, because no small fix exists.

| Option | Why not |
| --- | --- |
| Remove the refusal from the parent's own list | Existing tests in two files require that refusal before any other step. No existing test may be edited. |
| Ask the catalog for the count before the refusal | No activity of today returns that count. A new activity is a new primitive. It is follow-up 4. |

Part (b) is a child in a retry backoff. Such a child retries by itself, and its status reads `error`, as for a parked child.
The same test ran on the batch head and on main.

| Effect on a child that the parent remembers as `failed` | Main | Batch | Decision |
| --- | --- | --- | --- |
| A `wait_for_agents` on the child | Answered at once, with the old failure | The same | No change. It is follow-up 5. |
| The rest of an interrupted wait | Kept. It fires after the remaining time. | The same | No longer applies: `#517` is removed. |

At `1dd04397` the rule of issue `#517` dropped the rest of the wait for such a child.
A fix followed in commits `8221eca59` and `3bb8fae3a`. Both commits are reverted with the rule.

Tests: `retry-exhausted-child-parent.test.js` has 13 cases, one of them the expected failure of part (a).

## Upgrade

**Stop every worker, deploy, then start them. Do not roll the workers.**

| Change | Effect on an upgrade |
| --- | --- |
| Session orchestration 1.0.88 | New sessions start at 1.0.88. A worker of 0.8.25 does not have it. Version 1.0.87 is frozen and stays registered for replay. |
| Child limit of 100 | No child is stopped or deleted. A session that already holds 100 or more children that have not ended is refused at its next spawn. |

Issues `#466`, `#193`, `#513` and `#515` change the orchestration. They share one new version, 1.0.88. There is no 1.0.89.

## Key terms

| Term | Meaning |
| --- | --- |
| Intermediate PR | The pull request that one issue-to-pr run opened for one issue. This batch merges them into one pull request. |
| Session | One conversation with an agent. A worker runs each prompt of a session as a turn. |
| Orchestration version | The version of the durable program that drives a session's turns. An old version stays in the code so that running sessions can replay. |
| Snapshot | The saved copy of a session's folder in the snapshot store. A versioned snapshot carries a version number. An old-format (legacy) snapshot does not. |
| TLA+ and TLC | TLA+ is a language for models of concurrent systems. TLC is the tool that checks every state of a model. |
| Promise | A property that a model must keep, written as a promise to the user. |
| Expected violation | A case that must fail. It models old code or a removed protection, and proves that the model can see the fault. |

## Included issues

| Issue | Title | Intermediate PR | Documents | What changed |
| --- | --- | --- | --- | --- |
| `#193` | Session delete reports "Session deleted" even when the delete step fails | `#511` | [design](../issue-193/design-spec.md) · [impl](../issue-193/impl-spec.md) · [test](../issue-193/test-spec.md) · [report](../issue-193/implementation-report.md) | The delete step retries temporary database errors. A delete that still fails is reported as an error, with state `failed`. |
| `#317` | Blob store: a failed snapshot probe lets legacy dehydrate/checkpoint overwrite a versioned snapshot | `#508` | [design](../issue-317/design-spec.md) · [impl](../issue-317/impl-spec.md) · [test](../issue-317/test-spec.md) · [report](../issue-317/implementation-report.md) | The idle cleanup skips a session whose stored snapshot it cannot read. An old-format save is conditional. Every local folder is moved away before it is deleted. It adds the `SnapshotStore` model. |
| `#466` | Exhausting MAX_RETRIES in handleGenericRetry omits blockedError, resets session status/CMS row to idle, and leaves parent sessions unnotified | `#510` | [design](../issue-466/design-spec.md) · [impl](../issue-466/impl-spec.md) · [test](../issue-466/test-spec.md) · [report](../issue-466/implementation-report.md) | A prompt that fails three times leaves the session in `error`, records one error event and tells the parent. It opens orchestration 1.0.88. |
| `#507` | Build one comprehensive TLA+ model of turn consistency across runtime memory, worker disk, blob store and CMS under network and worker failures | `#514` | [model guide](../../formal/session-consistency/README.md) · [promises](../../formal/session-consistency/promises.md) · [plain-English version](../../formal/session-consistency/TurnConsistency.plain.md) · [code map](../../formal/session-consistency/CORRESPONDENCE-e5785173.md) · [review log](../../formal/session-consistency/REVIEW.md) | A TLA+ model with its promises, 184 TLC cases, a code map and tests for four findings. No product behavior changes. |
| `#513` | Chat pane: always show a session's first prompt (bootstrap prompts are never recorded) | `#523` | [design](../issue-513/design-spec.md) · [impl](../issue-513/impl-spec.md) · [test](../issue-513/test-spec.md) · [report](../issue-513/implementation-report.md) | The first prompt of a session that an agent or a Workflow starts is recorded once and shown as the first row. Orchestration 1.0.88 keeps the bootstrap flag on every attempt of a prompt. |
| `#515` | spawn_agent: the 50-child limit counts different children in the orchestration and inside the turn | `#522` | [design](../issue-515/design-spec.md) · [impl](../issue-515/impl-spec.md) · [test](../issue-515/test-spec.md) · [report](../issue-515/implementation-report.md) | One rule counts every child that has not ended. The limit goes from 50 to 100. |
| `#518` | Copilot SDK 2: image attachments are dropped as no_vision_support when a session runs on its own GitHub token | `#521` | [design](../issue-518/design-spec.md) · [impl](../issue-518/impl-spec.md) · [test](../issue-518/test-spec.md) · [report](../issue-518/implementation-report.md) | On Copilot SDK 2 the image check asks with the session's own token. A failed check is reported as a failed check. |

Pull request `#514` has no `docs/botdocs` folder. Its documents are the model's own files, linked above.
Pull requests `#508` and `#514` were written by Blackfinger child sessions, not by issue-to-pr runs.

## What went wrong, and what each fix does

| Issue | What went wrong for the user or the caller | What the fix does |
| --- | --- | --- |
| `#193` | A caller that deleted a session was told "Session deleted" even when the database delete failed. The session stayed in the list. | The delete is tried again on a temporary database error. The caller hears "Session deleted" only after the delete worked, and an error otherwise. |
| `#317` | After a storage error, an idle worker could save an old copy of a session over a newer one. A half-deleted local folder could also be trusted later. The session lost its newest turns with no notice. | The idle cleanup leaves a session alone when it cannot read the stored copy. An old-format save writes only over the copy that it checked. A folder is moved away by one rename before it is deleted. |
| `#466` | When a prompt failed three times, the session went back to idle and showed no error. A parent agent waited with no notice. | The session stays in the error state, with one lasting error event for that prompt. The parent gets a failure notice. |
| `#507` | No single model checked that the five copies of a session's state stay consistent when calls fail and workers die. | The batch adds that model, its cases and tests for four of its findings. Product behavior does not change. |
| `#513` | When an agent or a Workflow started a session, the chat pane did not show what the session was asked to do. | The first prompt is recorded once, with its real sender, and shown as the first row. |
| `#515` | A session could pass its child limit, because idle children did not count inside a turn. | Every child that has not ended counts, on every path, with one refusal text. The limit is 100. |
| `#518` | With Copilot SDK 2, a session on its own GitHub token lost every image attachment. | The image check uses the session's own token. A check that fails is reported as failed, not as "no image support". |

## Rules relaxed

The owner, Affan Dar, relaxed these rules for these issues only (dates in PST). Every other rule stays strict.
Issues `#317` and `#507` relaxed no rule.

| Issue | Rule | Exactly what was touched | Approval |
| --- | --- | --- | --- |
| `#466` | `orchestration-version` | Froze 1.0.87 in `packages/sdk/src/orchestration_1_0_87/` and opened 1.0.88. Added `packages/sdk/test/unit/orchestration-freeze-1-0-87.test.mjs`. Updated `orchestration-version.ts`, `orchestration-registry.ts`, `orchestration.ts`, `orchestration/index.ts` and `docs/developer/legacy-orchestration-build.md`. | 2026-12-11 |
| `#466` | `existing-test-edit` | Version pins and registry lists only, in 14 files: `workflow-intake-native-fixture.js`, `orchestration-older-versions-compat.test.js`, `orchestration-retired-versions.test.js`, `orchestration-workspace-compat.test.js`, `workflow-full-engine-sessions.test.js`, `orchestration-freeze-1-0-82.test.mjs`, `orchestration-freeze-1-0-84.test.mjs`, `orchestration-freeze-1-0-85.test.mjs`, `orchestration-freeze-1-0-86.test.mjs`, `orchestration-intake-1-0-83.test.mjs`, `orchestration-registry-modules.test.mjs`, `orchestration-retired-versions.test.mjs`, `workflow-intake-activities.test.mjs`, `workflow-milestone-worker.test.mjs`. | 2026-12-11 |
| `#193` | `orchestration-version` | Changes 1.0.88, which `#466` opened: `orchestration/agents.ts`, `orchestration/index.ts`, `session-proxy.ts` and `client.ts`. | 2026-12-11 |
| `#193` | `existing-test-edit` | None. The base branch of `#466` already updated the version pins. | 2026-12-11 |
| `#513` | `orchestration-version` | Changes 1.0.88 in place, in three files. `orchestration/turn.ts`: a retry keeps the bootstrap flag, `promptRecorded`, and the hold path's record. `orchestration/state.ts`: `OwnedRetry.promptRecorded`. `orchestration/queue.ts`: the dispatch of the owed retry. No frozen version is touched. It edits no existing test. | 2026-12-13 08:14 |
| `#515` | `orchestration-version` | Changes 1.0.88 in place: `MAX_SUB_AGENTS` from 50 to 100 in `orchestration/state.ts`, and the refusal text in `orchestration/agents.ts`. No frozen version is touched. | 2026-12-12 21:09 |
| `#515` | `existing-test-edit` | Six files: `workflow-child-budget.test.mjs`, `workflow-scripts-gate.test.mjs`, `child-lifecycle-parent-view.test.js`, `workflow-start-limits.test.js`, `workflow-child-spawn-store.test.js`, `workflow-start-review.test.js`. The edits are the limit (50 to 100, 49 to 99), the counted child states and the refusal text. | 2026-12-12 21:09 |
| `#515` | `documented-limit` | The child limit goes from 50 to 100 in `docs/user-guide/workflows.md`, `docs/architecture/system.md`, `docs/architecture/orchestration/design.md` and the Workflow skills `workflow-limits` and `workflow-patterns`. | 2026-12-12 21:09 |
| `#518` | `existing-test-edit` | Exactly two tests in `packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs`. See the next section. | 2026-12-12 22:09 |

## Existing tests changed (for owner review)

Issue `#518` changes two tests in `packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs`.
Both tests keep their three original assertions for Copilot SDK 1, in an `else` branch.
For Copilot SDK 2 they assert the new behavior: one shared runtime, and a model list read with the session's own token.

| Test | Old assertion (still used for SDK 1) | New assertion for SDK 2 | Reason |
| --- | --- | --- | --- |
| `#396: cold vision lookup without workspaceRoot reuses a started same-credential runtime and keeps per-user tokens isolated` | The lookup starts a second runtime, and the last call is `listModels:runtime2`. | The lookup stays on one runtime, calls `rpc.models.list` with the user's token, and gets that account's list. | SDK 2 serves every token from one shared runtime. A second runtime is the SDK 1 design. |
| `#396 (review R1): getOrCreate runtime-loss teardown bounds hung disconnect and BYOK-detection throw preserves per-user token` | The per-user token leads to a second runtime, and the last call is `listModels:runtime2`. | The per-user token is kept, and the lookup calls `rpc.models.list` with it on the one runtime. | The same reason. The test still proves that the token survives the thrown error. |

## Flagged test-file edits

The compatibility check lists every existing test, fixture or test helper that lost a line.
The command was `git diff --numstat --diff-filter=MDRT -M origin/main...HEAD`.
It flags 20 files. Each hunk was read. Every edit is one that a relaxed rule above allows.

| Files | Issue | What the edit is |
| --- | --- | --- |
| The 13 version-pin files of `#466` named above (`orchestration-retired-versions.test.js` has no deleted line) | `#466` | `1.0.87` becomes `1.0.88` as the latest version, and `1.0.87` joins the lists of older versions. |
| `workflow-child-budget.test.mjs`, `workflow-scripts-gate.test.mjs`, `child-lifecycle-parent-view.test.js`, `workflow-start-limits.test.js`, `workflow-child-spawn-store.test.js`, `workflow-start-review.test.js` | `#515` | The limit, the counted child states and the refusal text. |
| `teardown-deadlines-and-idle-residuals.test.mjs` | `#518` | The two tests of the section above. |

No other existing test, fixture, snapshot or helper has an edited or deleted line.

## How the branches were combined

The branch starts at `origin/main` and merges each pull request branch with `git merge --no-ff`.

| Step | Pull request | Issue | Result |
| --- | --- | --- | --- |
| 1 | `#510` | `#466` | Clean merge. |
| 2 | `#511` | `#193` | Clean merge. The branch is stacked on `#466`, so `#466` went first. |
| 3 | `#514` | `#507` | Conflicts in `client.ts` and `orchestration/turn.ts`, resolved. |
| 4 | `#523` | `#513` | Clean merge. |
| 5 | `#522` | `#515` | Clean merge. |
| 6 | `#519` | `#516` | Clean merge. Reverted in step 10. |
| 7 | `#524` | `#517` | Clean merge. Reverted in step 11. |
| 8 | `#521` | `#518` | Clean merge. |
| 9 | `#508` | `#317` | Merged last, as instructed. Conflicts in eight files, resolved. |
| 10 | `#519` | `#516` | The merge of step 6 is reverted with `git revert -m 1`, after all-providers run 1. The revert had no conflict. |
| 11 | `#524` | `#517` | The merge of step 7 is reverted with `git revert -m 1`, after the owner's decision of 2026-12-13. Two later commits that narrowed its rule are reverted first. The model files had conflicts, resolved by hand. |

| Conflict | Files | How it was resolved |
| --- | --- | --- |
| `#507` against the `#466` chain | `packages/sdk/src/client.ts`, `packages/sdk/src/orchestration/turn.ts` | Pull request `#514` adds only `TLA+:` comments there. The chain's code is kept. Each comment sits on the line that now does the step it names. |
| `#317` against the comments of `#507` | `packages/sdk/src/blob-store.ts`, `session-store.ts`, `session-manager.ts` | The code of `#508` is kept. Both models' comments are kept. Eight comments of `#507` moved to the lines that replaced their old lines. |
| `#317` against the `#466` chain | `docs/formal/session-orchestration`: `README.md`, `cases.json`, `cases.tsv`, `SHA256SUMS` | The case lists are merged: 260 cases of the chain and 89 new `SnapshotStore` cases give 349. The checksum file was written again. |
| `#317` against `#507` | `CHANGELOG.md` | Both entries are kept. |

## Formal models

The batch touches two model folders. Every case of both folders ran with TLC 2.19.
Each case has a limit of 2,400 seconds. A case counts only when it ends as its case list expects.
The last run of `session-orchestration` is after the removal of issue `#517`. It holds every code change of the batch.

| Model folder | Cases | As expected | PASS | Expected violations | Timeouts | Longest case |
| --- | --- | --- | --- | --- | --- | --- |
| `docs/formal/session-orchestration` (23 models), on `45a8509bd` | 364 | 364 | 143 | 221 | 0 | 599 seconds |
| `docs/formal/session-consistency` (`TurnConsistency`), on `a121b5929` | 184 | 184 | 53 | 131 | 0 | 715 seconds |

The models that the owner's instructions name:

| Model | Folder | Cases | As expected | PASS | Expected violations |
| --- | --- | --- | --- | --- | --- |
| `SnapshotStore` (issue `#317`) | `session-orchestration` | 89 | 89 | 48 | 41 |
| `OwnedRetry` (issue `#466`) | `session-orchestration` | 35 | 35 | 12 | 23 |
| `TimerInterrupt` (the model of main; the cases of issue `#517` are removed) | `session-orchestration` | 5 | 5 | 3 | 2 |
| `OpeningPrompt` (issue `#513`, audit finding 1, rulings R1 to R3, new) | `session-orchestration` | 25 | 25 | 3 | 22 |
| The 19 other models of the folder | `session-orchestration` | 210 | 210 | 77 | 133 |
| `TurnConsistency` (issue `#507`) | `session-consistency` | 184 | 184 | 53 | 131 |

The `session-orchestration` folder holds the cases of both merged lines: 260 cases of the 1.0.88 chain and the 89 `SnapshotStore` cases.
The audit fixes add the 12 cases of the new `OpeningPrompt` model. The review of the audit fixes adds 13 more.
The chain's 260 cases held 10 `TimerInterrupt` cases of issue `#517`, and the two rounds added 5 more.
The removal of `#517` takes those 15 away: 349 + 25 - 10 = 364.

| Run | Code | `session-orchestration` | `session-consistency` |
| --- | --- | --- | --- |
| First run | Merge commit `4298b88b` | 349 of 349 as expected | 184 of 184 as expected |
| After the audit fixes of findings 4, 5, 7 and 8 | `eabc5a962` | 351 of 351 as expected | 184 of 184 as expected |
| After the fix of finding 1 | `ea435651b` | 363 of 363 as expected | 184 of 184 as expected |
| After the review of the audit fixes | `3bb8fae3a` and `a121b5929` | 379 of 379 as expected | 184 of 184 as expected |
| After the removal of `#517` | `45a8509bd` | 364 of 364 as expected | Not run again: no input of the model changed |

The first four runs of `session-orchestration` held the cases of issue `#517`: 10, 12, 12 and 15 of them.
The `TurnConsistency` run is on `a121b5929`. The code commits after it change no code that this model covers.
Its annotation check ran again on `45a8509bd`. Later commits change documents only.

| Check | Result |
| --- | --- |
| `docs/formal/session-consistency/check-annotations.py` | 118 rows with a comment, 118 comments in the code, 0 differences. |
| `SnapshotStore` comments against the branch of `#508` | 54 comments in 5 files. Same actions, same lines. |
| `OwnedRetry` and `TimerInterrupt` comments against the branch of `#517` | 3 and 4 comments. Same actions, same lines. |
| The same comments after the audit fixes, against `9f31fc9b` | `SnapshotStore` 54, `OwnedRetry` 3 and `TurnConsistency` 118: same actions, same lines. `TimerInterrupt` has one more, `SeenActive`. `OpeningPrompt` has 5 new comments, all `Attempt`. |
| The same comments after the review of the audit fixes, against `1dd04397` | `SnapshotStore` 54, `OwnedRetry` 3 and `TurnConsistency` 118: same actions, same lines. `TimerInterrupt` has one more, `FinishReply`. `OpeningPrompt` has 3 more: two `Attempt` and one `Hold`. |
| The same comments after the removal of `#517`, against `16d5b97d5` | `SnapshotStore` 54, `OwnedRetry` 3, `OpeningPrompt` 8 and `TurnConsistency` 118: same actions, same lines. `TimerInterrupt` has no comment left: its 6 comments named actions of the removed rule. |
| `TurnConsistency` comments against the branch of `#507` | 118 comments in 10 files. Same actions. Nine comments sit on the lines that replaced their old lines. |
| `check-packet.sh` in both folders | Passes: the case lists generate, and `SHA256SUMS` matches. |

The model of `#507` describes main at `e5785173`. It has a switch for each of three changes that this batch also merges.
Its default cases keep those switches off, so they still describe main.

| Change in this batch | Switch in the `TurnConsistency` model | Cases that already run with the switch on |
| --- | --- | --- |
| `#466`: a read no longer hides a final error | `F466` | `fix.f10-as-filed-with-466`, `find.f10b-after-466`, `find.f10c-read-race-after-466` |
| `#317`: the idle cleanup skips a session whose probe failed | `F317c` | `tc.sweep-probe-next` |
| `#317`: the old-format upload is conditional (finding F5) | proposed fix `cond-upload` | `fix.f5-cond-upload`, `fix.f5-new-session-cond-upload` |
| `#317`: the old-format restore swaps the folder in (finding F15) | proposed fix `legacy-swap` | `fix.f15-legacy-swap` |

Follow-up: bind the `TurnConsistency` model to the merged code. Turn these switches on by default and update the line numbers of its code map.

## Tests on the combined head

All tests ran on the dev workspace pod, on Node 24.22.1 and local PostgreSQL 16.15.
The full all-providers run also uses the live HorizonDB test cluster. Its report is [all-providers-report.md](all-providers-report.md).

### Full all-providers run 5 (head `45a8509bd`, the final code, without `#517`): no failure from the batch

| Provider | Tests | Pass | Fail | Skipped |
| --- | --- | --- | --- | --- |
| Local PostgreSQL 16 | 5,117 | 5,085 | 5 | 27 |
| Live HorizonDB | 2,380 | 2,336 | 30 | 14 |

The run took 149 minutes. Its exit code is 1, because of the 35 failures. None comes from the batch.
The batch edits none of the failing test files. Later commits change documents only.

| Failing tests | Provider | Cause | Evidence |
| --- | --- | --- | --- |
| `model-catalog-truth.test.js` (1 test) and `model-selection.test.js` (2 tests) | PostgreSQL | Fails on main too | The dev workspace's model catalog has no `claude-sonnet-5`. The same 3 tests fail with the same errors on a clean `origin/main`. |
| `workflow-migration-0089.test.js`, 1 test | PostgreSQL | The test environment; fails on main too | `could not resize shared memory segment ... No space left on device`. The pod's shared memory is full with segments of other tasks' databases. The test fails the same way on `origin/main` at the same time. |
| `workflow-session-definitions-real-model.test.js`, 1 test | PostgreSQL | The test environment | A live model did not start the Workflow in that run. The test passes two times alone on the same commit. |
| 30 tests in 16 files, all time limits | HorizonDB | The test environment | The cluster's own `pg_durable` worker held transactions of up to 12 minutes. Every concurrent index build of the migrations waited for them. The 16 files, and a 17th whose setup timed out, pass two times alone on the same commit: 128 of 128 tests. |

The 14 skipped tests on HorizonDB are the usual 7 and the 7 tests of the file whose setup timed out.
The other suites of the run passed with 0 failures. The report has the command, the counts, the cluster snapshots and the list of the 16 files.

### Checks after the removal of `#517` (head `45a8509bd`)

| Step | Command | Result |
| --- | --- | --- |
| Build, type check, privacy check | `npm run build`, `npm run lint`, `node scripts/check-repository-privacy.mjs` | Pass. |
| SDK unit tests | `npm run test:unit --workspace=pilotswarm-sdk` | 3,383 tests: 3,382 pass, 1 skipped, 0 fail. |
| SDK API tests | `npm run test:api --workspace=pilotswarm-sdk` | 64 tests: 64 pass. |
| App tests (host, CLI, web, UI, MCP) | `npm test --workspace=pilotswarm` | 2,555 tests: 2,533 pass, 22 skipped, 0 fail. |
| Targeted local tests on PostgreSQL, 109 files of `packages/sdk/test/local` | `vitest run` | 108 files pass, 1 file skipped. 1,755 tests: 1,749 pass, 5 expected failures, 1 skipped, 0 fail. |

The 109 files are the list of the earlier targeted run with one change.
`interrupted-wait-drop.test.js` left the list, and the new `interrupted-wait-always-resumes.test.js` joined it.

| Run of `interrupted-wait-always-resumes.test.js` | Result |
| --- | --- |
| The head `45a8509bd` | 2 of 2 tests pass. |
| `origin/main` at `e72cfe00` | 2 of 2 tests pass. |
| The head before the removal, `16d5b97d5` | 2 of 2 tests fail: the wait does not resume. |

### Full all-providers run 4 (head `dafe988f`, with `#517`): no failure from the batch

| Provider | Tests | Pass | Fail | Skipped |
| --- | --- | --- | --- | --- |
| Local PostgreSQL 16 | 5,135 | 5,103 | 5 | 27 |
| Live HorizonDB | 2,398 | 2,390 | 1 | 7 |

The run took 99 minutes. Its exit code is 1, because of the 6 failures. None comes from the batch.

| Failing tests | Provider | Cause | Evidence |
| --- | --- | --- | --- |
| `model-catalog-truth.test.js` (1 test) and `model-selection.test.js` (2 tests) | PostgreSQL | Fails on main too | The dev workspace's model catalog has no `claude-sonnet-5`. The same 3 tests fail with the same errors on a clean `origin/main`. |
| `workflow-notice-empty-answer-real-model.test.js`, 1 test | PostgreSQL | The test environment | The live model answered with a rate-limit error. The batch does not edit the file. It passes two times alone on the same commit. |
| `tool-name-collisions.test.js`, 1 test | PostgreSQL | The test environment | No model reply in 60 seconds. The batch does not edit the file. It passes two times alone on the same commit. |
| `contracts.test.js`, 1 test | HorizonDB | The test environment | A live model listed its tools wrongly. The batch does not edit the file. It passes three times alone against HorizonDB on the same commit. |

The other suites of the run passed with 0 failures. The report has the command, the counts of every suite, the evidence and the skipped tests with their reasons.

### Full all-providers run 3 (head `1dd04397`, with the audit fixes and `#517`): no failure from the batch

| Provider | Tests | Pass | Fail | Skipped |
| --- | --- | --- | --- | --- |
| Local PostgreSQL 16 | 5,106 | 5,070 | 9 | 27 |
| Live HorizonDB | 2,369 | 2,358 | 4 | 7 |

The run took 106 minutes. The second dev workspace ran tests and the model checker at that time, with the same model pool.

| Failing tests | Provider | Cause | Evidence |
| --- | --- | --- | --- |
| `model-catalog-truth.test.js` (1 test) and `model-selection.test.js` (2 tests) | PostgreSQL | Fails on main too | As in run 4. |
| Six files, 1 test each: `cms-seq-nodemap`, `session-regen`, `workflow-notice-empty-answer-real-model`, and three files of `sub-agents` | PostgreSQL | The test environment | The batch edits none of these files. Alone on the same commit, the 6 files pass with 9 of 9 tests. All six pass in run 4. |
| `cms-seq-nodemap` (1 test), `contracts` (2 tests), `sweeper-final-check` (1 test) | HorizonDB | The test environment | The batch edits none of these files. Alone against HorizonDB on the same commit, the 3 files pass with 38 of 38 tests. |

### Checks after the audit fixes (head `ea435651b`)

| Step | Command | Result |
| --- | --- | --- |
| Build, type check, privacy check | `npm run build`, `npm run lint`, `node scripts/check-repository-privacy.mjs` | Pass. |
| SDK unit tests | `npm run test:unit --workspace=pilotswarm-sdk` | 3,383 tests: 3,382 pass, 1 skipped, 0 fail. |
| SDK API tests | `npm run test:api --workspace=pilotswarm-sdk` | 64 tests: 64 pass. |
| App tests (host, CLI, web, UI, MCP) | `npm test --workspace=pilotswarm` | 2,555 tests: 2,533 pass, 22 skipped, 0 fail. |
| Targeted local tests on PostgreSQL, 108 files of `packages/sdk/test/local` | `vitest run` | 107 files pass, 1 file skipped. 1,744 tests: 1,739 pass, 4 expected failures, 1 skipped, 0 fail. |

The 108 files are the 63 files of the first targeted run and 45 more.
The 45 are the new test files of the audit fixes and the tests of the code that they touch.
They cover the retry and handoff paths, the Workflow intake, the frozen-version and registry checks, and the replay of older versions.

One existing test showed a fault of the first draft of the fix for finding 1, and the draft changed.
`workflow-intake-orchestration.test.js` pins the fields of an owed retry.
The draft added `promptRecorded` to every owed retry after a returned error.
The fix now adds it only for a bootstrap prompt with a sender, which is the one prompt that the worker reads it for.
The test passes unchanged.

### Checks after the review of the audit fixes (head `3bb8fae3a`)

| Step | Command | Result |
| --- | --- | --- |
| Build, type check, privacy check | `npm run build`, `npm run lint`, `node scripts/check-repository-privacy.mjs` | Pass. |
| SDK unit tests | `npm run test:unit --workspace=pilotswarm-sdk` | 3,383 tests: 3,382 pass, 1 skipped, 0 fail. |
| SDK API tests | `npm run test:api --workspace=pilotswarm-sdk` | 64 tests: 64 pass. |
| App tests (host, CLI, web, UI, MCP) | `npm test --workspace=pilotswarm` | 2,555 tests: 2,533 pass, 22 skipped, 0 fail. |
| Targeted local tests on PostgreSQL, 109 files of `packages/sdk/test/local` | `vitest run` | 107 files pass, 1 file skipped, 1 file with one failure. 1,768 tests: 1,761 pass, 5 expected failures, 1 skipped, 1 fail. |

The 109 files are the 108 files of the earlier targeted run and `opening-prompt-gates.test.js`.
These checks ran on the second dev workspace, beside the model run. The first dev workspace ran full run 3 at that time.

The one failure is a live-CLI test in `turn-control.test.js`: "a steer held before the initial send is delivered right after it".
It timed out after 180 seconds while it waited for a model reply. The same file then passed two times alone, with 15 of 15 tests each.
The new file `child-retry-backoff-parent.test.js` joined the branch after the list was made. It ran alone: 5 of 5 tests pass.
That file left the branch with `#517`.

### Full all-providers run 2 (head `02f91ea5`, before the audit fixes, with `#517`): no failure from the batch

| Provider | Tests | Pass | Fail | Skipped |
| --- | --- | --- | --- | --- |
| Local PostgreSQL 16 | 5,087 | 5,056 | 4 | 27 |
| Live HorizonDB | 2,350 | 2,343 | 0 | 7 |

The run took 98 minutes. Its exit code is 1, because of the 4 failures on PostgreSQL. None comes from the batch.

| Failing tests | Provider | Cause | Evidence |
| --- | --- | --- | --- |
| `model-catalog-truth.test.js` (1 test) and `model-selection.test.js` (2 tests) | PostgreSQL | Fails on main too | The dev workspace's model catalog has no `claude-sonnet-5`. The same 3 tests fail with the same errors on a clean `origin/main`. |
| `cms-event-type-filter.test.js`, 1 test | PostgreSQL | The test environment | `could not open relation with OID ...`. A read of `pg_indexes` met an index drop of a parallel test. The file equals main and passes on three re-runs. |

The report now covers run 5. This section is the record of run 2.

### Full all-providers run 1 (head `c2919e6f`, with pull requests `#519` and `#524`): red

| Provider | Tests | Pass | Fail | Skipped |
| --- | --- | --- | --- | --- |
| Local PostgreSQL 16 | 5,089 | 5,055 | 7 | 27 |
| Live HorizonDB | 2,352 | 2,343 | 2 | 7 |

The run took 97 minutes. Its failures have four causes.

| Failing tests | Provider | Cause | Evidence |
| --- | --- | --- | --- |
| `client-session-subscription.test.js`, 2 tests | Both | The batch: pull request `#519` | See "Excluded pull requests". The merge is reverted. |
| `model-catalog-truth.test.js` (1 test) and `model-selection.test.js` (2 tests) | PostgreSQL | Fails on main too | The dev workspace's model catalog has no `claude-sonnet-5`. The same 3 tests fail with the same errors on a clean `origin/main`. |
| `workflow-migration-0089.test.js`, 1 test | PostgreSQL | The test environment | `could not resize shared memory segment ... No space left on device`. The pod's shared memory was full. The file passes on a re-run and on `origin/main`. |
| `workflow-release-features-real-model.test.js`, 1 test | PostgreSQL | The test environment | A live model did not call the tool in that run. The file passes on a re-run and on `origin/main`. |

### Checks after the revert of pull request `#519`

| Step | Command | Result |
| --- | --- | --- |
| Build, type check, privacy check | `npm run build`, `npm run lint`, `node scripts/check-repository-privacy.mjs` | Pass. |
| SDK unit tests | `npm run test:unit --workspace=pilotswarm-sdk` | 3,383 tests: 3,382 pass, 1 skipped, 0 fail. |
| SDK API tests | `npm run test:api --workspace=pilotswarm-sdk` | 64 tests: 64 pass. |
| App tests (host, CLI, web, UI, MCP) | `npm test --workspace=pilotswarm` | 2,555 tests: 2,533 pass, 22 skipped, 0 fail. |
| Seven local test files on PostgreSQL | `vitest run`: `client-session-subscription`, `tool-composition-historical` (the migration pin), `pg-migrator`, `cms-event-type-filter`, `cms-read-bounds.integration`, `session-proxy-events`, `opening-prompt-worker` | 7 files pass, 34 tests pass. |

Full all-providers run 2 then ran on the head after the revert. Its result is above.

### Targeted tests before the first full run (with pull request `#519`)

These ran on the nine-branch merge, before pull request `#519` was reverted.

| Step | Result |
| --- | --- |
| Targeted local tests on PostgreSQL, 63 files of `packages/sdk/test/local` | 62 files pass, 1 file skipped. 986 tests: 981 pass, 4 expected failures, 1 skipped, 0 fail. |

The 63 local files are every local test that the batch added or changed, and every local test that an issue's test specification names.
That list did not hold `client-session-subscription.test.js`, so the failure showed only in the full run.
The table below lists the tests that the owner's instructions name.

| Test file | What it covers | Result |
| --- | --- | --- |
| `snapshot-hostile-environment.test.js` | `#317`: lost replies, crashes between steps, a delete that stops part-way, a reaped hydrate | 24 tests pass. |
| `turn-lifecycle.test.js` | `#317`: the idle cleanup with a failed probe, beside the existing lifecycle tests | 36 tests pass. |
| `turn-consistency-findings.test.js` | `#507`: four findings of the model, each with a test that reaches the scenario and a test of the promise | 4 pass. 4 fail as expected (`it.fails`): findings F1, F2, F3 and F11 are open on main. |
| `snapshot-protocol-fs.test.js` | The snapshot conformance tests on the filesystem store | 13 tests pass. |
| `snapshot-protocol-blob.test.js` | The same conformance tests on the blob store, against real Azure storage (`npm run test:local:snapshot-blob`) | Not run. The dev workspace has no Azure storage account. The test skips with a notice. |
| `blob-store.test.js` | The blob store against fake blob clients | 10 tests pass. |
| `workflow-intake-adoption.test.js` | The existing test that pull request `#525` breaks | 8 tests pass without `#525`. |

Findings F2 and F11 are the two that issue `#520` fixes. Their tests stay `it.fails`, as pull request `#514` wrote them.

## Excluded pull requests

| Pull request | Issue | Reason |
| --- | --- | --- |
| `#525` | `#520` A refused resume ends in a lossy replay that deletes the session's intact stored snapshot | PR 525 makes one existing test fail (`workflow-intake-adoption.test.js`, case `lossy-fresh control`, line 298: expects model runs `[1, 2]`, gets `[2]`). The owner has not approved a change to that test. From reading the code, production behavior is the same; the test's session-manager double did not reset the folder on a first turn. |
| `#519` | `#516` getSessionEvents: after_seq 0 returns the newest page, not the first page | PR 519 makes one existing test fail (`client-session-subscription.test.js`, both cases of "shares one poll and cursor for ... subscribers, including reconnect", line 28: expects the first poll's position to be `[0]`, gets `[undefined]`). The owner has not approved a change to that test. The fix makes position 0 mean "the first page", so it changed the clients to send no position at the start. The test pins the old call. Migration 0110 of the session catalog (CMS) leaves the batch with it. |
| `#524` | `#517` An interrupted wait is always resumed, so a finished session takes one more turn and answers twice | Dropped by the owner's decision on 2026-12-13. By design: an interrupted wait always resumes; one more turn and a repeated answer are accepted, a wait that is cancelled by a guess is not. Issue #517 is closed as by design. |

The evidence for `#525` is three runs of its test file.

| Code | Result of `workflow-intake-adoption.test.js` |
| --- | --- |
| `origin/main` at `e72cfe00` | All 8 tests pass. |
| Pull request `#525` alone, at `b5fce699` | 2 of 8 tests fail, both `lossy-fresh control`, with the assertion above. |
| This batch without `#525` | All 8 tests pass. |

The ten-branch merge with `#525` is kept as a local branch and a bundle. It was never pushed.
Pull request `#525` stays open and unchanged.

The evidence for `#519` is four runs of its test file on local PostgreSQL 16.

| Code | Result of `client-session-subscription.test.js` |
| --- | --- |
| `origin/main` at `e72cfe00` | Both tests pass. |
| Pull request `#519` alone, at `79eefa18` | Both tests fail: `expected [ undefined ] to deeply equal [ +0 ]`. |
| This batch with `#519`, at `c2919e6f` (all-providers run 1) | Both tests fail the same way, on PostgreSQL and on HorizonDB. |
| This batch after the revert | Both tests pass. |

After the revert nothing of `#519` is left: no migration 0110, no `docs/botdocs/issue-516` folder, and the three clients send the position as on main.
Pull request `#519` stays open and unchanged.

Pull request `#524` was merged in step 7 and ran in all-providers runs 1 to 4. The owner then dropped it.
Its rule cancelled the rest of a wait after a child update or a Workflow "ended" notice, when it saw no active child.

| What is left of `#524` after the revert | State |
| --- | --- |
| `orchestration/queue.ts`, `orchestration/turn.ts`, `types.ts` | No line of the pull request is left. The wait code equals main. |
| The note to the model when a notice interrupts a wait | The words of main: the remaining wait resumes. |
| `docs/botdocs/issue-517`, `interrupted-wait-drop.test.js`, `child-retry-backoff-parent.test.js` | Removed. |
| `TimerInterrupt` model | The file and the 5 cases of main. The 15 cases of the rule are removed. |
| New test `interrupted-wait-always-resumes.test.js` | It holds the by-design behavior. It passes on main too, and fails with the rule. |

## Issues not included

| Issue | Reason |
| --- | --- |
| `#402` Direct user turns can exhaust empty-response retries and appear idle without a reply | Part of `#402` is in pull request `#510`. The issue stays open: this batch says "Part of #402", not "Fixes". |
| `#520` | See "Excluded pull requests". |
| `#516` | See "Excluded pull requests". |
| `#517` | See "Excluded pull requests". The issue is closed as by design. |
