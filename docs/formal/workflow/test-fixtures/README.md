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
| Selection | 1 positive, 2 faults | 16 specificity tiers, two entries each, 16 ceilings; exact/missing/mismatched selectors, argument/visit priority, state/call priority, list ties, reuse |
| Replay safety | 13 positive | Old/new immutable admissions; empty/seeded rows; distinct/identical tools; caught first-call error; ungranted oversize; independent branches, states and visits; missing/unknown version |
| Comparison/fault | 6 | Old pre-fix mismatch and silent wrong answer; worker-default gate; counted pre-entry refusal; shared namespace; invalid-mode default |
| Witness | 2 | Crash after commit followed by redelivery completion; invalid admission refusal |

Replay cases use one execution except the branch/state/visit and shared-scope
cases (two). Each has two admitted calls, one earlier refusal and an oversized
attempt, and at most one crash. Selection has no crash. `CHECK_DEADLOCK TRUE`
for positive safety cases; the explicit idle action permits terminal stuttering.
No liveness result is claimed.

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

| Case | Actual | Generated | Distinct | Depth / trace states | Exit |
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

Independent code checks: SDK build and TypeScript typecheck passed at the code
binding; 65 targeted unit tests and 17 native PostgreSQL/runtime tests passed at
`c117ce04979cfb402a8de7d86e56d443b6b44c44` (same runtime).
The added tests cover legacy different/identical call replay, new empty-list
admissions, changed worker/controller context, malformed/unavailable admission,
old operation-digest replay and stored bytes. Existing cases retain selector
priority/reuse, caught admitted errors, parallel scopes, and no live executor.
