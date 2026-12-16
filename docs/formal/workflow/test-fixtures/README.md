# Workflow script test fixtures

This packet covers a boundary absent from the existing Workflow models:
script fixture selection and durable tool-call identities. `WorkflowRun`
abstracts script effects; `WorkflowDecision` and `WorkflowApproval` cover
node-level interceptions, not script call sequences.

The [correspondence](CORRESPONDENCE.md) binds implementation
`c9304a390c33e4a7efff8e6836730557cbb79da4` and names the pre-fix
comparison. No existing model or historical result is replaced.

## Cases and bounds

`gen-cases.py` owns the 24 cases and their tables. Settings files are generated,
never committed. The scripts are byte-identical copies of the repository's
standard runners. `SHA256SUMS` binds executable packet inputs.

| Group | Cases | Bound / property |
|---|---:|---|
| Selection | 1 positive, 2 faults | 16 specificity tiers, two entries each, 16 ceilings; ordering and reuse on shared assumed eligibility |
| Replay safety | 13 positive | Old/new admission call-number alignment; empty/seeded rows; distinct/identical tools; ungranted oversize; execution namespaces, error-tag and invalid-admission anchors |
| Comparison/fault | 6 | Old pre-fix mismatch and silent wrong answer; worker-default gate; counted pre-entry refusal; shared namespace; invalid-mode default |
| Witness | 2 | Crash after commit followed by redelivery completion; invalid admission refusal |

Replay cases use one execution except the branch/state/visit and shared-scope
cases (two). Each has two admitted calls, one earlier refusal and an oversized
attempt, and at most one crash. Selection has no crash. `CHECK_DEADLOCK TRUE`
for positive safety cases; the explicit idle action permits terminal stuttering.
No liveness result is claimed.

The selection query uses `arg`, `visit`, `call` in `0..2` and `state`, `tool`
in `1..2`: absent values are covered only for the first three. `Select` and
`Oracle` share `Eligible`/`Matches`; the independent comparison checks ordering,
not eligibility. TypeScript matcher tests cover null/mismatched selectors.

The replay model uses the same deterministic `Reply(e,p)` for seeded rows,
fresh rows and expected answers. It checks call-number alignment and pre-fix
shifted-row collisions; it does not discriminate stored-response precedence
or establish row survival after a crash. The PostgreSQL regression supplies
that response-precedence evidence: stored X/Y override the current `kept`
fixture. Branch/state/visit cases are namespace-isomorphic; error variants
change only a reply tag and missing/unknown admissions share one refusal.
These cases are correspondence anchors, not independent semantic proofs.
See the correspondence for the unchanged SQL NULL/JSON `null` normalization
excluded from malformed-envelope rejection.

## Run

Java 17+, Python 3 and the pinned TLA+ 1.7.4 jar are required, as described in
the [formal index](../../README.md).

```sh
TLA_TOOLS=/path/to/tools ./check-packet.sh
TLA_TOOLS=/path/to/tools ./run-tlc.sh /path/to/results
```

The results must match every named invariant, not merely the runner exit code.
See correspondence for exclusions and compatibility/rollout limits.

## Results

Executed 2026-12-16 on packet commit
`3e39a2bac9417d8563368dd892ed3792b7c0f80b`, whose runtime is identical to
the code binding. Packet check and SANY passed. TLC 2.19 (TLA+ 1.7.4),
Temurin 17.0.21.1+2, two workers, 2 GiB maximum heap, 300 seconds per case.
All 24 expectations matched: 14 complete safety passes, 8 expected
comparison/fault violations and 2 witness violations; 0 unexpected results,
0 PARTIAL and 0 VOID. Total runner time was 32 seconds.

