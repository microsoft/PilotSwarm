
Status: Proposed · Base: `microsoft/PilotSwarm@f7e250c36` · Issue: `#339`

`normalizeAnswer` in `packages/sdk/src/decision-provider.ts` accepts probability distributions whose entries do not sum to `1` or contradict the `noul` probability.
This change adds probability-coherence checks in `normalizeAnswer` and rejects incoherent provider payloads with `invalid_output`.
Portal display already formats derived `noul` probabilities cleanly, so `normalizeAnswer` keeps exact IEEE-754 subtraction to preserve existing test contracts.

## Glossary

| Term | Definition |
|---|---|
| Decision provider | External System One service (`foundry` or `typesafe`) that answers `choice`, `noul`, or `score` questions. |
| `normalizeAnswer` | Internal parser in `packages/sdk/src/decision-provider.ts` that validates and converts one raw `answers.decision` object. |
| `choice` question | Decision question that selects one declared label and returns one probability per declared label. |
| `noul` question | Yes-or-no question returning scalar `noul` (`P(true)`) and an optional `{ true, false }` probability pair. |
| `score` question | Ordered-level question returning numeric `score` and one probability per integer level index `0..n-1`. |
| `PROBABILITY_TOLERANCE` | Allowed floating-point or provider-rounding deviation (`0.01`, one percentage point) for coherence checks. |
| `invalid_output` | Workflow and `decide` tool runtime error code raised when a provider returns a semantically unusable response. |

## Problem

`normalizeAnswer` checks that every returned probability is a finite number in `[0, 1]` and that object keys match the question schema.
It does not check whether the distribution sums to `1` or agrees with the scalar `noul` value.
A misbehaving provider can produce self-contradictory node output.

| Failure Case | Raw Provider Answer | Current Behavior | Target Behavior |
|---|---|---|---|
| Contradictory `noul` pair | `{ type: "noul", noul: 0.9, probabilities: { true: 0.1, false: 0.9 } }` | Accepted: `outcome: "yes"`, `confidence: 0.9`, `probabilities.yes: 0.1`. | Rejected with `invalid_output`. |
| Over-normalized `choice` | `{ type: "choice", choice: "billing", probabilities: { engineering: 1, billing: 1, support: 1 } }` | Accepted with sum `3.0` and `confidence: 1`. | Rejected with `invalid_output`. |
| Zero-sum `choice` | `{ type: "choice", choice: "billing", probabilities: { engineering: 0, billing: 0, support: 0 } }` | Accepted with sum `0.0` and `confidence: 0`. | Rejected with `invalid_output`. |
| Unnormalized `score` | `{ type: "score", score: 2, probabilities: { 0: 1, 1: 1, 2: 1, 3: 1 } }` | Accepted with sum `4.0`. | Rejected with `invalid_output`. |
| Unnormalized `noul` pair | `{ type: "noul", noul: 0.9, probabilities: { true: 0.9, false: 0.9 } }` | Accepted with sum `1.8`. | Rejected with `invalid_output`. |

Downstream Workflow scripts can inspect `probabilities.yes` while the Decision node routes on `noul`.
When those fields disagree, the script and the node make opposite decisions from the same response.

## Current Behavior

`normalizeDecisionResponse` extracts independently valid `usage` and delegates semantic validation of `answers.decision` to `normalizeAnswer`.
If `normalizeAnswer` throws `DecisionProviderError("invalid_output", ...)`, `normalizeDecisionResponse` rethrows the error with the parsed `usage` attached.
`systemOneDecide` then attaches `telemetry.httpStatusClass` and performs no retry.

In `normalizeAnswer`, each question type validates keys and per-entry bounds via `exactProbabilities`:

1. `choice` checks `selection` against declared criteria keys and verifies every option probability is in `[0, 1]`.
2. `noul` checks `noul` is in `[0, 1]`. If `probabilities` is absent, it derives `{ yes: probability, no: 1 - probability }`.
3. If `noul` includes `probabilities`, it checks keys `true` and `false` in `[0, 1]` without comparing against `noul` or summing them.
4. `score` checks `score` is in `[0, last]`, checks level-index probabilities in `[0, 1]`, and verifies any supplied `legend`.

For the display nit (`no: 1 - 0.83 === 0.17000000000000004`), Portal display already formats probabilities through `workflowDecisionPercentage`.
`workflowDecisionPercentage` multiplies by `100`, formats with `toFixed(2)`, and strips trailing zeros, so `1 - 0.83` renders as `17%`.

## Chosen Design

Add a module-private tolerance constant `PROBABILITY_TOLERANCE = 0.01` and helper `sumsToOne(values)` in `packages/sdk/src/decision-provider.ts`.

```text
Raw provider body
  -> normalizeDecisionResponse (extracts usage, checks envelope)
       -> normalizeAnswer
            |-- choice: exactProbabilities -> sumsToOne(values)
            |-- noul:   isProbability(noul)
            |             |-- probabilities omitted -> { yes: p, no: 1 - p }
            |             `-- probabilities present -> exactProbabilities
            |                   -> sumsToOne(values)
            |                   -> |true - noul| <= 0.01
            |                   -> |false - (1 - noul)| <= 0.01
            `-- score:  exactProbabilities -> sumsToOne(values) -> legendMatches
       -> on failure: throws DecisionProviderError("invalid_output", ..., { usage })
```

