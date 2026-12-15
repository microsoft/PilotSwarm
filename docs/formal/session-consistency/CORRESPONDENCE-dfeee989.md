# Refused-resume integration correspondence at dfeee989

Code head: `dfeee989a3104f4164b7d3095cfbbc3336fa07ab`, integrating main
`a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce`.
The `TurnConsistency` model and all 193 case settings are unchanged from
that main. The [historical full action table](CORRESPONDENCE-6951613a.md)
retains its original head and line numbers; it is not silently rebound.
This table rechecks the integrated refused-resume boundary, rather than
claiming that its historical line numbers describe every new 1.0.89 path.

## Checked result

2026-12-15, Java 17 / TLC 2.19 (`tla2tools` 1.7.4), two workers and 2 GiB
heap: **193/193 matched: 59 PASS, 134 expected violations; all 22
guard-directed cases matched (11 PASS, 11 expected violations).**
SANY passed in every packet. The completed coverage has no unexpected,
PARTIAL, VOID or missing case.

This is not a clean initial full-run claim. Windows-mounted TLC state IO
caused four 300-second timeouts (`tc.all`, `tc.all-new`,
`tc.stale-attempt-mixed`, `tc.live`), followed by an explicit interruption in
`tc.live-lock`. Those logs remain. The final union contains 56 matched
initial cases, 134 unfinished cases continued on native project storage,
and three long cases completed with the documented 2,400-second limit.
The model bytes and every selected case setting were verified identical
across packets; only those runtime limits/storage locations differ.

The expected violations are 125 state-invariant safety violations, eight
named action-property safety violations and one liveness violation. TLC
returns exit 13 for the named action-property failures too; each actual name
was matched to its configured property, rather than treating every exit 13
as an expected liveness failure. The single liveness case checks one
configured property, `Prop_TurnsEnd`, and produces its expected temporal
counterexample. No model or expectation was changed to obtain these counts.

Fresh completed long-case counts: **25,614,733** states for `tc.all`,
**10,765,043** for `tc.all-new`, and **14,475,439** for
`tc.stale-attempt-mixed`. The older README table remains a historical
state/timing record, not a claim about these fresh executions.

Paths are relative to `packages/sdk/src/`.

| Model action / definition | Code anchor at this head | Classification |
|---|---|---|
| `Open`, `OpenFail` entering `Recov` | `session-proxy.ts:3270–3291` | **Code behavior:** missing/lost local state triggers snapshot-store recovery before fresh replay. |
| `Recov`, successful restore / absent head | `session-lifecycle.ts:401–409`; `session-proxy.ts:3291–3309,3323–3331` | **Code behavior:** only an absent probe returns null; a stored head is restored and reopened at the same turn index. Successful recovery skips fresh replay. **Model simplification:** probe, hydration and second open share one outcome step; no races between these operations are checked. |
| `F520`, `GuardThrowFlags`, `Thrown` after failed probe/download | `session-proxy.ts:1018–1025,3291–3297` | **Code behavior:** preserve the error as `cause` and throw the fixed, classifier-neutral guard message. Failure is not evidence that the store is empty. **Model simplification:** Boolean guard-history flags, not exception strings or SDK error classifiers. |
| `F520`, `Recov` after failed second open | `session-proxy.ts:3304–3321` | **Code behavior:** preserve typed package-binding/unavailable/lock-timeout errors; wrap every other failure in the same fixed guard error. **Model simplification:** the model checks ordinary failures, not the distinct typed-error result paths; real regressions check those. |
| `Lossy`, `LossyFail` | `session-proxy.ts:3327–3374` | **Rule to evaluate:** no fresh-session reset while snapshot recovery has failed. **Code behavior:** the throwing guards cannot fall through to this branch. **Model simplification:** a reset and its possible store failure are abstract transitions. |
| `FailedAttempt`, `Thrown`, `TurnOver` | `orchestration/turn.ts:344–416,748–771` | **Code behavior:** ordinary unparked turns retain the bounded generic retry path, rather than classifying stored-snapshot failures as missing-state fatal or transport retries. **Model simplification:** this packet does not model a parked signal wait or its blocked-error rearm; that separate boundary is in `session-signals/`. |

Bounds are unchanged: one session, two workers/runtime children, one snapshot
store and CMS row, one or two prompts, attempt bounds two or three, and the
per-case failure budgets in `cases.json` (including zero through three
refusals/store failures). The original fairness assumptions remain unchanged.
The 22 guard-directed cases comprise all 19 `BRefuse > 0` cases plus
`wit.520-stale-lossy-delete`, `find.f11-stale-lossy-delete`, and
`fix.f11-guard-and-reset`. Their fault cases remain expected counterexamples,
not repaired invariants.

The integrated native gate includes `refused-resume-keeps-snapshot`,
`turn-consistency-findings`, and real scripted-runtime MCP inheritance tests:
**569 passed, three upstream expected failures across twelve files**.
The recovery tests check both SDK variants, stored bytes, no lossy reset after
failed probe/download/reopen, stable classifier-neutral messages and preserved
typed errors. The model does not execute those SDKs or test their classifiers.

Existing F1–F10, stale-lock F11 and F12–F15 findings remain open as documented
in the historical README; integrating the guard does not close them.
Neither annotations nor a bounded TLC result establish SQL isolation,
executable refinement, arbitrary failure schedules, or correctness of the
complete SDK. Signal waits, webhook transactions, Workflow controllers and
deployed model/provider behavior remain outside this packet.
