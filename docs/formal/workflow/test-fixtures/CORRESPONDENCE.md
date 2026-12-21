# Script test fixtures: code correspondence

Code binding: `c9304a390c33e4a7efff8e6836730557cbb79da4`.
The pre-fix comparison binds `81bc976159a0c3970f6674046521a8bef83f74d9`;
the legacy comparison uses the post-release snapshot
`a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce`.
Line ranges below refer to the code binding, not to this document's commit.
The model and result commits can therefore follow the code without a
self-referential hash.

Executed packet: `3e39a2bac9417d8563368dd892ed3792b7c0f80b`, 2026-12-16.
The [results and bounds](README.md#results) record TLC 2.19 / TLA+ 1.7.4:
24 of 24 expectations matched (14 safety passes, 10 expected violations,
no partial/model-error results in the final run). Largest search: 5,184
distinct states. The index and this note bind the runtime head above, not a
later documentation-only commit.

| Model boundary | Code at the binding |
|---|---|
| Immutable `admitted` | `service.ts:1907-1914,1935-1946`: request digest still hashes the canonical public fixture list; only a new admission stores the versioned container. `store.ts:9483-9517` returns an existing operation receipt before insertion; `store.ts:2622-2627,2670-2678` inserts the fixture text in the run transaction. No fixture-update API exists. |
| `Load` | `test-mode.ts:191-227` reads arrays as legacy and `{version:2,fixtures}` as admitted-call numbering. Unsupported/malformed envelopes throw. `runtime.ts:3423-3424` reads this before script entry, on every activity delivery. The historical null normalization in `store.ts:9526` is outside this rejection claim (see below). |
| `PreRefusal` | `runtime.ts:3428-3454`: concurrency, call limit, control/canvas restrictions, ungranted calls without matching fixtures, and argument validation precede both generations' counters. |
| `Oversize` | `runtime.ts:3455-3463`: new admissions bound arguments before incrementing; legacy admissions increment, then bound arguments inside `try/finally`. An ungranted oversized call already failed the fixture/grant check and counts in neither generation. |
| `Select`, `FirstBest` | `test-mode.ts:239-255`: arguments then visit then state then call then list order. `Score` is compared with lexicographic `Better` for ordering; both share `Eligible`/`Matches`, so eligibility is assumed, not independently checked. Repeating selection does not consume an entry. |
| `CommitCall` | `runtime.ts:3464-3478` and `store.ts:9549-9597`: key is node execution plus call number; the implementation returns an existing row before considering a new fixture, and refuses tool/argument mismatch. The model checks key alignment and shifted-row collisions, not independently discriminating stored-response precedence. |
| `Ack` | `runtime.ts:3475-3493`: a persisted success or error is delivered after the transaction; an error is still an admitted call and consumes its number. |
| `Crash` | `runScript` is an activity, not a frozen generator. A lost delivery restarts it and its local counter. The model assumes interception rows survive; it does not independently establish that durability. The next worker's default is not the admission gate. |
| `ScopeIsolation` | `store.ts:9549` calls `workflowTestInterceptionId` with the full node execution ID. `Execs` distinguish branches, states or visits; each owns its counter and durable namespace. |

## Compatibility decision

The existing controller admission version is not a discriminant: old and new
test admissions otherwise both use controller 1.3.0. Freezing another controller
would widen this change beyond a test activity. Selector presence also cannot
identify newly admitted empty or unscoped tests. The explicit container version
uses the existing immutable `test_fixtures` text column, without a migration.
All readers use `storedTestFixtures` or `storedTestAdmission`.

Legacy fixture list bytes remain untouched. New stored containers intentionally
change format even when their fixture list is unscoped or empty. The request
digest still hashes the original list, so an idempotent retry of an old Start
returns the old run and its old container. A missing run/read failure does not
become a new-mode default. The unchanged `readTestFixtures` expression
`jsonOrNull(...) ?? []` normalizes both SQL NULL and JSON literal `null` text
to the legacy empty list before the admission parser sees them. Rejection of
unsupported/malformed envelopes excludes this historical normalization.

On upgrade, this worker can replay pending released legacy tests; cancelling
them is not required for numbering compatibility. Older workers cannot read
new envelopes and fail closed. Pause every source of new test admissions
until all test executors and readers are compatible. The existing test-mode
flag is not a fleet-version admission guard.

**Once v2 tests have been admitted, retain compatible executors/readers and
fix forward.** The isolated native-worker/PostgreSQL rehearsal used released
v0.8.26 (`9a97896ff6a138b8b9864cce21fade797b08c2db`) and candidate
`192a93ac8d00037e20e34c1bbb1c64f00fa0b912`. An old worker receiving v2
failed the test terminally before script entry. Old
`workflow_definition(operation:test,test_id:...)` reporting also failed with
`WORKFLOW_STORE_CORRUPT` for retained completed and cancelled v2 tests.

Any exceptional rollback requires both:

1. Execution quiescence: keep new test admissions paused, finish or cancel
   active v2 tests through compatible workers, and verify queues, leases and
   in-process callbacks are quiescent before old executors resume. Terminal
   run rows or an empty queue snapshot alone do not establish this.
2. An explicit reporting compatibility decision: retain a compatible reporting
   path or accept that old definition-test reports cannot read retained v2
   history. Finishing or cancelling tests does not change their envelopes;
   retaining only a reader does not protect pending execution on old workers.

Preserve history and receipts; do not rewrite or delete them to permit
rollback. Split reader/executor routing and actual fleet convergence require
separate deployment verification. The rehearsal is not a deployed-fleet
qualification. This does not change live Workflow permissions or require
cancelling live runs.

An unversioned test admitted by an unreleased intermediate PR build that already
changed counting cannot in general be distinguished from a legacy admission.
The compatibility promise is for released legacy arrays and versioned new
admissions, not a migration of ambiguous pre-release test data.

## Abstractions and limits

### Storage-depth follow-up

The serialization/read boundary is updated at
`f7f18066994414698a7b90e6fc4ebe70909b2a46`, after the code binding above.
`test-mode.ts:191-195` encodes the validated canonical fixture list before
adding the fixed version-2 envelope. `store.ts:9522-9541` validates that
envelope's list at the same root depth; only the exact supported envelope
gets this treatment. Common JSON limits and the public request digest are
unchanged. SQL NULL and JSON `null` retain their historical normalization.

A fixture response with 61 singleton arrays around a scalar reaches depth 64
from the list root. It must round-trip through legacy and version-2 storage;
62 arrays remain invalid. The unit regressions in
`workflow-definition-test-gaps.test.mjs` cover both boundaries, malformed
envelopes and the unchanged 256 KiB fixture-list cap. The PostgreSQL/runtime
regression in `workflow-test-mode.test.js` checks admission, idempotent retry,
stored reads and the exact script/interception response, including escaped
NUL and lone-surrogate text. At the follow-up binding, the SDK build/typecheck,
68 targeted units (five files) and 18 native PostgreSQL/runtime tests (two
files) passed. Before the fix, the two new units and the new native case
failed with `nesting exceeds 64 levels`.

This is code-level serialization evidence, not a new model claim. The
executed packet remains `3e39a2bac9417d8563368dd892ed3792b7c0f80b`; its
inputs and call-number/selector transition semantics are unchanged, so TLC
was not rerun. The table above retains its historical code binding.

### Model bounds

`Mode=selection` enumerates 16 specificity ceilings and 32 fixture entries
(two distinguishable answers per tier). Query domains are `arg`, `visit`,
`call` in `0..2` (absent, matching, different) and `state`, `tool` in `1..2`
(matching, different; no absent state/tool query). Fixture specificity fields
are 0/1, where 0 is wildcard. `Select` and `Oracle` share `Eligible`/`Matches`:
the check independently compares ordering on an assumed eligible set and
checks non-consumption, not matching eligibility itself. The TypeScript matcher
tests in `workflow-definition-test-gaps.test.mjs` cover null/mismatched
selectors. Selection and replay are separate checks, not end-to-end refinement.

The replay model bounds one or two node executions, two recorded calls after
one pre-entry refusal and one oversized attempt, and at most one crash at any
modeled script boundary, including after the store commit and before delivery.
Both earlier persisted rows and initially empty stores are checked. A seeded
legacy row's call 2 has answer X and call 3 answer Y: the pre-fix identical-call
case must expose Y being replaced by X, not merely a mismatch.

Seeded rows, fresh rows and the expected value all use the same deterministic
`Reply(e,p)`. Thus the replay check establishes call-number alignment and
detects pre-fix shifted-row collisions; it does not distinguish an existing
response from a freshly recomputed response at the correct key, nor establish
row survival after a crash. Actual response precedence is covered by
`workflow-test-mode.test.js` at `69f78ea67b26fcca20bcf4a9da113a7d4b294824`:
PostgreSQL rows at calls 2/3 hold X/Y, while the current fixture would answer
`kept`; replay returns X/Y and adds no call-1 row.

State/visit cases are namespace-isomorphic to branches: their extra labels
do not alter transitions or checked behavior. Error variants change a reply
tag, not error handling; `missing` and `unknown` admissions take the same
abstract refusal. These are correspondence anchors, not independent semantic
proofs. The namespace check relies on the complete node execution identity,
not a separate fixture-consumption cursor.

Independent code evidence: 66 targeted unit tests passed at
`e74744660d0934ad1d204d43e20f79f9d851b4e6`; 17 native tests and eight
distinct guide-contract checks passed at `69f78ea67b26fcca20bcf4a9da113a7d4b294824`.
The post-release SDK snapshot `a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce` was compiled
and its actual reader/activity invoked with a stubbed store returning a
version-2 envelope: it refused before any script entry, interception or live
executor opening. This checks that reader boundary, not a full old-worker
deployment. Runtime source is identical at all these new-code pins.

JSON serialization, hashing collisions, byte-size arithmetic, SQL transactions,
script nondeterminism, process transport, concurrent calls in one script and
liveness are not proved here. TypeScript regressions cover real byte caps,
admission serialization/digests, actual scripts, branches, and zero live
executor openings. Crashes are finite and no fairness claim is made. A TLC
pass is a bounded model check, not a proof of the implementation.