| Case | Actual | Generated | Distinct | Search depth | Exit |
|---|---|---:|---:|---:|---:|
| `tf.selectors` | PASS | 10,368 | 5,184 | 3 | 0 |
| `tf.legacy-fresh` | PASS | 128 | 60 | 13 | 0 |
| `tf.legacy-identical` | PASS | 88 | 40 | 13 | 0 |
| `tf.legacy-distinct` | PASS | 88 | 40 | 13 | 0 |
| `tf.new-fresh` | PASS | 128 | 60 | 13 | 0 |
| `tf.new-redelivery` | PASS | 88 | 40 | 13 | 0 |
| `tf.new-error` | PASS | 128 | 60 | 13 | 0 |
| `tf.legacy-error` | PASS | 128 | 60 | 13 | 0 |
| `tf.ungranted-oversize` | PASS | 128 | 60 | 13 | 0 |
| `tf.branches` | PASS | 2,265 | 736 | 20 | 0 |
| `tf.states` | PASS | 2,265 | 736 | 20 | 0 |
| `tf.visits` | PASS | 2,265 | 736 | 20 | 0 |
| `tf.unknown` | PASS | 4 | 2 | 2 | 0 |
| `tf.missing` | PASS | 4 | 2 | 2 | 0 |
| `tf.old-code-distinct` | `NoMismatch` | 51 | 27 | 9 | 12 |
| `tf.old-code-identical` | `NoWrongAnswer` | 75 | 40 | 11 | 12 |
| `tf.worker-gate` | `StableCallIds` | 27 | 15 | 7 | 12 |
| `tf.count-refusal` | `StableCallIds` | 25 | 14 | 8 | 12 |
| `tf.shared-scope` | `ScopeIsolation` | 388 | 151 | 9 | 12 |
| `tf.state-first` | `SelectorPriority` | 1,842 | 1,786 | 2 | 12 |
| `tf.consume` | `FixtureReuse` | 5,186 | 3,458 | 3 | 12 |
| `tf.default-invalid` | `FailClosed` | 25 | 14 | 7 | 12 |
| `tf.crash-witness` | `WCrashAfterCommit` | 118 | 59 | 13 | 12 |
| `tf.refusal-witness` | `WRefused` | 2 | 2 | 2 | 12 |

Negative cases stop at their first violation; their counts are not exhaustive.
Search depth is TLC's reported BFS depth, not the counterexample trace length.
Each trace was checked for its intended cause: different-tool mismatch at
shifted call 2; identical-tool answer X delivered instead of Y; current worker
overriding old admission; pre-entry refusal consuming a number; one execution
reading its sibling's row; state priority displacing exact arguments; a second
selection consuming the first entry; invalid admission reaching a call; crash
after commit followed by successful redelivery; and invalid admission refusal.

The first packet run found model errors (TLC exit 75), not code defects:
the empty-row string was compared with a record. The corrected same-shape
record sentinel is the only model change in the executed packet. All cases
were then rerun; the first attempt is not included in the pass totals.

Evidence hashes (SHA-256):

| Input / output | SHA-256 |
|---|---|
| `tla2tools.jar` | `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88` |
| `WorkflowTestFixtures.tla` | `113e160de5fae09d460c0cd1b0c7a027a6643aff28dae94c81375445a2416ab9` |
| `SHA256SUMS` | `37dc106e910e4aace895be5d70f4154f007711a17b2231d9e8edce3697d6fb8e` |
| Runner `executions.tsv` | `26602ff0ca00deb47c7e792fe3b9f3ccc42d864c7e5a47394ce7bc04fb970684` |
| Runner `generated.sha256` | `aa2301a58cbf812b4ff32ad80315ac17b6f73a4db4cc27fe951ac66e7acb99f6` |

Independent code checks: SDK build and TypeScript typecheck passed; 66 targeted
unit tests passed at `e74744660d0934ad1d204d43e20f79f9d851b4e6`; 17 native
PostgreSQL/runtime tests and eight distinct guide-contract checks passed at
`69f78ea67b26fcca20bcf4a9da113a7d4b294824` (same runtime).
`workflow-test-mode.test.js` verifies actual stored X/Y responses for identical
calls 2/3 override a current `kept` fixture after the same legacy operation is
retried, without changing its stored list or creating call 1. Tests also cover
new empty/unscoped admissions, changed worker/controller context, unsupported
envelopes and failed reads, selector priority/reuse, caught admitted errors,
parallel scopes and no live executor. The compiled released `a8a2e2fc` SDK's
reader/activity was invoked with a stubbed store: a version-2 container was
refused before script entry, interception or live executor opening. This is
reader-boundary evidence, not a full old-worker deployment. No test or TLC
rerun was needed for the subsequent documentation-only clarification.
