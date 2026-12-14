# Implementation Report: Reject Incoherent Decision Probability Distributions (Issue #339)

Status: Implemented and Reviewed · Base: `microsoft/PilotSwarm@f7e250c36` · Branch: `waldemort/issue-339-decision-reject-incoherent-probability-d` · Issue: `#339`

`normalizeAnswer` in `packages/sdk/src/decision-provider.ts` now validates probability coherence for `choice`, `score`, and explicit `noul` pairs and rejects incoherent answers with `invalid_output`.
All targeted SDK and UI unit tests, SDK build and typecheck, and repository privacy checks pass after verifying latest `origin/main`.

## What Changed and Why

Previously, `normalizeAnswer` checked that every probability was finite in `[0, 1]` and matched the expected keys.
It did not check whether the distribution summed to `1` or agreed with `noul`.
A malformed provider could return `choice` probabilities summing to `0` or `3`, or a `noul` scalar of `0.9` with `{ true: 0.1, false: 0.9 }`.

| File | Summary of Change |
|---|---|
| `packages/sdk/src/decision-provider.ts` | Added `PROBABILITY_TOLERANCE = 0.01`, helper `sumsToOne`, and coherence checks in `normalizeAnswer` for `choice`, `score`, and explicit `noul` pairs. |
| `packages/sdk/test/unit/workflow-decision-provider.test.mjs` | Appended 3 test blocks covering 14 incoherent cases, usage preservation without leaking body bytes, and valid rounded distributions within `0.01`. |
| `packages/app/ui/core/test/workflow-decision-ui.test.mjs` | Appended 1 test block pinning that Portal `workflowDecisionPercentage` and `workflowDecisionSummary` render `1 - 0.83` as `17%` without float tails. |
| `docs/botdocs/issue-339/*.md` | Added `design-spec.md`, `impl-spec.md`, `test-spec.md`, and this `implementation-report.md`. |

For the issue `#339` display nit (`1 - 0.83 === 0.17000000000000004`), `normalizeAnswer` retains exact `1 - probability` because three existing tests assert exact IEEE-754 equality.
Portal UI surfaces already format probabilities through `workflowDecisionPercentage`, rendering `1 - 0.83` as `17%`.

## Deviations from Specs

1. Corrected the floating-point explanation for `0.01` versus `0.001` in `docs/botdocs/issue-339/design-spec.md` after Round 1 review noted that `0.333 + 0.333 + 0.333` equals `0.9990000000000001` in Node 24 (deviation `0.0009999999999998899 < 0.001`).
2. No product code or test code deviated from `impl-spec.md` or `test-spec.md`.

## Test Results

Before implementing the fix (TDD RED), `node --test packages/sdk/test/unit/workflow-decision-provider.test.mjs` reported `33` passed and `2` failed (`Missing expected rejection` on the two new coherence rejection tests).
After implementing the fix and verifying latest `origin/main` (`f7e250c36`), every targeted command passed:

| Command | Result | Counts / Detail |
|---|---|---|
| `npm run build --workspace=pilotswarm-sdk` | Passed | `tsc` exited `0` |
| `npm run lint --workspace=pilotswarm-sdk` | Passed | `tsc --noEmit` exited `0` |
| `node --test packages/sdk/test/unit/workflow-decision-provider.test.mjs packages/sdk/test/unit/decide-tool.test.mjs packages/sdk/test/unit/workflow-decision-runtime.test.mjs packages/sdk/test/unit/workflow-decision-docs.test.mjs packages/sdk/test/unit/workflow-definition-test-gaps.test.mjs` | Passed | `101` passed, `0` failed, `0` skipped |
| `node --test packages/app/ui/core/test/workflow-decision-ui.test.mjs` | Passed | `26` passed, `0` failed, `0` skipped |
| `node scripts/check-repository-privacy.mjs` | Passed | `3221` indexed files, `0` findings |

## Review Rounds

### Round 1 — Approved (`d24efa8a6`)

The independent reviewer approved the diff with zero blockers and five non-blocking findings:

| # | Severity | Finding | Action Taken |
|---|---|---|---|
| 1 | Important | `design-spec.md` gave an inaccurate floating-point reason for choosing `0.01` over `0.001`. | Fixed in `docs/botdocs/issue-339/design-spec.md` before publishing. |
| 2 | Important | `packages/sdk/plugins/workflow/skills/workflow-reference/SKILL.md` does not yet mention the sum-to-1 and `noul` agreement rule. | Recorded in Follow-ups (kept outside the approved product diff). |
| 3 | Important | `docs/proposals/workflow-decision-node.md` normalization bullets do not yet mention the coherence rules. | Recorded in Follow-ups (kept outside the approved product diff). |
| 4 | Minor | A `noul` answer near `0.5` (`0.5` with `{ true: 0.495, false: 0.505 }`) passes `0.01` tolerance. | Accepted per issue `#339` epsilon design; recorded in Follow-ups. |
| 5 | Minor | The display-pinning UI test and rounding-tolerance guard test pass without the fix. | Retained as documented regression guards for display formatting and tolerance headroom. |

## Compatibility

- No existing test was edited or deleted.
- No existing SDK export, Web API route, MCP tool, CLI flag, event payload, SQL migration, or orchestration version was changed or removed.
- No unasked flags or configuration knobs were added.

Verification commands run against `origin/main` (`f7e250c36`):

```bash
git diff --stat origin/main...HEAD
git diff origin/main...HEAD -- packages/sdk/test packages/app/ui/core/test | grep -E "^-[^-]" || echo "ZERO_REMOVED_TEST_LINES"
```

Observed results:

- `git diff --stat origin/main...HEAD` touches only `packages/sdk/src/decision-provider.ts` (`15` insertions, `0` deletions), `packages/sdk/test/unit/workflow-decision-provider.test.mjs` (`75` insertions, `0` deletions), `packages/app/ui/core/test/workflow-decision-ui.test.mjs` (`24` insertions, `0` deletions), and `docs/botdocs/issue-339/*.md`.
- The test-folder diff check outputs `ZERO_REMOVED_TEST_LINES`.

## Changelog entry

- **Decision provider:** Reject incoherent `choice`, `score`, and explicit `noul` probability distributions with `invalid_output` (`#339`). Sums must be within `0.01` of `1`, and `noul` pairs must match `noul` within `0.01`, while preserving independently valid usage.

## Follow-ups

1. Update `packages/sdk/plugins/workflow/skills/workflow-reference/SKILL.md` (with skill budget tests) to document the `0.01` probability sum and `noul` agreement rules.
2. Update the normalization bullets in `docs/proposals/workflow-decision-node.md` to reflect the sum-to-1 and `noul` pair agreement checks.
3. Consider a tighter tolerance specifically for `noul` versus `probabilities.true` near `0.5` if providers are confirmed to return both values unrounded.
