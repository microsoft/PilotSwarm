# Child lookup concurrency

A named lookup reads the target row and checks its parent before reading live status.
Only a miss needs the roster for the error message.
Reports and waits without IDs share one pending listing.

The independent limit applies to one turn or one post-turn listing, not to the entire worker.
Eight lookup jobs can run at once. A job can make several sequential calls.
Commands, writes and unrelated activities do not use these slots.

## Model and code

`ChildLookup.tla` models four callers, three keys and two slots.
Two calls can share a key while a third holds the other slot and a fourth queues.
The model allows any acquisition order. The implementation hands slots to waiters in arrival order.

| Action | Code in `packages/sdk/src/child-lookup.ts` |
| --- | --- |
| `Request` | `sharePending` returns a pending promise or registers a new one. |
| `Acquire` | `childReadLimit` admits a read immediately or waits for a slot. |
| `Release` | `finally` returns the slot on success or failure. |
| `Settle` | `sharePending` removes the key. All callers observe the same result or rejection. |

`session-proxy.ts` creates these readers in `childLookups`. Only individual reads take slots.
The enclosing report shares a promise without holding a slot. A later call reads fresh data.
`ChildDelivery` models notifications, not the cost of reading children.
This model checks the local read budget, not pool capacity, lock renewal or the delivery of commands.

## Directed cases

Run from this folder with TLC 2.19. Only `bounded` should exit successfully.

```sh
python3 ../tlc_cases.py gen .
for case in bounded old unshared detach witness; do
    java -cp "$TLA_TOOLS/tla2tools.jar" tlc2.TLC -workers 2 -config "$case.cfg" ChildLookup.tla
done
```

| Case | Expected result |
| --- | --- |
| `bounded` | All invariants hold. The search finds no deadlock. |
| `old` | `Bounded` fails when two named calls each read two children at once. |
| `unshared` | `SingleFlight` fails when two calls start separate loads for the same key. |
| `detach` | `Attached` fails when a job ends without settling its joined caller. |
| `witness` | `Witness` fails when all callers finish after sharing, queuing and a failed read. |
