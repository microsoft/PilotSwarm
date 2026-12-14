# Design Spec: Issue #338 — Align Decision Facts with Shown Visit in Workflow Node Panel

**Status:** Proposed  
**Issue:** [microsoft/PilotSwarm#338](https://github.com/microsoft/PilotSwarm/issues/338)  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

## Summary

`WorkflowNodeSummary` currently computes Decision facts from the node's latest execution (`current`) while rendering the Visit section from the shown visit (`visit`). When a live visit selection or a pinned replay frame points to an earlier visit, the panel mixes two different visits without explanation. This design aligns all Decision facts and the Decision warning with `visit`, matching how Receive facts already work.

## Glossary

| Term | Meaning |
|---|---|
| **Shown visit (`visit`)** | The execution returned by `workflowNodeDetailsVisit` for the current panel render. |
| **Current visit (`current`)** | The chosen branch's execution or `selected.current` for the selected node. |
| **Decision facts** | The Decision rows in the Node panel (`Type`, `Model`, `Question`, `Threshold`, `Outcome`, `Uncertain`, `Confidence`, `Probabilities`, `Score`, `Levels`, `Latency`) plus the `decision-warning` status line. |
| **Visit section** | `WorkflowVisitSection`, which renders `Visit N of M`, the visit input, and the visit output. |

## Problem Before vs After

Consider a Decision state `route_ticket` in a loop with three completed visits. Visit 1 routed to `engineering` with 92% confidence and 210 ms latency. Visit 3 routed to `billing` with 60% confidence, 540 ms latency, and a second-call warning.

| Area in Node Panel | Before Fix (Visit 1 Selected) | After Fix (Visit 1 Selected) |
|---|---|---|
| **Now / Visits** | `Done · billing` / `3` (node-level) | `Done · billing` / `3` (unchanged) |
| **Decision Outcome / Confidence** | `billing` / `60%` (from Visit 3) | `engineering` / `92%` (from Visit 1) |
| **Decision Probabilities / Latency** | Visit 3 probabilities / `540 ms` | Visit 1 probabilities / `210 ms` |
| **Decision Warning** | Visit 3 warning shown | No warning (Visit 1 had none) |
| **Visit Section** | `Visit 1 of 3` · output `engineering` | `Visit 1 of 3` · output `engineering` |

## Current Behavior and Data Flow

In `WorkflowNodeSummary`, two separate execution bindings drive the same panel:

<svg viewBox="0 0 760 220" width="760" height="220" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Before and after data flow in WorkflowNodeSummary">
  <rect x="0" y="0" width="760" height="220" rx="8" fill="#0d1117" stroke="#30363d"/>
  <text x="20" y="28" fill="#e6edf3" font-size="14" font-family="monospace" font-weight="bold">Before: Decision facts read current; Visit section reads visit</text>
  <rect x="20" y="42" width="160" height="36" rx="6" fill="#161b22" stroke="#ffa657"/>
  <text x="100" y="65" fill="#ffa657" font-size="12" font-family="monospace" text-anchor="middle">current (Visit 3)</text>
  <rect x="250" y="42" width="210" height="36" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="355" y="65" fill="#e6edf3" font-size="12" font-family="monospace" text-anchor="middle">summary.decision</text>
  <rect x="520" y="42" width="220" height="36" rx="6" fill="#161b22" stroke="#ffa657"/>
  <text x="630" y="65" fill="#ffa657" font-size="12" font-family="monospace" text-anchor="middle">Decision facts + warning</text>
  <line x1="180" y1="60" x2="250" y2="60" stroke="#ffa657" stroke-width="2"/>
  <line x1="460" y1="60" x2="520" y2="60" stroke="#ffa657" stroke-width="2"/>

  <text x="20" y="122" fill="#e6edf3" font-size="14" font-family="monospace" font-weight="bold">After: Decision facts and Visit section both read visit</text>
  <rect x="20" y="138" width="160" height="36" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="100" y="161" fill="#56d364" font-size="12" font-family="monospace" text-anchor="middle">visit (Visit 1)</text>
  <rect x="250" y="138" width="210" height="36" rx="6" fill="#161b22" stroke="#79c0ff"/>
  <text x="355" y="161" fill="#79c0ff" font-size="12" font-family="monospace" text-anchor="middle">visitDecision / io</text>
  <rect x="520" y="138" width="220" height="36" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="630" y="161" fill="#56d364" font-size="12" font-family="monospace" text-anchor="middle">Decision facts + Visit 1</text>
  <line x1="180" y1="156" x2="250" y2="156" stroke="#56d364" stroke-width="2"/>
  <line x1="460" y1="156" x2="520" y2="156" stroke="#56d364" stroke-width="2"/>
  <text x="20" y="202" fill="#8b949e" font-size="11" font-family="monospace">Node-level facts (Now, Visits, apart result) still read summary from current.</text>
</svg>

`WorkflowNodeSummary` calls `workflowNodeSummary(selected, { execution: current })` for the node summary. It then computes `visit` via `workflowNodeDetailsVisit`. For Receive nodes, it already computes `visitReceive` from `visit ?? current`. For Decision nodes, it renders `summary.decision` directly, so every Decision fact and `decision-warning` reflect `current` instead of `visit`.

In the current portal Run Log, clicking a visit row starts time-travel replay (`replay.onVisit`), which sets `selection` to `null`. However, `RunNodePanel` and `WorkflowNodeSummary` expose and support the live `selection` prop (`view.selectedExecution`), and replay also pins `frame.nodeExecutionId` via `workflowDetailsVisit`. Both paths break when `visit !== current`.

## Chosen Design

Compute `visitDecision` from `visit` inside `WorkflowNodeSummary` whenever `summary.decision` is present:

```js
const visitDecision = summary.decision
    ? (visit && visit !== current ? workflowNodeSummary(selected, { execution: visit }).decision : summary.decision)
    : null;
```

Replace every `summary.decision` read in `WorkflowNodeSummary` with `visitDecision`. This covers all twelve Decision UI outputs: `Type`, `Model`, `Question`, `Threshold`, `Outcome`, `Uncertain`, `Confidence`, `Probabilities`, `Score`, `Levels`, `Latency`, and `decision-warning`.

### State and Edge-Case Behavior

| Scenario | `current` | `visit` | Resulting Decision Facts |
|---|---|---|---|
| Live, no `selection` | Visit 3 | Visit 3 | Visit 3 (reuses `summary.decision`) |
| Live, `selection` picks Visit 1 | Visit 3 (done) | Visit 1 (done) | Visit 1 outcome, confidence, probabilities, latency, warning |
| Live, `selection` picks Visit 1 while Visit 3 runs | Visit 3 (pending) | Visit 1 (done) | Visit 1 facts; node `Now` stays `Running` |
| Live, `selection` for another run, node, or missing ID | Visit 3 | Visit 3 | Visit 3 (fallback preserved) |
| Live, not reached yet | `null` | `null` | `Outcome: Not run`, definition metadata only |
| Replay at Visit 1 `enteredAt` (Visit 1 pending) | Visit 1 (pending) | Visit 1 (pending) | `Outcome: Not run`, no future score or warning |
| Replay with two visits at same timestamp, pinned to Visit 1 | Visit 2 | Visit 1 (pinned) | Visit 1 facts (matches pinned `WorkflowVisitSection`) |
| Live `parallel` branch with chosen branch | Branch visit | Branch visit | Chosen branch visit facts |

## Rejected Alternatives

| Alternative | Why Rejected |
|---|---|
| Label Decision facts as `"latest visit"` | Forces the reader to reconcile two conflicting visits in one panel. Receive facts already follow `visit`, so Decision facts should match. |
| Pass `visit ?? current` into the main `workflowNodeSummary` call | Changes node-level `Now`, `Visits`, and `apart` result semantics when inspecting an earlier completed visit while a newer visit runs. |
| Change `workflowNodeSummary` signature in core | Unnecessary API change; `workflowNodeSummary` already accepts `{ execution }` and works for any visit. |

## Compatibility and Risks

- **Surface compatibility:** No exported function signature, prop name, DOM `data-fact` attribute, or `data-field` attribute changes.
- **Existing tests:** No existing test file needs modification. All existing `WorkflowNodeSummary`, `RunNodePanel`, and `workflow-visit-io` assertions remain valid.
- **Performance risk:** Zero extra work on the common path where `visit === current`. When `visit !== current`, one pure in-memory call runs per render.
- **Replay safety:** `visit` is the `asOf`-projected execution, not the future `recorded` execution. Replaying a pending Decision visit still hides future outcomes and warnings.

## Source References

| Claim | Repository | Location | Commit |
|---|---|---|---|
| `workflowNodeDetailsVisit` resolves live `selection` and replay `frame` | `pilotswarm` | `packages/app/ui/react/src/workflow-panels.js:552-557` | `f7e250c36` |
| `WorkflowNodeSummary` computes `summary` from `current` | `pilotswarm` | `packages/app/ui/react/src/workflow-panels.js:571-576` | `f7e250c36` |
| `visitReceive` uses `visit ?? current` | `pilotswarm` | `packages/app/ui/react/src/workflow-panels.js:579-581` | `f7e250c36` |
| Decision facts and warning read `summary.decision` | `pilotswarm` | `packages/app/ui/react/src/workflow-panels.js:613-632` | `f7e250c36` |
| `RunNodePanel` passes live `view.selectedExecution` as `selection` | `pilotswarm` | `packages/app/ui/react/src/workflow-tab.js:1884-1920` | `f7e250c36` |
| `workflowNodeSummary` delegates `decision` to `workflowDecisionSummary` | `pilotswarm` | `packages/app/ui/core/src/workflow-node-summary.js:273` | `f7e250c36` |
| `workflowDetailsVisit` pins `frame.nodeExecutionId` during replay | `pilotswarm` | `packages/app/ui/core/src/workflow-visit-io.js:46-57` | `f7e250c36` |
