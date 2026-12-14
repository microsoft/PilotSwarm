# Issue 349 Implementation Spec

Status: Proposed for `microsoft/PilotSwarm#349`
Base commit: `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

## Summary

Two source files change in `packages/sdk/src/`, and two new regression test files are added under `packages/sdk/test/`.
No existing test files, public SDK signatures, HTTP routes, SQL migrations, or orchestration versions are modified.

## File Ownership

| File | Action | Purpose |
|---|---|---|
| `packages/sdk/src/workflow/session-definitions.ts` | Edit | Add optional `resolveWorkspace` callback on `startSessionWorkflowDefinition` and invoke it only after non-workspace guards pass. |
| `packages/sdk/src/management-client.ts` | Edit | Wrap workspace event reads and default-folders refusal in a lazy `resolveWorkspace` callback passed to `startSessionWorkflowDefinition`. |
| `packages/sdk/test/local/workflow-start-refusal-order.test.js` | Create | Local PostgreSQL regression tests for step-session, nesting-limit, replay, scripts-gate, and uncaptured-defaults ordering. |
| `packages/sdk/test/unit/workflow-start-refusal-order.test.mjs` | Create | Fast unit tests verifying zero workspace catalog reads when step-session or nesting-limit guards refuse. |

## Ordered Implementation Steps

### Step 1: Define the `ResolvedStartWorkspace` Type in `session-definitions.ts`

Add an internal interface describing the lazy workspace resolution result:

```ts
export interface ResolvedStartWorkspace {
    workspace?: unknown;
    workspaceDefaults?: WorkspaceDefaultsRecord | null;
    workspaceWorkingDirectory?: string;
    workspaceInherited?: boolean;
}
```

Add an optional field to `startSessionWorkflowDefinition`'s `request` parameter:

```ts
/** Internal lazy workspace resolver: runs after non-workspace guards so uncaptured defaults never shadow 403/409 refusals. */
resolveWorkspace?: (() => Promise<ResolvedStartWorkspace>) | null;
```

### Step 2: Handle `resolveWorkspace` in `replaySessionStart`

In `packages/sdk/src/workflow/session-definitions.ts`, update the explicit-workspace replay comparison block inside `replaySessionStart`:

1. Keep `const recordedWorkspace = readWorkflowWorkspace(creation);` and `const explicitWorkspace = startWorkspaceArg(request.workspace);`.
2. When `recordedWorkspace && request.workspaceInherited !== true && explicitWorkspace !== undefined`:
   - Compute `const normalizedWorkspace = explicitWorkspace === "none" ? null : explicitWorkspace;`.
   - If `!sameWorkspace(recordedWorkspace.workspace, normalizedWorkspace)`, throw `conflict("a different workspace")` immediately.
   - If `explicitWorkspace !== "none" && request.resolveWorkspace`, await `request.resolveWorkspace()` to obtain `workspaceDefaults` and `workspaceWorkingDirectory`.
   - Compare `sameDefaultsRecord(recordedWorkspace.defaults, explicitDefaults)` and `recordedWorkspace.workingDirectory !== explicitWorkingDirectory`.
   - If either differs, throw `conflict("a different workspace")`.
3. When `request.workspaceInherited === true`, do not call `request.resolveWorkspace()`.

### Step 3: Handle `resolveWorkspace` in `rerunFrom` and Fresh Start

1. In the `if (request.rerunFrom)` branch of `startSessionWorkflowDefinition`:
   - Call `request.resolveWorkspace()` only when `!resolvedGrant.sourceWorkspace && request.resolveWorkspace`.
   - Pass the resolved `workspaceDefaults`, `workspaceWorkingDirectory`, and `workspaceInherited` into `startWorkspaceSelection` as fallback.
2. In the fresh-Start branch, directly after `await requireWorkflowStartLimits(...)` and `await startToolBinding(...)`:
   - If `request.resolveWorkspace` is provided, await `const resolvedWorkspace = await request.resolveWorkspace()`.
   - Feed `resolvedWorkspace` values into `startWorkspaceArg` and `startWorkspaceSelection`.
   - When `request.resolveWorkspace` is absent, use `request.workspace`, `request.workspaceDefaults`, `request.workspaceWorkingDirectory`, and `request.workspaceInherited` unchanged.

### Step 4: Defer Workspace Capture in `management-client.ts`

In `PilotSwarmManagementClient.startSessionWorkflowDefinition`:

1. Compute `const inheritedWorkspace = !Object.hasOwn(request, "workspace");`.
2. Build `resolveWorkspace = async (): Promise<ResolvedStartWorkspace> => { ... }`:
   - If `!rerunFrom && request.workspace === "none"`, return `{ workspace: "none", workspaceDefaults: null, workspaceInherited: false }` without querying workspace events.
   - Otherwise, run the existing `Promise.all([getSessionWorkspace, getSessionCreationConfig, getSessionEventsBefore(defaults), getSessionEventsBefore(changed)])`.
   - Compute `capturedWorkspace`, `defaultsEvent`, `hasCreationDefaults`, `capturedDefaults`, and `capturedWorkingDirectory` identically to current code.
   - If `!rerunFrom && request.workspace !== "none" && !defaultsEvent && !hasCreationDefaults`, throw the exact existing `WorkflowStoreError("WORKFLOW_COMMAND_INVALID", ...)`.
   - Return `{ workspace: inheritedWorkspace ? capturedWorkspace : (request.workspace ?? null), workspaceDefaults: request.workspace === "none" ? null : capturedDefaults, ...(capturedWorkingDirectory ? { workspaceWorkingDirectory: capturedWorkingDirectory } : {}), workspaceInherited: inheritedWorkspace }`.
3. Pass `...(inheritedWorkspace ? {} : { workspace: request.workspace ?? null })`, `workspaceInherited: inheritedWorkspace`, and `resolveWorkspace` to `startSessionWorkflowDefinition`.

### Step 5: Verify Build, Lint, Privacy, and Tests

1. Add the new tests first and confirm each new test fails against unmodified product code.
2. Apply Steps 1 through 4 and rebuild with `npm run build`.
3. Run the targeted test commands listed in `test-spec.md` until all pass.
4. Run `npm run lint` and `node scripts/check-repository-privacy.mjs`.