### Coherence Rules

| Question Type | Condition Checked | Error Detail on Failure |
|---|---|---|
| `choice` | `Math.abs(sum(values) - 1) <= 0.01` | `"choice probabilities must sum to 1."` |
| `score` | `Math.abs(sum(values) - 1) <= 0.01` | `"score probabilities must sum to 1."` |
| `noul` (explicit pair) | `Math.abs(true + false - 1) <= 0.01` | `"noul probabilities must sum to 1."` |
| `noul` (explicit pair) | `Math.abs(true - noul) <= 0.01` and `Math.abs(false - (1 - noul)) <= 0.01` | `"noul probabilities must agree with noul."` |

### Why `PROBABILITY_TOLERANCE = 0.01`

Existing unit tests require rounded distributions such as `{ engineering: 0.333, billing: 0.333, support: 0.333 }` to pass.
In IEEE-754 arithmetic, `0.333 + 0.333 + 0.333` equals `0.9990000000000001`, leaving `0.0009999999999998899` below `1`.
A tight `0.001` limit leaves no headroom for multi-option 3-decimal rounding or 2-decimal `noul` rounding such as `0.834` versus `0.83`.
A tolerance of `0.01` accepts 3-decimal rounding across up to 20 options and 2-decimal rounding for `noul` pairs.
It rejects sums off by more than one percentage point, such as `0.98`, `1.02`, `0`, or `3`.

### Display Formatting for Derived `noul` Complement

Issue `#339` notes that `1 - 0.83` evaluates to `0.17000000000000004` and offers two resolutions: round or format at display.
This design keeps exact `1 - probability` in `normalizeAnswer` and relies on `workflowDecisionPercentage` at display time.
A new UI unit test in `packages/app/ui/core/test/workflow-decision-ui.test.mjs` pins that `1 - 0.83` renders as `17%` in summary and percentage helpers.

## Rejected Alternatives

| Alternative | Reason Rejected |
|---|---|
| Round `no: 1 - probability` inside `normalizeAnswer` | Breaks three existing tests asserting exact `no: 1 - 0.83`, `no: 1 - 0.98`, and `no: 1 - 1.774475133117886e-6`. |
| Set `PROBABILITY_TOLERANCE = 0.001` | Leaves no margin for 2-decimal `noul` rounding (up to `0.005` error) or 10-level 3-decimal `score` rounding (up to `0.005` error). |
| Require `choice` selection to be the argmax label | Existing design and tests explicitly treat the provider's selected label as authoritative even when another label is larger. |
| Re-derive `score` as expected value of `levels` | Existing design and tests explicitly preserve the provider's returned score without re-derivation. |
| Export a configurable epsilon knob | Adds an unasked public knob and expands the SDK export surface unnecessarily. |

## Compatibility and Risks

- **Compatibility:** Purely additive validation on malformed provider outputs; all valid distributions, live fixtures, and existing tests pass unchanged.
- **No schema or API change:** No SDK export, Web route, MCP tool, SQL migration, or orchestration version changes.
- **Risk — coarse provider rounding:** A provider rounding 255 options to 2 decimal places could drift beyond `0.01`.
  Live System One responses (`choice.json`, `score.json`) return IEEE-754 doubles summing within `1e-15` of `1`.
- **Risk — IEEE-754 boundary at `0.01`:** Sums of exact `0.99` produce `Math.abs(0.99 - 1) = 0.010000000000000009 > 0.01`.
  Tests avoid ambiguous exact-boundary literals and test clear interior (`0.995`, `1.005`) and exterior (`0.98`, `1.02`) values.

## Source References

| Claim | Location | Commit |
|---|---|---|
| `normalizeDecisionResponse` usage preservation | `packages/sdk/src/decision-provider.ts:558-578` | `f7e250c36` |
| `normalizeAnswer` choice, noul, score checks | `packages/sdk/src/decision-provider.ts:580-617` | `f7e250c36` |
| `exactProbabilities` per-entry validation | `packages/sdk/src/decision-provider.ts:620-629` | `f7e250c36` |
| Rounded choice test `{ 0.333, 0.333, 0.333 }` | `packages/sdk/test/unit/workflow-decision-provider.test.mjs:358-365` | `f7e250c36` |
| Exact `1 - probability` noul assertions | `packages/sdk/test/unit/workflow-decision-provider.test.mjs:376-378` | `f7e250c36` |
| Exact `1 - 0.98` TypeSafe noul assertion | `packages/sdk/test/unit/workflow-decision-provider.test.mjs:955-955` | `f7e250c36` |
| Exact `1 - 1.774475133117886e-6` decide-tool assertion | `packages/sdk/test/unit/decide-tool.test.mjs:332-332` | `f7e250c36` |
| Portal percentage formatting `workflowDecisionPercentage` | `packages/app/ui/core/src/workflow-decision.js:217-220` | `f7e250c36` |
| Portal summary and details probability rendering | `packages/app/ui/react/src/workflow-panels.js:623-630` | `f7e250c36` |
