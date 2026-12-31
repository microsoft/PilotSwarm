// Type consumer for the ToolsSandbox provider contract (Unit 1).
// Imports only the built public SDK entry point (dist/index.d.ts) and API types,
// verifying all positive cases and negative @ts-expect-error cases from the contract.
import type { Operation } from "../../api/index.js";
import {
    runToolsSandboxProviderContractSuite,
    type ToolsSandboxContractSuiteOptions,
} from "../../dist/testing/index.js";
import {
    NullToolsSandbox,
    NullToolsSandboxProvider,
    TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE,
    ToolsSandboxError,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    assertCallRefMatchesHandle,
    isToolsSandboxError,
    isToolsSandboxProviderError,
    requireStoredToolsSandboxSelection,
    type AdminContribution,
    type AdminContributionOperation,
    type AdminContributionPrincipal,
    type CreateSessionWithTools,
    type PilotSwarmClient,
    type PilotSwarmWorker,
    type ToolsSandbox,
    type ToolsSandboxAcquireIntent,
    type ToolsSandboxAcquireRequest,
    type ToolsSandboxBinding,
    type ToolsSandboxCall,
    type ToolsSandboxCallRef,
    type ToolsSandboxCapabilitiesRequest,
    type ToolsSandboxCatalog,
    type ToolsSandboxCatalogTool,
    type ToolsSandboxComputeState,
    type ToolsSandboxExecutorCapabilities,
    type ToolsSandboxHostExtensions,
    type ToolsSandboxManaged,
    type ToolsSandboxManagedHandle,
    type ToolsSandboxMember,
    type ToolsSandboxProfileSnapshot,
    type ToolsSandboxProvider,
    type ToolsSandboxProviderRegistryView,
    type ToolsSandboxStopRequest,
    type ToolsSandboxSelection,
    type ToolsSandboxToolFamily,
    selectToolsSandboxToolFamily,
    type WorkspaceProvider,
    type WorkspaceSandboxTarget,
} from "../../dist/index.js";

type StockWorkspaceProvider = Pick<WorkspaceProvider, "listRoots" | "ensureAttached" | "release" | "defaultFolders">;

declare const stock: PilotSwarmClient;
declare const worker: PilotSwarmWorker;
declare const created: CreateSessionWithTools;
declare const selected: ToolsSandboxSelection;
declare const provider: WorkspaceProvider;
declare const existing: StockWorkspaceProvider;
declare const direct: ToolsSandbox;
declare const managed: ToolsSandboxManaged;
declare const ref: ToolsSandboxCallRef;
declare const call: ToolsSandboxCall;
declare const input: ToolsSandboxAcquireRequest;
declare const signal: AbortSignal;
declare const operation: AdminContributionOperation;
declare const principal: AdminContributionPrincipal;
declare const sandboxProvider: ToolsSandboxProvider;
declare const contribution: AdminContribution;
declare const binding: ToolsSandboxBinding;
declare const member: ToolsSandboxMember;
declare const managedHandle: ToolsSandboxManagedHandle;

declare const suiteOpts: ToolsSandboxContractSuiteOptions;

