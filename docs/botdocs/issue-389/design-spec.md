# Design Specification: Workflow Script `--allow-net` Refusal on Node 26+

**Status:** Proposed  
**Issue:** `microsoft/PilotSwarm#389`  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)  

## Summary

Workflow script states run as child Node processes under `--permission` and talk to PilotSwarm over a loopback HTTP broker. On Node 26 and later, `--permission` blocks network calls unless the runner passes `--allow-net`. If a future Node major omits `--allow-net`, the runner must refuse the script state before launch with `execution_failed` and name the missing flag.

## Glossary

| Term | Meaning |
|---|---|
| Script runner | `runScriptNode` in `packages/sdk/src/workflow/runner.ts`, which launches one Workflow script state as a child Node process. |
| Loopback broker | Per-execution HTTP server on `127.0.0.1` that handles `POST /tool` (`callTool`) and `POST /result` (`setResult`). |
| Network grant | The `--allow-net` flag passed to the child Node process when `process.allowedNodeEnvironmentFlags` lists it. |
| Runtime refusal | A `WorkflowExecutionError` thrown before the child starts, which the Workflow runtime converts into an `execution_failed` node result. |

## Problem

After PR #375, the script runner computes `NETWORK_GRANT` from `process.allowedNodeEnvironmentFlags.has("--allow-net")`. The version guard `workflowNodeVersionSupported` accepts every Node major from 26 onward, including future majors such as `27.0.0` and `30.1.2`.

If a future Node major gates network access under `--permission` but renames or removes `--allow-net`, `NETWORK_GRANT` becomes empty. The runner still creates a loopback server, enters the script state, and spawns the child process. Every `callTool` and `setResult` call then fails with an opaque `TypeError: fetch failed` (`ERR_ACCESS_DENIED`) that hides the root cause.

| Aspect | Current Behavior | Target Behavior |
|---|---|---|
| Node 24 (`^24.22.1`) without `--allow-net` | Script runs normally; Node 24 does not gate network under `--permission`. | Unchanged. |
| Node 26+ with `--allow-net` | Script runs with `--allow-net` and reaches the loopback broker. | Unchanged. |
| Node outside `^24.22.1 \|\| >=26.12.1` | Throws `WorkflowExecutionError` before start; runtime records `execution_failed`. | Unchanged. |
| Node 26+ without `--allow-net` | Spawns script without `--allow-net`; broker calls fail with opaque `ERR_ACCESS_DENIED`. | Throws `WorkflowExecutionError` before start; runtime records `execution_failed` naming Node version and missing `--allow-net`. |

## Current Behavior

1. `NETWORK_GRANT` reads `process.allowedNodeEnvironmentFlags.has("--allow-net")` at module load and stores `["--allow-net"]` or `[]`.
2. `workflowNodeVersionSupported` parses `major.minor.patch` and returns `true` for `24.22.1+`, `26.12.1+`, and every major above 26.
3. At entry to `runScriptNode`, the runner checks `workflowNodeVersionSupported(process.versions.node)`. If `false`, it throws `WorkflowExecutionError`.
4. If the version check passes, `runScriptNode` starts the loopback HTTP server, creates the scratch directory, and calls `request.enter`. It then spawns `process.execPath` with `--permission`, filesystem grants, `...NETWORK_GRANT`, and the script path.
5. In the Workflow runtime, any exception thrown by `runScriptNode` is caught and returned as `runtimeError("execution_failed", workflowErrorMessage(error))`.
6. The error summary formatter `workflowErrorWords` reads `safe.message` when `details.stderr` and `details.exitCode` are absent and clips it at 240 characters.

## Chosen Design

Add one pure helper, `workflowScriptRuntimeRefusal`, in `packages/sdk/src/workflow/runner.ts` and call it at the start of `runScriptNode`.

<svg viewBox="0 0 760 220" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Script startup check decision flow">
  <rect width="760" height="220" fill="#0d1117" rx="8"/>
  <rect x="20" y="75" width="145" height="56" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="92" y="99" fill="#e6edf3" font-size="12" text-anchor="middle">runScriptNode()</text>
  <text x="92" y="116" fill="#79c0ff" font-size="11" text-anchor="middle">pre-start check</text>
  <line x1="165" y1="103" x2="205" y2="103" stroke="#79c0ff" stroke-width="2"/>
  <rect x="205" y="65" width="175" height="76" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="292" y="92" fill="#e6edf3" font-size="12" text-anchor="middle">version in engines?</text>
  <text x="292" y="110" fill="#8b949e" font-size="11" text-anchor="middle">^24.22.1 || >=26.12.1</text>
  <line x1="292" y1="141" x2="292" y2="168" stroke="#ffa657" stroke-width="2"/>
  <rect x="195" y="168" width="195" height="36" rx="6" fill="#161b22" stroke="#ffa657"/>
  <text x="292" y="190" fill="#ffa657" font-size="11" text-anchor="middle">Refuse: version out of range</text>
  <line x1="380" y1="103" x2="425" y2="103" stroke="#56d364" stroke-width="2"/>
  <rect x="425" y="65" width="175" height="76" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="512" y="92" fill="#e6edf3" font-size="12" text-anchor="middle">major &gt;= 26 and</text>
  <text x="512" y="110" fill="#e6edf3" font-size="12" text-anchor="middle">no --allow-net?</text>
  <line x1="512" y1="141" x2="512" y2="168" stroke="#ffa657" stroke-width="2"/>
  <rect x="415" y="168" width="195" height="36" rx="6" fill="#161b22" stroke="#ffa657"/>
  <text x="512" y="190" fill="#ffa657" font-size="11" text-anchor="middle">Refuse: missing --allow-net</text>
  <line x1="600" y1="103" x2="640" y2="103" stroke="#56d364" stroke-width="2"/>
  <rect x="640" y="75" width="100" height="56" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="690" y="99" fill="#56d364" font-size="12" text-anchor="middle">Launch</text>
  <text x="690" y="116" fill="#8b949e" font-size="11" text-anchor="middle">script child</text>
