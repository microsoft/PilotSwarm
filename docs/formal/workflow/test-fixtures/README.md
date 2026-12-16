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

Execution evidence is pending for this packet; no TLC pass is claimed yet.