async function checkContractTypes() {
    const _suiteFn: typeof runToolsSandboxProviderContractSuite = runToolsSandboxProviderContractSuite;
    const catalogTool: ToolsSandboxCatalogTool = { name: "bash", inputSchema: { type: "object" } };
    const catalogWithTools: ToolsSandboxCatalog = { ref: "p1-r1-v2", digest: "abc123", tools: [catalogTool] };
    const catalogWithoutTools: ToolsSandboxCatalog = { ref: "p1-r1-v2", digest: "abc123" };
    const acquireIntent: ToolsSandboxAcquireIntent = "reconcile";
    const family: ToolsSandboxToolFamily = selectToolsSandboxToolFamily(["view", "apply_patch", "rg"]);
    const capsReq: ToolsSandboxCapabilitiesRequest = {
        providerId: "prov-1",
        profileId: "p1",
        profileRevision: "r1",
        allocationId: null,
        toolFamily: family,
        signal,
    };
    const capsRes: ToolsSandboxExecutorCapabilities | undefined = await sandboxProvider.getExecutorCapabilities?.(capsReq);
    const snapCheck: ToolsSandboxProfileSnapshot = {
        revision: "r1",
        accessSummary: "Isolated",
        modes: ["dedicated"],
        programs: ["bash"],
        supportsBackground: false,
        builtInFamiliesDigest: capsRes?.builtInToolsDigest ?? undefined,
    };
    void catalogWithTools;
    void catalogWithoutTools;
    void acquireIntent;
    void snapCheck;
    const newRequest: CreateSessionWithTools = { workspace: { root: "git", folder: "cart" }, toolsSandbox: selected };
    const previousRequest: CreateSessionWithTools = { workspace: { root: "git" } };
    const oldShape: NonNullable<Parameters<PilotSwarmClient["createSession"]>[0]> = created;
    const states: ToolsSandboxComputeState[] = ["preparing", "stopped", "starting", "running", "deleting", "deleted"];
    const extensions: ToolsSandboxHostExtensions = {
        toolsSandboxProviders: [sandboxProvider],
        adminContributions: [contribution],
    };
    worker.registerToolsSandboxProvider(sandboxProvider);
    const readOnlyRegistry: ToolsSandboxProviderRegistryView = worker.toolsSandboxRegistry;
    // @ts-expect-error Read-only worker registry view does not expose register().
    readOnlyRegistry.register(sandboxProvider);
    const nullSandbox = new NullToolsSandbox(direct);
    const nullProvider = new NullToolsSandboxProvider(nullSandbox);
    const registry = new ToolsSandboxProviderRegistry();
    registry.register(sandboxProvider);
    const acquiredFromRegistry: ToolsSandboxManagedHandle = await registry.acquire(input);
    const retryMap: Readonly<Record<string, boolean>> = TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE;
    const storedSel: ToolsSandboxSelection = requireStoredToolsSandboxSelection(selected);
    assertCallRefMatchesHandle(ref, binding, member, managedHandle);
    const svcErr = new ToolsSandboxError({
        code: "WORKSPACE_NOT_FOUND",
        retryable: false,
        message: "missing",
        details: { boundCount: 2 },
    });
    const isSvc: boolean = isToolsSandboxError(svcErr);
    const isProv: boolean = isToolsSandboxProviderError(svcErr);

    // PilotSwarmClient.createSession now accepts toolsSandbox directly (positive cases).
    await stock.createSession({ toolsSandbox: selected });
    await stock.createSession({ toolsSandbox: { kind: "null" } });
    await stock.createSession({ toolsSandbox: { kind: "dedicated", profileId: "p17" } });
    await stock.createSession({ toolsSandbox: { kind: "shared", sandboxId: "box-42" } });
    // @ts-expect-error createSession rejects invalid toolsSandbox selection shapes.
    await stock.createSession({ toolsSandbox: { kind: "shared", profileId: "p17" } });
    // @ts-expect-error createSession rejects unknown host properties on toolsSandbox.
    await stock.createSession({ toolsSandbox: { kind: "null", providerOptions: {} } });
    // @ts-expect-error A shared choice names a sandbox, not a profile.
    const mistakenJoin: ToolsSandboxSelection = { kind: "shared", profileId: "p17" };
    // @ts-expect-error A dedicated choice requires an explicit profile.
    const missingProfile: ToolsSandboxSelection = { kind: "dedicated" };
    // @ts-expect-error Worker cannot carry a host configuration.
    const hostSettings: ToolsSandboxSelection = { kind: "null", providerOptions: {} };
    // @ts-expect-error SystemToolsSandbox is internal routing, not a user selection.
    const systemChoice: ToolsSandboxSelection = { kind: "system" };

    await direct.invoke(call, signal);
    const outcome = await managed.invoke({ ...call, ref, executionClass: "read" }, signal);
    await managed.lookup(ref, signal);
    await managed.cancel(ref, signal);
    // @ts-expect-error A managed invocation must carry the original call reference.
    await managed.invoke({ ...call, executionClass: "write" }, signal);
    // @ts-expect-error The direct call surface would allow the caller to omit the reference.
    const unsafeDirect: ToolsSandbox = managed;
    // @ts-expect-error Cancellation cannot identify its target by call ID alone.
    await managed.cancel(call.callId, signal);
    // @ts-expect-error A stop must identify an allocation.
    const stop: ToolsSandboxStopRequest = { binding: null };
    const lostErr = new ToolsSandboxProviderError({ code: "ALLOCATION_LOST", retryable: false, message: "Environment lost" });
    // @ts-expect-error File version conflicts belong to the file service.
    const wrongErr = new ToolsSandboxProviderError({ code: "WORKSPACE_FILES_CONFLICT", retryable: false, message: "Stale file" });

    const unchanged: WorkspaceProvider = existing;
    const compatible: StockWorkspaceProvider = provider;
    const target: WorkspaceSandboxTarget = { lifetime: "shared", sandboxId: "box-42", workspaceRef: "w42" };
    const attached = {
        sessionId: "review", rootSessionId: "review", revision: 2, workerNodeId: "w2",
        workspace: { schema: 1, root: "git", folder: "cart" }, turnIndex: 1,
    } satisfies Parameters<StockWorkspaceProvider["ensureAttached"]>[0];
    await provider.ensureAttached({ ...attached, workspaceRef: target.workspaceRef });
    await provider.release?.({ ...attached, workspaceRef: target.workspaceRef, reason: "moved" });
    // @ts-expect-error Named workspaces cannot borrow a session's checkout.
    const noHold: WorkspaceSandboxTarget = { lifetime: "shared", sandboxId: "box-42", sessionId: "review" };
    // @ts-expect-error Backing identities are opaque. The portable folder has no host path.
    const leakedPath = input.workspace?.folders[0].path;

    const apiOperation: Operation = operation;
    const admin: AdminContributionPrincipal = { ...principal, adminScope: "cluster" };
    const request: AdminContributionOperation = {
        ...operation, access: "fleet:admin", method: "PATCH", path: "/profiles/:profileId",
        params: { profileId: { in: "path", name: "profileId" }, action: { in: "body" } },
    };
    // @ts-expect-error A host operation cannot be published as ordinary authenticated access.
    const ordinary: AdminContributionOperation = { ...operation, access: "authed" };
    // @ts-expect-error Invalid parameter location.
    const invalidParam: AdminContributionOperation = { ...operation, params: { id: { in: "header" } } };
    // @ts-expect-error Use the server's actual admin scope.
    const other: AdminContributionPrincipal = { ...principal, adminScope: "restricted" };

    return [
        _suiteFn, suiteOpts, newRequest, previousRequest, oldShape, states, extensions, nullProvider, acquiredFromRegistry,
        retryMap, storedSel, svcErr, isSvc, isProv, mistakenJoin, missingProfile, hostSettings,
        systemChoice, outcome, unsafeDirect, stop, lostErr, wrongErr, unchanged, compatible,
        noHold, leakedPath, apiOperation, admin, request, ordinary, invalidParam, other,
    ];
}

export { checkContractTypes };