</svg>

### Decision Matrix

| Node Version | `--allow-net` Present | Result of `workflowScriptRuntimeRefusal` |
|---|---|---|
| `24.22.1`, `24.30.2`, `v24.22.1` | `false` or `true` | `null` (allowed) |
| `24.22.0`, `25.0.0`, `26.12.0`, `""`, invalid | `false` or `true` | Version-range refusal string |
| `26.12.1`, `26.13.0`, `27.0.0`, `30.1.2` | `true` | `null` (allowed) |
| `26.12.1`, `26.13.0`, `27.0.0`, `v27.0.0`, `30.1.2` | `false` | Missing `--allow-net` refusal string |

### Error Message Contract

When `major >= 26` and `--allow-net` is absent, `workflowScriptRuntimeRefusal` returns:

```text
Script state '<nodeId>' did not run: this worker runs Node <version>, and Node 26+ requires --allow-net under --permission to reach the script broker, but --allow-net is absent from this Node build. Run the worker on a supported Node with --allow-net or on Node 24.
```

The first sentence stays under 200 characters for typical state IDs. Therefore, `workflowErrorWords` (capped at 240 characters) keeps the state ID, Node version, `--permission`, script broker, and missing `--allow-net` cause intact.

### Worked Example

Suppose a future worker runs Node `27.0.0` where `--allow-net` was renamed. A Workflow enters script state `fetch_status`.

1. The Workflow runtime calls `runScriptNode` with `node.id = "fetch_status"`.
2. `runScriptNode` calls `workflowScriptRuntimeRefusal("fetch_status", "27.0.0", process.allowedNodeEnvironmentFlags)`.
3. `workflowNodeVersionSupported("27.0.0")` returns `true`, and `major` is `27 >= 26`.
4. `allowedFlags.has("--allow-net")` returns `false`.
5. `runScriptNode` throws `WorkflowExecutionError` with the named message before opening a socket, creating a scratch folder, or calling `request.enter`.
6. The Workflow runtime catches the error and returns `runtimeError("execution_failed", error.message)`.

## Rejected Alternatives

| Alternative | Reason Rejected |
|---|---|
| Narrow `engines.node` to exclude Node 27+ | Refuses every SDK feature on a new Node major, not only Workflow scripts. Issue #389 forbids this approach. |
| Change `workflowNodeVersionSupported` to require `--allow-net` | Breaks existing unit tests that assert `workflowNodeVersionSupported("27.0.0") === true` on Node 24 workers. |
| Detect `ERR_ACCESS_DENIED` after script exit | Wastes a script attempt, still executes script code before failing, and breaks when a script catches the error. |
| Replace or remove the `NETWORK_GRANT` constant | Breaks existing source-regex assertions in `workflow-script-guard.test.mjs`. |

## Compatibility and Risks

- **Existing exports:** `WORKFLOW_NODE_ENGINES`, `workflowNodeVersionSupported`, `WorkflowExecutionError`, and `runScriptNode` keep their exact signatures and behaviors.
- **Additive helper:** `workflowScriptRuntimeRefusal` is exported from `packages/sdk/src/workflow/runner.ts` only (not added to top-level package exports).
- **Existing tests:** No existing test file is edited. The exact `executable`, `args`, and `NETWORK_GRANT` lines in `runner.ts` remain verbatim so `workflow-script-guard.test.mjs` passes unchanged.
- **No migrations or version bumps:** No SQL migration, no orchestration version bump, and no new flags or configuration knobs.
- **Low residual risk:** Suppose a future Node 27+ stops gating network under `--permission` and drops `--allow-net`. Script states then fail closed with a clear message until the runner is updated. Failing closed with a named cause is the intended behavior of issue #389.

## Source References

| Claim | Repository Path |
|---|---|
| `NETWORK_GRANT` module constant | `packages/sdk/src/workflow/runner.ts:46` |
| `WORKFLOW_NODE_ENGINES` constant | `packages/sdk/src/workflow/runner.ts:257` |
| `workflowNodeVersionSupported` version parser | `packages/sdk/src/workflow/runner.ts:264-271` |
| Pre-start version guard in `runScriptNode` | `packages/sdk/src/workflow/runner.ts:382-389` |
| Child process `args` with `NETWORK_GRANT` | `packages/sdk/src/workflow/runner.ts:515` |
| Runtime catch mapping to `execution_failed` | `packages/sdk/src/workflow/runtime.ts:3580-3592` |
| `workflowErrorWords` 240-char summary logic | `packages/sdk/src/workflow/error-words.ts:56-68` |
| Existing version guardrail assertions | `packages/sdk/test/unit/workflow-node-guardrails.test.mjs:71-83` |
| Existing `runner.ts` source-regex assertions | `packages/sdk/test/unit/workflow-script-guard.test.mjs:29-34` |
| Workflow script isolation documentation | `docs/developer/building/workflow-sessions.md:2086-2101` |
