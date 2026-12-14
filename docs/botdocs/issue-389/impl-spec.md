# Implementation Specification: Workflow Script `--allow-net` Refusal on Node 26+

**Status:** Proposed  
**Issue:** `microsoft/PilotSwarm#389`  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)  

## Summary

This plan implements issue #389 in four small steps across four files. It adds one regression test file and updates `packages/sdk/src/workflow/runner.ts`, `docs/developer/building/workflow-sessions.md`, and `.github/workflows/pr-checks.yml`. No existing test file is modified.

## File Ownership

| File | Change Type | Purpose |
|---|---|---|
| `packages/sdk/test/unit/workflow-script-network-flag.test.mjs` | Create | New TDD regression tests for `workflowScriptRuntimeRefusal`, `runScriptNode`, and `workflowErrorWords`. |
| `packages/sdk/src/workflow/runner.ts` | Modify | Add `parseNodeVersion` and `workflowScriptRuntimeRefusal`; call it at the start of `runScriptNode`. |
| `docs/developer/building/workflow-sessions.md` | Modify | Document the Node 26+ missing `--allow-net` `execution_failed` refusal. |
| `.github/workflows/pr-checks.yml` | Modify | Run the new unit test file in the `workflow-scripts-node26` CI job. |

## Ordered Implementation Steps

### Step 1: Write Failing Regression Tests (TDD Red)

Create `packages/sdk/test/unit/workflow-script-network-flag.test.mjs` with three test groups:

1. Direct unit tests for `workflowScriptRuntimeRefusal`. Cover Node 24 (`24.22.1`, `24.30.2`, `v24.22.1`) and unsupported versions (`24.22.0`, `25.0.0`, `26.12.0`, `""`, `"not-a-version"`, `undefined`). Also cover Node 26+ with and without `--allow-net` (`26.12.1`, `26.13.0`, `27.0.0`, `v27.0.0`, `30.1.2`).
2. Child-process runtime tests invoking `runScriptNode` with `process.versions.node` set to `"27.0.0"` and `"26.13.0"` and `process.allowedNodeEnvironmentFlags` set to an empty `Set` before importing `dist/workflow/runner.js`. Verify `WorkflowExecutionError` is thrown, `request.enter` is never called, and the message names the state ID, Node version, and `--allow-net`.
3. Error-word formatting test confirming `workflowErrorWords({ code: "execution_failed", message: error.message })` preserves the Node version and `--allow-net` cause within 240 characters.

Build the SDK and run `node --test packages/sdk/test/unit/workflow-script-network-flag.test.mjs` to verify every new test fails before changing product code.

### Step 2: Implement Refusal in `packages/sdk/src/workflow/runner.ts`

Keep lines 46 (`NETWORK_GRANT`), 384 (`executable`), and 515 (`args`) verbatim so `workflow-script-guard.test.mjs` remains green.

1. Add private helper `parseNodeVersion(version: string): [number, number, number] | null` directly above `workflowNodeVersionSupported`.
2. Reuse `parseNodeVersion` inside `workflowNodeVersionSupported(version: string): boolean` without altering its return value for any input.
3. Export `workflowScriptRuntimeRefusal(nodeId: string, version: string, allowedFlags: Pick<ReadonlySet<string>, "has"> | null | undefined): string | null`:

```ts
function parseNodeVersion(version: string): [number, number, number] | null {
    const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? "").trim());
    if (!match) return null;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function workflowNodeVersionSupported(version: string): boolean {
    const parsed = parseNodeVersion(version);
    if (!parsed) return false;
    const [major, minor, patch] = parsed;
    if (major === 24) return minor > 22 || (minor === 22 && patch >= 1);
    if (major === 26) return minor > 12 || (minor === 12 && patch >= 1);
    return major > 26;
}

export function workflowScriptRuntimeRefusal(
    nodeId: string,
    version: string,
    allowedFlags: Pick<ReadonlySet<string>, "has"> | null | undefined,
): string | null {
    const parsed = parseNodeVersion(version);
    if (!parsed || !workflowNodeVersionSupported(version)) {
        return `Script state '${nodeId}' did not run: this worker runs Node ${version}, `
            + `and a Workflow script runs only on Node ${WORKFLOW_NODE_ENGINES} (the SDK's engines range), `
            + "whose permission model guards its files. Run the worker on a Node in that range.";
    }
    const [major] = parsed;
    if (major >= 26 && !allowedFlags?.has("--allow-net")) {
        return `Script state '${nodeId}' did not run: this worker runs Node ${version}, `
            + "and Node 26+ requires --allow-net under --permission to reach the script broker, "
            + "but --allow-net is absent from this Node build. Run the worker on a supported Node with --allow-net or on Node 24.";
    }
    return null;
}
```

4. Replace the inline `if (!workflowNodeVersionSupported(process.versions.node))` block in `runScriptNode` with:

```ts
    const refusal = workflowScriptRuntimeRefusal(node.id, process.versions.node, process.allowedNodeEnvironmentFlags);
    if (refusal !== null) {
        throw new WorkflowExecutionError(refusal);
    }
```

### Step 3: Update Developer Documentation and CI Node 26 Check

1. In `docs/developer/building/workflow-sessions.md`, append one sentence to the script Node-version bullet describing the Node 26+ missing `--allow-net` `execution_failed` refusal.
2. In `.github/workflows/pr-checks.yml`, add `packages/sdk/test/unit/workflow-script-network-flag.test.mjs` to the `workflow-scripts-node26` test command.

### Step 4: Verify Targeted Suites and Hygiene

1. Run `npm run build && npm run lint && node scripts/check-repository-privacy.mjs`.
2. Run all targeted unit and deploy-script tests listed in `test-spec.md`.
3. Confirm `git diff --stat origin/main...HEAD` touches no existing test file and no `CHANGELOG.md`.

## Source References

| Target | Repository Path |
|---|---|
| Script runner implementation | `packages/sdk/src/workflow/runner.ts:46`, `packages/sdk/src/workflow/runner.ts:257-271`, `packages/sdk/src/workflow/runner.ts:382-389`, `packages/sdk/src/workflow/runner.ts:515` |
| Workflow isolation documentation | `docs/developer/building/workflow-sessions.md:2098-2101` |
| Node 26 CI workflow step | `.github/workflows/pr-checks.yml:46-50` |
| Error summary formatter | `packages/sdk/src/workflow/error-words.ts:56-68` |
