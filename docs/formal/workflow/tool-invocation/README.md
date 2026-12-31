# Workflow tool invocation lifetime

This focused model complements `../orchestration/WfExecShare.tla`: that model
covers executor sharing and queue/close behavior, not custom-callback admission.
This packet models a bound custom call's lifecycle after dispatch, including a
callback delayed past RPC rejection or executor close.

## Code correspondence

Source: `5827da2922b07075eee64f7ab5adac9b8ea83ab5`. All line ranges below
refer to that commit, not the current worktree. The corrected model was executed
at `ab991f501f6b810c8b9a7e0a483f43b21fe9afff`; its runtime source is identical
to the binding commit.

| Model action | Implementation |
|---|---|
| `Bind` | `packages/sdk/src/managed-session.ts:4291-4303`: optional frozen script provenance, per-call signal, runtime-watch subscription, exact pending map entry. `session-manager.ts:5849-5850` binds even without provenance. |
| `Callback` | `managed-session.ts:3724-3730`: consume the map entry, require exact tool/origin match and a live signal before prepared custom-handler entry; `:4336` selects this mode. |
| `Release` | `managed-session.ts:4304-4312` and `workflow/tool-executor.ts:146-157,171-175`: revoke pending admission, abort consumed-call lifetime, unsubscribe; old closure removes only its own entry. |
| `Stop` | `managed-session.ts:4300`: invoking script signal composed with per-call controller; propagation is abstracted as atomic. |
| `RuntimeExit` | `managed-session.ts:4301`: bound runtime watch aborts affected calls, independent of RPC settlement. |
| `Effect` | A cooperative custom handler checks `turnSignal` before an effect |

Prepared custom callbacks without an active binding fail before the handler.
This includes calls without script provenance: SessionManager still binds
their cancellation lifetime. Provenance is not authorization. Ordinary agent
callbacks and native/system/MCP handlers are outside this focused model.

## Bounds and negative controls

Eight cases: three expected safety passes (one owner/call, two owners/one call
each, and one owner/two calls) and five deliberately faulty cases. Faults remove
the prepared admission gate, release cancellation, sibling isolation or the
exact-binding release check. Every negative control must violate its named
invariant; a setup error, timeout or unrelated violation is not a success.

The pending slot can be rebound after consumption while an older release
closure still exists. `Calls` distinguish the old and new binding tokens; actual
executor IDs are unique. This does not claim protection against deliberate reuse
of an RPC ID while its old callback is still pending.

`CHECK_DEADLOCK FALSE` is intentional: terminal/stuttering states are normal and
no liveness/fairness claim is made. The model abstracts transport, catalog
authorization, stop polling and cleanup delays. It does not prove exactly-once
effects, machine/process isolation, or atomicity between a signal check and a
remote write. Cooperative cancellation and consumer idempotency still apply.

Use the repository's standard `check-packet.sh` / `run-tlc.sh` with TLA+ 1.7.4.
Generated `.cfg` and results are not committed. `gen-cases.py` owns the case
table. `SHA256SUMS` binds only executable packet inputs.

## Executed results (2026-12-07)

Packet check and SANY passed. TLC 2.19 / TLA+ 1.7.4 ran with Temurin
17.0.21.1+2, two workers, 2 GiB heap and a 300-second per-case bound.
Jar SHA-256: `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`.
All eight expectations matched: three complete bounded safety passes and five
deliberate fault violations of the named properties, no timeouts or model errors.

| Case | Owners / calls per owner | Expected and actual | Distinct states | Search depth | Exit |
|---|---|---|---:|---:|---:|
| `inv.single` | 1 / 1 | PASS | 32 | 7 | 0 |
| `inv.siblings` | 2 / 1 | PASS | 512 | 12 | 0 |
| `inv.rebind` | 1 / 2 | PASS | 252 | 11 | 0 |
| `inv.late-callback` | 1 / 1 | `NoCancelledEffect` violation | 38 | 5 | 12 |
| `inv.replayed-callback` | 1 / 1 | `OneUse` violation | 21 | 5 | 12 |
| `inv.missing-release-abort` | 1 / 1 | `NoCancelledEffect` violation | 31 | 6 | 12 |
| `inv.cross-cancel` | 2 / 1 | `SiblingIsolation` violation | 43 | 5 | 12 |
| `inv.stale-release` | 1 / 2 | `ReleaseKeepsNewBinding` violation | 58 | 5 | 12 |

Each case completed within one recorded second (runner timestamps have
whole-second precision). State counts for fault cases stop at the first
counterexample; these are not exhaustive safety passes.

Counterexamples exercise the intended failures: release before callback entry
then an effect; repeat admission; release after entry without signal cancellation;
one owner's release cancelling another; and an old release removing a rebound
slot. The first packet run at `5827da29` instead produced incomplete-successor
model errors (exit 75) in the five negative controls. Explicit parentheses on the
three boolean history assignments corrected TLA+ operator precedence; those
initial errors are not counted as expected violations or proof of code defects.

The result is a bounded check of this abstract model, not a proof of TypeScript
or PostgreSQL behavior. Runtime regression tests independently cover delayed
callback entry after RPC rejection/close, one-use replay, cancellation during a
handler, prepared manager propagation and queued siblings.

## Shared ToolsSandbox result isolation (2026-12-16)

`DeliverResult` and `NoCrossMemberResult` extend the callback model for Promise C (`ToolsSandbox` shared member channels): even when two sibling members choose the same logical `callId`, per-member channel scoping (`(sandbox_id, lifetime_id, role, call_id)`) prevents cross-member result delivery and cross-member cancellation. Directed TLC run (`-workers 2 -Xmx2g`): 6 of 6 directed cases matched (`inv.siblings` PASS 800 distinct states, `inv.rebind` PASS 396, `inv.cross-cancel` VIOLATION `SiblingIsolation` 40, `inv.stale-release` VIOLATION `ReleaseKeepsNewBinding` 62, `inv.shared-callid-collision` VIOLATION `NoCrossMemberResult` 193, and reachable witness `inv.wit-shared-same-callid` 628). See [`../../tools-sandbox/CORRESPONDENCE-tools-sandbox.md`](../../tools-sandbox/CORRESPONDENCE-tools-sandbox.md).

