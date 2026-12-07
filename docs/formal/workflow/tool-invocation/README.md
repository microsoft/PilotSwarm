# Workflow tool invocation lifetime

This focused model complements `../orchestration/WfExecShare.tla`: that model
covers executor sharing and queue/close behavior, not custom-callback admission.
This packet models a bound custom call's lifecycle after dispatch, including a
callback delayed past RPC rejection or executor close.

## Code correspondence

Source binding and executed results will be recorded after the source commit
and TLC run. Until then this is an unverified model, not a passing result.

| Model action | Implementation |
|---|---|
| `Bind` | `ManagedSession.bindWorkflowToolInvocation`: optional frozen script provenance, per-call signal, runtime-watch subscription, exact pending map entry |
| `Callback` | `ManagedSession.buildToolHandlers` in prepared Workflow mode: consume the map entry, require exact tool/origin match and a live signal before custom-handler entry |
| `Release` | Binding release closure and `createWorkflowToolExecutor` RPC `finally` / `close`: revoke pending admission, abort consumed-call lifetime, unsubscribe; old closure removes only its own entry |
| `Stop` | Invoking script's signal, composed with the per-call controller |
| `RuntimeExit` | Existing bound runtime watch aborts all affected active calls on that process |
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
