# Script test fixtures: code correspondence

Code binding: `c9304a390c33e4a7efff8e6836730557cbb79da4`.
The pre-fix comparison binds `81bc976159a0c3970f6674046521a8bef83f74d9`;
the released legacy behavior is at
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
| `Load` | `test-mode.ts:191-227` reads arrays as legacy and `{version:2,fixtures}` as admitted-call numbering. Invalid/unknown containers throw. `runtime.ts:3423-3424` reads this before script entry, on every activity delivery. |
| `PreRefusal` | `runtime.ts:3428-3454`: concurrency, call limit, control/canvas restrictions, ungranted calls without matching fixtures, and argument validation precede both generations' counters. |
| `Oversize` | `runtime.ts:3455-3463`: new admissions bound arguments before incrementing; legacy admissions increment, then bound arguments inside `try/finally`. An ungranted oversized call already failed the fixture/grant check and counts in neither generation. |
| `Select`, `FirstBest` | `test-mode.ts:239-255`: arguments then visit then state then call then list order. `Score` encodes those nested loops; independent lexicographic `Better` is the intended precedence. Repeating selection does not consume an entry. |
| `CommitCall` | `runtime.ts:3464-3478` and `store.ts:9549-9597`: key is node execution plus call number; a stored row wins, tool/argument mismatch refuses reuse, otherwise fixture insertion and reply are one transaction. |
| `Ack` | `runtime.ts:3475-3493`: a persisted success or error is delivered after the transaction; an error is still an admitted call and consumes its number. |
| `Crash` | `runScript` is an activity, not a frozen generator. A lost delivery restarts it and its local counter while interception rows survive. The next worker's default is not the admission gate. |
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
become a new-mode default. The store's historical SQL-null fixture representation
still means the legacy empty list; malformed envelopes do not.

On upgrade, this worker can replay pending released legacy tests; cancelling
them is not required for numbering compatibility. Older workers cannot read
new envelopes and fail closed. Complete worker convergence is still required
before admitting new tests. Rollback must finish or cancel new-envelope tests,
or retain a compatible reader. This does not change live Workflow permissions
or require cancelling live runs.

An unversioned test admitted by an unreleased intermediate PR build that already
changed counting cannot in general be distinguished from a legacy admission.
The compatibility promise is for released legacy arrays and versioned new
admissions, not a migration of ambiguous pre-release test data.

## Abstractions and limits

`Mode=selection` enumerates 16 specificity ceilings, 32 fixture entries
(two distinguishable answers per tier), and matching, absent or different
arguments/visit/call/state/tool values. It checks priority and reuse separately
from the durable script protocol. The replay model uses symbolic answers
distinguishing logical call and execution, representing fixtures or parent
responses, and assumes the matcher contract established by the selection cases.
It is a composition argument, not an end-to-end refinement.

The replay model bounds one or two node executions, two recorded calls after
one pre-entry refusal and one oversized attempt, and at most one crash at any
modeled script boundary, including after the store commit and before delivery.
Both earlier persisted rows and initially empty stores are checked. A seeded
legacy row's call 2 has answer X and call 3 answer Y: the pre-fix identical-call
case must expose Y being replaced by X, not merely a mismatch.

Different state/visit cases are namespace-isomorphic to branches, deliberately:
the store relies on the complete node execution ID, not on a separate fixture
consumption cursor. Scope labels are carried in rows. Selection fixtures may
be reused independently across branches.

JSON serialization, hashing collisions, byte-size arithmetic, SQL transactions,
script nondeterminism, process transport, concurrent calls in one script and
liveness are not proved here. TypeScript regressions cover real byte caps,
admission serialization/digests, actual scripts, branches, and zero live
executor openings. Crashes are finite and no fairness claim is made. A TLC
pass is a bounded model check, not a proof of the implementation.
