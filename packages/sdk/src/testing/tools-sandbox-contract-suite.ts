/**
 * Portable ToolsSandboxProvider contract conformance suite.
 *
 * Shipped through `pilotswarm-sdk/testing` so PilotSwarm's built-in Null
 * provider, local test fixtures, and remote host providers run the exact same
 * behavioral contract without local filesystem or local process assumptions.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import {
    TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE,
    computeToolsSandboxInputHash,
    isToolsSandboxError,
    isToolsSandboxProviderError,
    validateToolsSandboxCatalog,
    validateToolsSandboxProfile,
    type ToolsSandboxBinding,
    type ToolsSandboxCall,
    type ToolsSandboxCallRef,
    type ToolsSandboxCatalog,
    type ToolsSandboxCatalogTool,
    type ToolsSandboxErrorCode,
    type ToolsSandboxExecutionClass,
    type ToolsSandboxManagedCall,
    type ToolsSandboxManagedHandle,
    type ToolsSandboxMember,
    type ToolsSandboxProfile,
    type ToolsSandboxProvider,
    type ToolsSandboxServiceErrorCode,
    type ToolsSandboxWorkspace,
} from "../tools-sandbox.js";
import { computeToolsSandboxCatalogDigest } from "../tools-sandbox-routing.js";

export interface ToolsSandboxSuiteToolSpec {
    readonly name: string;
    readonly arguments: unknown;
    readonly executionClass: ToolsSandboxExecutionClass;
}

export interface ToolsSandboxSuiteCountedWriteSpec extends ToolsSandboxSuiteToolSpec {
    readonly executionClass: "write";
    readCount(result: unknown): number;
}

export interface ToolsSandboxSuiteLargeOutputSpec extends ToolsSandboxSuiteToolSpec {
    readonly executionClass: "read";
    readPreview(result: unknown): string;
}

export interface ToolsSandboxSuiteReadFileSpec extends ToolsSandboxSuiteToolSpec {
    readonly executionClass: "read";
    readContent(result: unknown): string;
}

export interface ToolsSandboxSuiteToolAdapters {
    echo(payload: Record<string, unknown>): ToolsSandboxSuiteToolSpec;
    countedWrite(tag: string): ToolsSandboxSuiteCountedWriteSpec;
    exitCode(code: number): ToolsSandboxSuiteToolSpec;
    largeOutput(bytes: number, fill: string): ToolsSandboxSuiteLargeOutputSpec;
    readWorkspaceFile(relativePath: string): ToolsSandboxSuiteReadFileSpec;
    writeWorkspaceFile(relativePath: string, content: string): ToolsSandboxSuiteToolSpec;
    blockingJob(jobTag: string): ToolsSandboxSuiteToolSpec;
    leaderExitsWithLiveDescendant(jobTag: string): ToolsSandboxSuiteToolSpec;
    /** Tool that starts executing and fails after start (lookup must never return notStarted). */
    failingTool(tag: string): ToolsSandboxSuiteToolSpec;
    /** Required when any advertised profile sets supportsBackground: true. */
    detachedDescendant?(jobTag: string): ToolsSandboxSuiteToolSpec;
    backgroundJob?(jobTag: string): ToolsSandboxSuiteToolSpec;
    unknownTool(): ToolsSandboxSuiteToolSpec;
}

export interface ToolsSandboxSuiteWorkspaceProbe {
    readonly descriptor: ToolsSandboxWorkspace;
    writeFromControl(relativePath: string, content: string): Promise<void>;
    readFromControl(relativePath: string): Promise<string>;
}

export interface ToolsSandboxSuiteObservationProbes {
    jobStarted(jobTag: string): Promise<boolean>;
    jobTreeAlive(jobTag: string): Promise<boolean>;
}

export interface ToolsSandboxSuiteFaultHooks {
    restartExecutor(allocationId: string): Promise<void>;
    loseAllocation(allocationId: string): Promise<void>;
    /**
     * Cause acquisition for `workspaceRef` to see a workspace revision mismatch
     * until the returned restore callback is invoked.
     */
    mismatchWorkspace(workspaceRef: string): Promise<() => Promise<void> | void>;
    /**
     * Prevent the provider from proving job/allocation termination for
     * `allocationId` (so release/cancel returns RELEASE_UNCONFIRMED across
     * retries) until the returned unblock callback is invoked.
     */
    blockTermination(allocationId: string): Promise<() => Promise<void> | void>;
}

export interface ToolsSandboxSuiteIdFactory {
    next(prefix: string): string;
}

export interface ToolsSandboxSuiteCaps {
    readonly maxConcurrentPerChannel: number;
    readonly inlineMaxBytes: number;
}

export interface ToolsSandboxDirectContractContext {
    readonly mode: "direct";
    readonly provider: ToolsSandboxProvider;
    readonly catalog: ToolsSandboxCatalog;
    readonly ids?: ToolsSandboxSuiteIdFactory;
    makeDirectCall(callId: string, payload: Record<string, unknown>): ToolsSandboxCall;
    getExecutionCount(): number;
    isServiceError?: (error: unknown) => boolean;
    cleanup?(): Promise<void> | void;
}

export interface ToolsSandboxManagedContractContext {
    readonly mode: "managed";
    readonly provider: ToolsSandboxProvider;
    readonly catalog: ToolsSandboxCatalog;
    readonly mismatchedCatalog: ToolsSandboxCatalog;
    /**
     * Exact provider-supported tool descriptors (with real inputSchema)
     * used by the catalog.tools conformance case. Avoids inventing a synthetic
     * `{ type: "object" }` schema that a schema-verifying provider must reject.
     * Falls back to `ctx.catalog.tools` when `agent` is omitted.
     */
    readonly catalogTools?: {
        readonly agent: readonly ToolsSandboxCatalogTool[];
        readonly control?: readonly ToolsSandboxCatalogTool[];
    };
    readonly workspace: ToolsSandboxSuiteWorkspaceProbe;
    readonly caps: ToolsSandboxSuiteCaps;
    readonly tools: ToolsSandboxSuiteToolAdapters;
    readonly observe: ToolsSandboxSuiteObservationProbes;
    readonly faults: ToolsSandboxSuiteFaultHooks;
    readonly ids?: ToolsSandboxSuiteIdFactory;
    isProviderError?: (error: unknown) => boolean;
    isServiceError?: (error: unknown) => boolean;
    cleanup?(): Promise<void> | void;
}

export interface ToolsSandboxContractSuiteTimeouts {
    readonly waitMs?: number;
    readonly pollIntervalMs?: number;
}

export type ToolsSandboxContractSuiteOptions =
    | {
        readonly mode: "direct";
        createContext(): Promise<ToolsSandboxDirectContractContext> | ToolsSandboxDirectContractContext;
        readonly timeouts?: ToolsSandboxContractSuiteTimeouts;
    }
    | {
        readonly mode: "managed";
        createContext(): Promise<ToolsSandboxManagedContractContext> | ToolsSandboxManagedContractContext;
        readonly timeouts?: ToolsSandboxContractSuiteTimeouts;
    };

/**
 * Validate that every required capability on the contract-suite context is
 * present. Fails loudly naming the exact missing capability rather than
 * skipping any assertion.
 */
export function validateContractSuiteContext(
    mode: "direct" | "managed",
    ctx: unknown,
): void {
    assert.ok(ctx && typeof ctx === "object", "contract suite createContext() must return an object");
    const c = ctx as Record<string, any>;
    assert.equal(c.mode, mode, `contract suite context mode mismatch: expected "${mode}", got "${String(c.mode)}"`);
    assert.ok(c.provider && typeof c.provider === "object", "missing required capability: ctx.provider");
    assert.ok(c.catalog && typeof c.catalog.digest === "string", "missing required capability: ctx.catalog");
    validateToolsSandboxCatalog(c.catalog);

    if (mode === "direct") {
        assert.equal(typeof c.makeDirectCall, "function", "missing required capability: ctx.makeDirectCall");
        assert.equal(typeof c.getExecutionCount, "function", "missing required capability: ctx.getExecutionCount");
        return;
    }

    assert.ok(c.mismatchedCatalog && typeof c.mismatchedCatalog.digest === "string",
        "missing required capability: ctx.mismatchedCatalog");
    validateToolsSandboxCatalog(c.mismatchedCatalog);
    assert.ok(c.workspace && typeof c.workspace === "object", "missing required capability: ctx.workspace");
    assert.ok(c.workspace.descriptor && typeof c.workspace.descriptor.workspaceRef === "string",
        "missing required capability: ctx.workspace.descriptor");
    assert.equal(typeof c.workspace.writeFromControl, "function",
        "missing required capability: ctx.workspace.writeFromControl");
    assert.equal(typeof c.workspace.readFromControl, "function",
        "missing required capability: ctx.workspace.readFromControl");

    assert.ok(c.caps && Number.isSafeInteger(c.caps.maxConcurrentPerChannel) && c.caps.maxConcurrentPerChannel >= 1,
        "missing required capability: ctx.caps.maxConcurrentPerChannel");
    assert.ok(c.caps && Number.isSafeInteger(c.caps.inlineMaxBytes) && c.caps.inlineMaxBytes >= 1,
        "missing required capability: ctx.caps.inlineMaxBytes");

    assert.ok(c.tools && typeof c.tools === "object", "missing required capability: ctx.tools");
    for (const key of [
        "echo", "countedWrite", "exitCode", "largeOutput", "readWorkspaceFile",
        "writeWorkspaceFile", "blockingJob", "leaderExitsWithLiveDescendant", "failingTool", "unknownTool",
    ]) {
        assert.equal(typeof c.tools[key], "function", `missing required capability: ctx.tools.${key}`);
    }

    assert.ok(c.observe && typeof c.observe === "object", "missing required capability: ctx.observe");
    assert.equal(typeof c.observe.jobStarted, "function", "missing required capability: ctx.observe.jobStarted");
    assert.equal(typeof c.observe.jobTreeAlive, "function", "missing required capability: ctx.observe.jobTreeAlive");

    assert.ok(c.faults && typeof c.faults === "object", "missing required capability: ctx.faults");
    assert.equal(typeof c.faults.restartExecutor, "function", "missing required capability: ctx.faults.restartExecutor");
    assert.equal(typeof c.faults.loseAllocation, "function", "missing required capability: ctx.faults.loseAllocation");
    assert.equal(typeof c.faults.mismatchWorkspace, "function", "missing required capability: ctx.faults.mismatchWorkspace");
    assert.equal(typeof c.faults.blockTermination, "function", "missing required capability: ctx.faults.blockTermination");
}

function createIdGenerator(factory?: ToolsSandboxSuiteIdFactory): (prefix: string) => string {
    if (factory && typeof factory.next === "function") {
        return (prefix: string) => factory.next(prefix);
    }
    const runNonce = randomUUID().replaceAll("-", "").slice(0, 12);
    let seq = 0;
    return (prefix: string) => {
        seq += 1;
        return `${prefix}-${runNonce}-${seq}`;
    };
}

async function waitForCondition(
    predicate: () => Promise<boolean> | boolean,
    timeoutMs: number,
    intervalMs: number,
): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await predicate()) return true;
        await new Promise((r) => setTimeout(r, intervalMs));
    }
    return Boolean(await predicate());
}

function makeBinding(
    nextId: (prefix: string) => string,
    providerId: string,
    profile: ToolsSandboxProfile,
    overrides: Partial<ToolsSandboxBinding> = {},
): ToolsSandboxBinding {
    return {
        sandboxId: nextId("box"),
        allocationId: nextId("alloc"),
        providerId,
        profileId: profile.profileId,
        profileRevision: profile.revision,
        ownerId: "dev:ana",
        lifetime: "shared",
        ...overrides,
    };
}

function makeMember(
    nextId: (prefix: string) => string,
    overrides: Partial<ToolsSandboxMember> = {},
): ToolsSandboxMember {
    return {
        sessionId: nextId("sess"),
        lifetimeId: nextId("life"),
        role: "agent",
        leaseEpoch: 1,
        ...overrides,
    };
}

function makeManagedCall(
    handle: ToolsSandboxManagedHandle,
    member: ToolsSandboxMember,
    allocationId: string,
    spec: ToolsSandboxSuiteToolSpec,
    opts: { callId: string; turnId?: string | null; sourceCallId?: string },
): ToolsSandboxManagedCall {
    const inputHash = computeToolsSandboxInputHash(spec.name, spec.arguments);
    const ref: ToolsSandboxCallRef = {
        callId: opts.callId,
        turnId: opts.turnId === undefined ? "turn-1" : opts.turnId,
        sourceCallId: opts.sourceCallId ?? opts.callId,
        inputHash,
        member,
        allocationId,
        startId: handle.startId,
    };
    return {
        callId: opts.callId,
        name: spec.name,
        arguments: spec.arguments,
        ref,
        executionClass: spec.executionClass,
    };
}

function expectProviderError(
    isProviderErr: (e: unknown) => boolean,
    code: ToolsSandboxErrorCode,
): (error: unknown) => boolean {
    const expectedRetryable = TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE[code];
    return (error: unknown) => {
        if (!isProviderErr(error)) return false;
        const e = error as { code?: unknown; retryable?: unknown };
        return e.code === code && e.retryable === expectedRetryable;
    };
}

function expectServiceError(
    isServiceErr: (e: unknown) => boolean,
    code: ToolsSandboxServiceErrorCode,
): (error: unknown) => boolean {
    return (error: unknown) => {
        if (!isServiceErr(error)) return false;
        const e = error as { code?: unknown; retryable?: unknown };
        return e.code === code && e.retryable === false;
    };
}

export function runToolsSandboxProviderContractSuite(
    label: string,
    options: ToolsSandboxContractSuiteOptions,
): void {
    const waitMs = options.timeouts?.waitMs ?? 5_000;
    const pollIntervalMs = options.timeouts?.pollIntervalMs ?? 25;

    describe(`ToolsSandboxProvider contract: ${label}`, () => {
        it("publishes a portable provider ID and valid allowlisted profiles", async (t) => {
            const ctx = await options.createContext();
            t.after(() => ctx.cleanup?.());
            validateContractSuiteContext(options.mode, ctx);

            const { provider } = ctx;
            assert.equal(typeof provider.id, "string");
            assert.ok(provider.id.length > 0 && provider.id === provider.id.trim());
            const profiles = await provider.listProfiles();
            assert.ok(Array.isArray(profiles));

            const seenIds = new Set<string>();
            for (const raw of profiles) {
                const validated = validateToolsSandboxProfile(raw);
                assert.equal(seenIds.has(validated.profileId), false, `duplicate profileId: ${validated.profileId}`);
                seenIds.add(validated.profileId);
            }
        });

        if (options.mode === "direct") {
            const createDirect = options.createContext;

            it("enforces Null direct acquisition boundary and rejects managed bindings", async (t) => {
                const ctx = await createDirect();
                t.after(() => ctx.cleanup?.());
                validateContractSuiteContext("direct", ctx);
                const nextId = createIdGenerator(ctx.ids);
                const isSvc = ctx.isServiceError ?? isToolsSandboxError;
                const signal = new AbortController().signal;
                const member = makeMember(nextId);

                assert.equal(ctx.provider.id, "null");
                const acquired = await ctx.provider.acquire({
                    binding: null,
                    member,
                    catalog: ctx.catalog,
                    signal,
                });
                assert.equal(acquired.kind, "direct");
                assert.equal(typeof acquired.sandbox.invoke, "function");

                await assert.rejects(
                    () => ctx.provider.acquire({
                        binding: {
                            sandboxId: nextId("box"),
                            allocationId: nextId("alloc"),
                            providerId: "other",
                            profileId: "p1",
                            profileRevision: "r1",
                            ownerId: "dev:ana",
                            lifetime: "dedicated",
                        },
                        member,
                        catalog: ctx.catalog,
                        signal,
                    }),
                    expectServiceError(isSvc, "INVALID_INPUT"),
                );
            });

            it("executes direct calls with no journal or remote teardown and no-op lifecycle hooks", async (t) => {
                const ctx = await createDirect();
                t.after(() => ctx.cleanup?.());
                validateContractSuiteContext("direct", ctx);
                const nextId = createIdGenerator(ctx.ids);
                const isSvc = ctx.isServiceError ?? isToolsSandboxError;
                const signal = new AbortController().signal;
                const member = makeMember(nextId);

                const acquired = await ctx.provider.acquire({
                    binding: null,
                    member,
                    catalog: ctx.catalog,
                    signal,
                });
                assert.equal(acquired.kind, "direct");

                const r1 = await acquired.sandbox.invoke(ctx.makeDirectCall("c-17", { v: 1 }), signal);
                const r2 = await acquired.sandbox.invoke(ctx.makeDirectCall("c-17", { v: 2 }), signal);
                assert.equal(r1.callId, "c-17");
                assert.equal(r2.callId, "c-17");
                assert.equal(ctx.getExecutionCount(), 2, "direct Null must not deduplicate or journal calls");

                await ctx.provider.sessionDehydrated?.(null as unknown as ToolsSandboxBinding, member);
                await ctx.provider.sessionRehydrated?.(null as unknown as ToolsSandboxBinding, member);
                await ctx.provider.releaseSession({
                    binding: null,
                    member: { sessionId: member.sessionId, lifetimeId: member.lifetimeId },
                });
                await ctx.provider.releaseSession({
                    binding: null,
                    member: { sessionId: member.sessionId, lifetimeId: member.lifetimeId },
                });

                await assert.rejects(
                    () => ctx.provider.stop({
                        binding: {
                            sandboxId: "box-1",
                            allocationId: "a1",
                            providerId: "other",
                            profileId: "p1",
                            profileRevision: "r1",
                            ownerId: "dev:ana",
                            lifetime: "dedicated",
                        },
                    }),
                    expectServiceError(isSvc, "INVALID_INPUT"),
                );

                const r3 = await acquired.sandbox.invoke(ctx.makeDirectCall("c-18", { v: 3 }), signal);
                assert.equal(r3.callId, "c-18");
            });

            return;
        }

        // ─── Managed-mode tests (registered only when options.mode === "managed") ───

        const createManaged = options.createContext;

        it("enforces managed acquisition boundary, concurrent acquire, and workspace/catalog checks", async (t) => {
            const ctx = await createManaged();
            t.after(() => ctx.cleanup?.());
            validateContractSuiteContext("managed", ctx);
            const nextId = createIdGenerator(ctx.ids);
            const isProv = ctx.isProviderError ?? isToolsSandboxProviderError;
            const isSvc = ctx.isServiceError ?? isToolsSandboxError;
            const signal = new AbortController().signal;
            const member = makeMember(nextId);

            assert.notEqual(ctx.provider.id, "null");
            await assert.rejects(
                () => ctx.provider.acquire({ binding: null, member, catalog: ctx.catalog, signal }),
                expectServiceError(isSvc, "SANDBOX_BINDING_MISSING"),
            );

            const profiles = await ctx.provider.listProfiles();
            assert.ok(profiles.length > 0, "managed provider must expose at least one profile");
            const binding = makeBinding(nextId, ctx.provider.id, profiles[0]);

            // Concurrent acquire on a fresh allocation converges to one startId.
            const mA = makeMember(nextId);
            const mB = makeMember(nextId);
            const [hA, hB] = await Promise.all([
                ctx.provider.acquire({ binding, member: mA, catalog: ctx.catalog, signal }),
                ctx.provider.acquire({ binding, member: mB, catalog: ctx.catalog, signal }),
            ]);
            assert.equal(hA.kind, "managed");
            assert.equal(hB.kind, "managed");
            assert.equal(hA.workspaceRevision, null);
            assert.equal(hA.catalogDigest, ctx.catalog.digest);
            assert.equal(hA.startId, hB.startId, "concurrent acquire must attach to the same allocation startId");

            // Catalog mismatch refusal.
            await assert.rejects(
                () => ctx.provider.acquire({ binding, member: mA, catalog: ctx.mismatchedCatalog, signal }),
                expectProviderError(isProv, "CATALOG_MISMATCH"),
            );

            // Workspace unavailable refusal (required fault hook, never skipped).
            const restoreWorkspace = await ctx.faults.mismatchWorkspace(ctx.workspace.descriptor.workspaceRef);
            try {
                await assert.rejects(
                    () => ctx.provider.acquire({
                        binding,
                        member: mA,
                        workspace: ctx.workspace.descriptor,
                        catalog: ctx.catalog,
                        signal,
                    }),
                    expectProviderError(isProv, "WORKSPACE_UNAVAILABLE"),
                );
            } finally {
                await restoreWorkspace();
            }

            await ctx.provider.stop({ binding });
        });

        it("refuses acquire when catalog.ref or catalog.digest violates the identifier rule (E1)", async (t) => {
            const ctx = await createManaged();
            t.after(() => ctx.cleanup?.());
            validateContractSuiteContext("managed", ctx);
            const nextId = createIdGenerator(ctx.ids);
            const signal = new AbortController().signal;

            const [profile] = await ctx.provider.listProfiles();
            const binding = makeBinding(nextId, ctx.provider.id, profile);
            const member = makeMember(nextId);

            await assert.rejects(
                () => ctx.provider.acquire({
                    binding,
                    member,
                    workspace: ctx.workspace.descriptor,
                    catalog: { ref: `${profile.profileId}@${profile.revision}:invalid`, digest: ctx.catalog.digest },
                    signal,
                }),
                (err: unknown) => (err as { code?: string })?.code === "INVALID_INPUT",
                "provider.acquire must refuse catalog.ref containing characters outside TOOLS_SANDBOX_IDENTIFIER_RE (e.g. '@')",
            );

            await assert.rejects(
                () => ctx.provider.acquire({
                    binding,
                    member,
                    workspace: ctx.workspace.descriptor,
                    catalog: { ref: ctx.catalog.ref, digest: "bad@digest!" },
                    signal,
                }),
                (err: unknown) => (err as { code?: string })?.code === "INVALID_INPUT",
                "provider.acquire must refuse catalog.digest containing characters outside TOOLS_SANDBOX_IDENTIFIER_RE",
            );
        });

        it("validates catalog.tools against catalog.digest, verifies exact schemas, enforces role-specific catalogs, and refuses unsupported tools with CATALOG_MISMATCH naming them", async (t) => {
            const ctx = await createManaged();
            t.after(() => ctx.cleanup?.());
            validateContractSuiteContext("managed", ctx);
            const nextId = createIdGenerator(ctx.ids);
            const isProv = ctx.isProviderError ?? isToolsSandboxProviderError;
            const isSvc = ctx.isServiceError ?? isToolsSandboxError;
            const signal = new AbortController().signal;

            const [profile] = await ctx.provider.listProfiles();
            const binding = makeBinding(nextId, ctx.provider.id, profile);
            const member = makeMember(nextId);
            t.after(() => ctx.provider.stop({ binding }).catch(() => {}));

            // Never invent a synthetic schema; require exact provider descriptors via ctx.catalogTools.agent (or ctx.catalog.tools).
            const supportedTools = ctx.catalogTools?.agent ?? ctx.catalog.tools;
            assert.ok(
                Array.isArray(supportedTools) && supportedTools.length > 0,
                "missing required capability: supply ctx.catalogTools.agent (or ctx.catalog.tools) with exact provider-supported { name, inputSchema } descriptors",
            );
            const controlTools = ctx.catalogTools?.control ?? [
                { name: "canvas_command", inputSchema: { type: "object" } },
                { name: "workspace_git", inputSchema: { type: "object" } },
            ];
            const consistentDigest = computeToolsSandboxCatalogDigest(supportedTools);

            // 1. Tools inconsistent with digest -> refused (INVALID_INPUT).
            await assert.rejects(
                () => ctx.provider.acquire({
                    binding,
                    member,
                    workspace: ctx.workspace.descriptor,
                    catalog: {
                        ref: ctx.catalog.ref,
                        digest: "0".repeat(64),
                        tools: supportedTools,
                    },
                    signal,
                }),
                expectServiceError(isSvc, "INVALID_INPUT"),
                "provider.acquire must refuse catalog.tools whose digest does not match catalog.digest",
            );

            // 2. A tool the provider cannot serve -> CATALOG_MISMATCH naming the unsupported tool.
            const unsupportedName = "unsupported_contract_probe_tool";
            const unsupportedTools = [{ name: unsupportedName, inputSchema: { type: "object" } }];
            await assert.rejects(
                () => ctx.provider.acquire({
                    binding,
                    member,
                    workspace: ctx.workspace.descriptor,
                    catalog: {
                        ref: ctx.catalog.ref,
                        digest: computeToolsSandboxCatalogDigest(unsupportedTools),
                        tools: unsupportedTools,
                    },
                    signal,
                }),
                (err: unknown) => expectProviderError(isProv, "CATALOG_MISMATCH")(err)
                    && String((err as { message?: unknown })?.message ?? "").includes(unsupportedName),
                `provider.acquire must refuse unsupported catalog tool with CATALOG_MISMATCH naming "${unsupportedName}"`,
            );

            // 3. Schema mismatch on an otherwise supported tool -> CATALOG_MISMATCH naming the differing tool.
            const probeTool = supportedTools[0];
            const mutatedSchemaTools = [
                { name: probeTool.name, inputSchema: { type: "integer", __contractSchemaMismatch: true } },
                ...supportedTools.slice(1),
            ];
            await assert.rejects(
                () => ctx.provider.acquire({
                    binding,
                    member,
                    workspace: ctx.workspace.descriptor,
                    catalog: {
                        ref: ctx.catalog.ref,
                        digest: computeToolsSandboxCatalogDigest(mutatedSchemaTools),
                        tools: mutatedSchemaTools,
                    },
                    signal,
                }),
                (err: unknown) => expectProviderError(isProv, "CATALOG_MISMATCH")(err)
                    && String((err as { message?: unknown })?.message ?? "").includes(probeTool.name),
                `provider.acquire must refuse schema mismatch on "${probeTool.name}" with CATALOG_MISMATCH naming it`,
            );

            // 4. Role mismatch: control catalog on agent role AND agent catalog on control role -> CATALOG_MISMATCH.
            const controlDigest = computeToolsSandboxCatalogDigest(controlTools);
            await assert.rejects(
                () => ctx.provider.acquire({
                    binding,
                    member: { ...member, role: "agent" },
                    workspace: ctx.workspace.descriptor,
                    catalog: {
                        ref: ctx.catalog.ref,
                        digest: controlDigest,
                        tools: controlTools,
                    },
                    signal,
                }),
                (err: unknown) => expectProviderError(isProv, "CATALOG_MISMATCH")(err)
                    && controlTools.some((ct) => String((err as { message?: unknown })?.message ?? "").includes(ct.name)),
                "provider.acquire must refuse control catalog on agent role with CATALOG_MISMATCH naming rejected tool(s)",
            );
            await assert.rejects(
                () => ctx.provider.acquire({
                    binding,
                    member: { ...member, role: "control" },
                    workspace: ctx.workspace.descriptor,
                    catalog: {
                        ref: ctx.catalog.ref,
                        digest: consistentDigest,
                        tools: supportedTools,
                    },
                    signal,
                }),
                (err: unknown) => expectProviderError(isProv, "CATALOG_MISMATCH")(err)
                    && supportedTools.some((at) => String((err as { message?: unknown })?.message ?? "").includes(at.name)),
                "provider.acquire must refuse agent catalog on control role with CATALOG_MISMATCH naming rejected tool(s)",
            );

            // 5. Exact provider-supported tools consistent with digest -> accepted.
            const acquired = await ctx.provider.acquire({
                binding,
                member,
                workspace: ctx.workspace.descriptor,
                catalog: {
                    ref: ctx.catalog.ref,
                    digest: consistentDigest,
                    tools: supportedTools,
                },
                signal,
            });
            assert.equal(acquired.kind, "managed");
            assert.equal(acquired.catalogDigest, consistentDigest);
        });

        it("supports acquire intent='reconcile' without catalog comparison or compute creation, allows lookup/cancel/readOutput, and refuses invoke and stale epochs", async (t) => {
            const ctx = await createManaged();
            t.after(() => ctx.cleanup?.());
            validateContractSuiteContext("managed", ctx);
            const nextId = createIdGenerator(ctx.ids);
            const isProv = ctx.isProviderError ?? isToolsSandboxProviderError;
            const isSvc = ctx.isServiceError ?? isToolsSandboxError;
            const signal = new AbortController().signal;

            const [profile] = await ctx.provider.listProfiles();
            const uncreatedBinding = makeBinding(nextId, ctx.provider.id, profile);
            const member = makeMember(nextId);
            const supportedTools = ctx.catalogTools?.agent ?? ctx.catalog.tools;
            assert.ok(
                Array.isArray(supportedTools) && supportedTools.length > 0,
                "missing required capability: supply ctx.catalogTools.agent (or ctx.catalog.tools) with exact provider-supported { name, inputSchema } descriptors",
            );
            const consistentDigest = computeToolsSandboxCatalogDigest(supportedTools);
            const unsupportedTools = [{ name: "unsupported_reconcile_only_probe", inputSchema: { type: "object" } }];
            const unsupportedCatalog = {
                ref: ctx.catalog.ref,
                digest: computeToolsSandboxCatalogDigest(unsupportedTools),
                tools: unsupportedTools,
            };

            // 1. Reconcile acquire on an uncreated allocation MUST NOT create compute (throws ALLOCATION_LOST).
            await assert.rejects(
                () => ctx.provider.acquire({
                    binding: uncreatedBinding,
                    member,
                    workspace: ctx.workspace.descriptor,
                    catalog: unsupportedCatalog,
                    intent: "reconcile",
                    signal,
                }),
                expectProviderError(isProv, "ALLOCATION_LOST"),
                "intent='reconcile' must never create compute for an uncreated allocation",
            );

            // 2. Establish a live allocation with intent='invoke', start a blocking job and a largeOutput call.
            const binding = makeBinding(nextId, ctx.provider.id, profile);
            t.after(() => ctx.provider.stop({ binding }).catch(() => {}));
            const invokeHandle = await ctx.provider.acquire({
                binding,
                member: { ...member, leaseEpoch: 1 },
                workspace: ctx.workspace.descriptor,
                catalog: { ref: ctx.catalog.ref, digest: consistentDigest, tools: supportedTools },
                intent: "invoke",
                signal,
            });
            assert.equal(invokeHandle.kind, "managed");
            assert.equal(invokeHandle.catalogDigest, consistentDigest);

            const bigSpec = ctx.tools.largeOutput(ctx.caps.inlineMaxBytes * 2, "R");
            const bigRes = await invokeHandle.sandbox.invoke(
                makeManagedCall(invokeHandle, { ...member, leaseEpoch: 1 }, binding.allocationId, bigSpec, { callId: "rec-big" }),
                signal,
            );
            assert.ok(typeof bigRes.outputHandle === "string" && bigRes.outputHandle.length > 0);

            const jobTag = nextId("rec-job");
            const blockCall = makeManagedCall(
                invokeHandle,
                { ...member, leaseEpoch: 1 },
                binding.allocationId,
                ctx.tools.blockingJob(jobTag),
                { callId: "rec-block" },
            );
            const blockPromise = invokeHandle.sandbox.invoke(blockCall, signal);
            assert.equal(
                await waitForCondition(() => ctx.observe.jobStarted(jobTag), waitMs, pollIntervalMs),
                true,
                "blocking job must start before testing reconcile acquire",
            );

            // 3. Reconcile acquire with a completely different/unsupported catalog MUST succeed without catalog comparison
            //    and return the channel's CURRENT digest or null (NEVER the unsupported catalog's digest — proves provider knows `intent`).
            const reconcileHandle = await ctx.provider.acquire({
                binding,
                member: { ...member, leaseEpoch: 2 },
                workspace: ctx.workspace.descriptor,
                catalog: unsupportedCatalog,
                intent: "reconcile",
                signal,
            });
            assert.equal(reconcileHandle.kind, "managed");
            assert.ok(
                reconcileHandle.catalogDigest === consistentDigest || reconcileHandle.catalogDigest === null,
                `intent='reconcile' must return channel's current digest ("${consistentDigest}") or null, got "${String(reconcileHandle.catalogDigest)}"`,
            );
            assert.notEqual(reconcileHandle.catalogDigest, unsupportedCatalog.digest);

            // 4. Lookup and readOutput work on reconcileHandle; invoke is refused with INVALID_INPUT; cancel works!
            const runningLookup = await reconcileHandle.sandbox.lookup(blockCall.ref, signal);
            assert.equal(runningLookup.status, "running");

            const chunk = await reconcileHandle.sandbox.readOutput(bigRes.outputHandle, 0, 16, signal);
            assert.equal(Buffer.from(chunk).toString("utf8"), "R".repeat(16));

            await assert.rejects(
                () => reconcileHandle.sandbox.invoke(
                    makeManagedCall(reconcileHandle, { ...member, leaseEpoch: 2 }, binding.allocationId, ctx.tools.echo({ nope: true }), { callId: "rec-forbidden-invoke" }),
                    signal,
                ),
                expectServiceError(isSvc, "INVALID_INPUT"),
                "invoke() on a reconcile handle must be refused with INVALID_INPUT",
            );

            await reconcileHandle.sandbox.cancel(blockCall.ref, signal);
            await Promise.allSettled([blockPromise]);
            assert.equal(
                await waitForCondition(async () => !(await ctx.observe.jobTreeAlive(jobTag)), waitMs, pollIntervalMs),
                true,
                "cancel via reconcile handle must terminate the running job tree",
            );

            // 5. Stale epoch on intent='reconcile' is still fenced with STALE_EPOCH!
            await assert.rejects(
                () => ctx.provider.acquire({
                    binding,
                    member: { ...member, leaseEpoch: 1 },
                    workspace: ctx.workspace.descriptor,
                    catalog: unsupportedCatalog,
                    intent: "reconcile",
                    signal,
                }),
                expectProviderError(isProv, "STALE_EPOCH"),
                "intent='reconcile' must still enforce the lease-epoch fence (STALE_EPOCH)",
            );

            // 5b. intent='reconcile' does not validate the caller's catalog (malformed catalog succeeds).
            const malformedCatalogHandle = await ctx.provider.acquire({
                binding,
                member: { ...member, leaseEpoch: 2 },
                workspace: ctx.workspace.descriptor,
                catalog: {
                    ref: "",
                    digest: "malformed-reconcile-digest",
                    tools: [{ name: "", inputSchema: "not-an-object" as unknown as Record<string, unknown> }],
                },
                intent: "reconcile",
                signal,
            });
            assert.equal(malformedCatalogHandle.kind, "managed");
            assert.ok(
                malformedCatalogHandle.catalogDigest === consistentDigest || malformedCatalogHandle.catalogDigest === null,
                `reconcile with malformed catalog must return channel's current digest or null, got "${String(malformedCatalogHandle.catalogDigest)}"`,
            );

            // 5c. Provider requirement: lookup MUST NEVER return 'notStarted' for a completed call
            //     whose background job tree may still live (must return completed/running or unknown instead,
            //     including via a fresh reconcile acquire at the same start).
            const bgSpecFactory = (profile.supportsBackground && ctx.tools.detachedDescendant)
                ? ctx.tools.detachedDescendant
                : ctx.tools.leaderExitsWithLiveDescendant;
            if (bgSpecFactory) {
                const bgTag = nextId("jx1-live-bg");
                const liveHandle = await ctx.provider.acquire({
                    binding,
                    member: { ...member, leaseEpoch: 2 },
                    workspace: ctx.workspace.descriptor,
                    catalog: { ref: ctx.catalog.ref, digest: consistentDigest, tools: supportedTools },
                    intent: "invoke",
                    signal,
                });
                assert.equal(liveHandle.kind, "managed");
                const bgCall = makeManagedCall(liveHandle, { ...member, leaseEpoch: 2 }, binding.allocationId, bgSpecFactory(bgTag), {
                    callId: "call-jx1-never-notstarted",
                });
                const bgRes = await liveHandle.sandbox.invoke(bgCall, signal);
                assert.equal(bgRes.jobTreeState, "running");
                const obsHandle = await ctx.provider.acquire({
                    binding,
                    member: { ...member, leaseEpoch: 2 },
                    catalog: { ref: "", digest: "" },
                    intent: "reconcile",
                    signal,
                });
                assert.equal(obsHandle.kind, "managed");
                assert.equal(obsHandle.startId, liveHandle.startId);
                const bgLookup = await obsHandle.sandbox.lookup(bgCall.ref, signal);
                assert.notEqual(
                    bgLookup.status,
                    "notStarted",
                    "JX-1: lookup must never return notStarted for a completed call while its job tree may still live",
                );
                await obsHandle.sandbox.cancel(bgCall.ref, signal);
                await waitForCondition(async () => !(await ctx.observe.jobTreeAlive(bgTag)), waitMs, pollIntervalMs);
            }

            // 6. Reconcile at epoch 2 advanced the channel's active leaseEpoch to 2 while keeping the
            //    pinned catalog from epoch 1; an invoke at the SAME epoch 2 with a different supported catalog
            //    MUST reject with CATALOG_MISMATCH, and an invoke at epoch 3 must switch cleanly.
            if (supportedTools.length >= 2) {
                const subsetTools = supportedTools.slice(0, 1);
                const subsetCatalog = {
                    ref: ctx.catalog.ref,
                    digest: computeToolsSandboxCatalogDigest(subsetTools),
                    tools: subsetTools,
                };
                if (subsetCatalog.digest !== consistentDigest) {
                    await assert.rejects(
                        () => ctx.provider.acquire({
                            binding,
                            member: { ...member, leaseEpoch: 2 },
                            workspace: ctx.workspace.descriptor,
                            catalog: subsetCatalog,
                            intent: "invoke",
                            signal,
                        }),
                        expectProviderError(isProv, "CATALOG_MISMATCH"),
                        "invoke at the same epoch as a prior reconcile with a different catalog must fail with CATALOG_MISMATCH",
                    );
                    const switched = await ctx.provider.acquire({
                        binding,
                        member: { ...member, leaseEpoch: 3 },
                        workspace: ctx.workspace.descriptor,
                        catalog: subsetCatalog,
                        intent: "invoke",
                        signal,
                    });
                    assert.equal(switched.kind, "managed");
                    assert.equal(switched.catalogDigest, subsetCatalog.digest);
                }
            }

            // 7. allocationLossVisibleFromAnyWorker declaration contract.
            //    When declared, it must be a boolean. When true, a reconcile acquire for an
            //    allocation that has been released must reject with ALLOCATION_LOST (so any
            //    worker's observer can reliably report cross-worker loss fenced on allocationId).
            if (ctx.provider.allocationLossVisibleFromAnyWorker !== undefined) {
                assert.equal(
                    typeof ctx.provider.allocationLossVisibleFromAnyWorker,
                    "boolean",
                    "allocationLossVisibleFromAnyWorker must be a boolean when declared",
                );
            }
            if (ctx.provider.allocationLossVisibleFromAnyWorker === true) {
                const lossBinding = makeBinding(nextId, ctx.provider.id, profile);
                const lossMember = makeMember(nextId);
                await ctx.provider.acquire({
                    binding: lossBinding,
                    member: lossMember,
                    workspace: ctx.workspace.descriptor,
                    catalog: { ref: ctx.catalog.ref, digest: consistentDigest, tools: supportedTools },
                    intent: "invoke",
                    signal,
                });
                await ctx.provider.stop({ binding: lossBinding });
                await assert.rejects(
                    () => ctx.provider.acquire({
                        binding: lossBinding,
                        member: lossMember,
                        catalog: { ref: "", digest: "" },
                        intent: "reconcile",
                        signal,
                    }),
                    expectProviderError(isProv, "ALLOCATION_LOST"),
                    "cb-m2: a provider declaring allocationLossVisibleFromAnyWorker=true must answer ALLOCATION_LOST on reconcile after a stop",
                );
            }
        });

        it("Z2: handles exotic opaque provider:subject ownerIds through acquire, invoke, lookup, and release", async (t) => {
            const ctx = await createManaged();
            t.after(() => ctx.cleanup?.());
            validateContractSuiteContext("managed", ctx);
            const nextId = createIdGenerator(ctx.ids);
            const signal = new AbortController().signal;

            const [profile] = await ctx.provider.listProfiles();
            const exoticOwnerIds = [
                "oauth2-proxy:auth0|5f7c",
                "proxy:o'brien@contoso.com",
                "ad:DOMAIN\\alice",
                "entra:_leading",
                `idp:${"u".repeat(200)}`,
            ];
            for (let i = 0; i < exoticOwnerIds.length; i += 1) {
                const ownerId = exoticOwnerIds[i];
                const binding = makeBinding(nextId, ctx.provider.id, profile, { ownerId });
                const member = makeMember(nextId);
                t.after(() => ctx.provider.stop({ binding }).catch(() => {}));

                const handle = await ctx.provider.acquire({
                    binding,
                    member,
                    workspace: ctx.workspace.descriptor,
                    catalog: ctx.catalog,
                    signal,
                });
                assert.equal(handle.kind, "managed");
                const call = makeManagedCall(handle, member, binding.allocationId, ctx.tools.echo({ idx: i }), {
                    callId: `z2-call-${i}`,
                });
                const res = await handle.sandbox.invoke(call, signal);
                assert.equal(res.callId, call.callId);
                const looked = await handle.sandbox.lookup(call.ref, signal);
                assert.equal(looked.status, "completed");
                await ctx.provider.releaseSession({ binding, member });
                await ctx.provider.stop({ binding });
            }
        });

        it("preserves exitCode, enforces call idempotency, CALL_CONFLICT, unknown tool CATALOG_MISMATCH, post-start failure lookup (NM1), and one-retry after notStarted", async (t) => {
            const ctx = await createManaged();
            t.after(() => ctx.cleanup?.());
            validateContractSuiteContext("managed", ctx);
            const nextId = createIdGenerator(ctx.ids);
            const isProv = ctx.isProviderError ?? isToolsSandboxProviderError;
            const signal = new AbortController().signal;

            const [profile] = await ctx.provider.listProfiles();
            const binding = makeBinding(nextId, ctx.provider.id, profile);
            const member = makeMember(nextId);
            const acquired = await ctx.provider.acquire({
                binding,
                member,
                workspace: ctx.workspace.descriptor,
                catalog: ctx.catalog,
                signal,
            });
            assert.equal(acquired.kind, "managed");
            assert.equal(acquired.workspaceRevision, ctx.workspace.descriptor.revision);

            // Preserve non-zero exitCode (7).
            const exitCall = makeManagedCall(acquired, member, binding.allocationId, ctx.tools.exitCode(7), {
                callId: "call-exit-7",
            });
            const exitRes = await acquired.sandbox.invoke(exitCall, signal);
            assert.equal(exitRes.callId, "call-exit-7");
            assert.equal(exitRes.exitCode, 7);
            assert.equal(exitRes.jobTreeState, "exited");
            assert.deepEqual(exitRes.ref, exitCall.ref);

            // INVALID_INPUT from invoke is a pre-start refusal — nothing ran (lookup reports notStarted).
            const baseInvalidCall = makeManagedCall(acquired, member, binding.allocationId, ctx.tools.echo({ bad: true }), {
                callId: "call-seam-m3-invalid-input",
            });
            const malformedInvokeCall = {
                ...baseInvalidCall,
                ref: {
                    ...baseInvalidCall.ref,
                    inputHash: "0".repeat(64),
                },
            };
            const isSvc = ctx.isServiceError ?? isToolsSandboxError;
            await assert.rejects(
                () => acquired.sandbox.invoke(malformedInvokeCall, signal),
                expectServiceError(isSvc, "INVALID_INPUT"),
                "invoke() with an invalid call envelope must fail with INVALID_INPUT",
            );
            const invalidLookup = await acquired.sandbox.lookup(baseInvalidCall.ref, signal);
            assert.equal(
                invalidLookup.status,
                "notStarted",
                "SEAM-M3: INVALID_INPUT from invoke means nothing ran (lookup must return notStarted)",
            );

            // Unknown tool rejected with CATALOG_MISMATCH.
            const unknownCall = makeManagedCall(acquired, member, binding.allocationId, ctx.tools.unknownTool(), {
                callId: "call-unknown-tool",
            });
            await assert.rejects(
                () => acquired.sandbox.invoke(unknownCall, signal),
                expectProviderError(isProv, "CATALOG_MISMATCH"),
            );

            // Idempotent repeat: same callId + same inputHash executes once.
            const writeSpec = ctx.tools.countedWrite("alpha");
            const c1 = makeManagedCall(acquired, member, binding.allocationId, writeSpec, { callId: "call-17" });
            const out1 = await acquired.sandbox.invoke(c1, signal);
            const out2 = await acquired.sandbox.invoke(c1, signal);
            assert.deepEqual(out2, out1);
            assert.equal(writeSpec.readCount(out1.result), 1, "repeated callId with same inputHash must run once");

            // Different inputHash on same callId -> CALL_CONFLICT before execution.
            const conflictSpec = ctx.tools.countedWrite("beta-different");
            const c1Conflict = makeManagedCall(acquired, member, binding.allocationId, conflictSpec, { callId: "call-17" });
            await assert.rejects(
                () => acquired.sandbox.invoke(c1Conflict, signal),
                expectProviderError(isProv, "CALL_CONFLICT"),
            );

            // Verify counter did not advance on conflict.
            const afterConflictSpec = ctx.tools.countedWrite("gamma");
            const afterConflict = await acquired.sandbox.invoke(
                makeManagedCall(acquired, member, binding.allocationId, afterConflictSpec, { callId: "call-18" }),
                signal,
            );
            assert.equal(afterConflictSpec.readCount(afterConflict.result), 2);

            // lookup(completed) returns exact recorded outcome.
            const looked = await acquired.sandbox.lookup(c1.ref, signal);
            assert.equal(looked.status, "completed");
            assert.deepEqual(looked.outcome, out1);

            // After notStarted, the call never runs any more: a late request gets CALL_CONFLICT. A new order has a new callId.
            const barredSpec = ctx.tools.countedWrite("ordered-again");
            const barred = makeManagedCall(acquired, member, binding.allocationId, barredSpec, { callId: "call-barred" });
            assert.deepEqual(await acquired.sandbox.lookup(barred.ref, signal), { status: "notStarted" });
            for (let request = 0; request < 2; request += 1) {
                await assert.rejects(
                    () => acquired.sandbox.invoke(barred, signal),
                    expectProviderError(isProv, "CALL_CONFLICT"),
                );
            }
            assert.deepEqual(await acquired.sandbox.lookup(barred.ref, signal), { status: "notStarted" });
            const orderedAgain = await acquired.sandbox.invoke(
                makeManagedCall(acquired, member, binding.allocationId, barredSpec, { callId: "call-ordered-again" }), signal);
            assert.equal(barredSpec.readCount(orderedAgain.result), 3, "only the new order runs");

            // A tool that starts and then fails MUST resolve on lookup to completed or unknown, NEVER notStarted.
            const failAfterStartCall = makeManagedCall(
                acquired,
                member,
                binding.allocationId,
                ctx.tools.failingTool(nextId("fail")),
                { callId: "call-fail-after-start" },
            );
            try {
                await acquired.sandbox.invoke(failAfterStartCall, signal);
            } catch {
                // Provider may return a non-zero exit result or reject after starting; either way lookup must not say notStarted.
            }
            const failLookup = await acquired.sandbox.lookup(failAfterStartCall.ref, signal);
            assert.ok(
                failLookup.status === "completed" || failLookup.status === "unknown",
                `tool that failed after starting must report completed or unknown on lookup, got "${failLookup.status}"`,
            );

            await ctx.provider.stop({ binding });
        });

        it("enforces handle scoping (B3), channel/member callId isolation, STALE_EPOCH, and live workspace visibility", async (t) => {
            const ctx = await createManaged();
            t.after(() => ctx.cleanup?.());
            validateContractSuiteContext("managed", ctx);
            const nextId = createIdGenerator(ctx.ids);
            const isProv = ctx.isProviderError ?? isToolsSandboxProviderError;
            const signal = new AbortController().signal;

            const [profile] = await ctx.provider.listProfiles();
            const binding = makeBinding(nextId, ctx.provider.id, profile);
            const s1 = nextId("sess");
            const l1 = nextId("life");
            const m1Agent = makeMember(nextId, { sessionId: s1, lifetimeId: l1, role: "agent", leaseEpoch: 1 });
            const m1Control = makeMember(nextId, { sessionId: s1, lifetimeId: l1, role: "control", leaseEpoch: 1 });
            const m2Agent = makeMember(nextId);

            const h1Agent = await ctx.provider.acquire({
                binding, member: m1Agent, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal,
            });
            const h1Control = await ctx.provider.acquire({
                binding, member: m1Control, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal,
            });
            const h2Agent = await ctx.provider.acquire({
                binding, member: m2Agent, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal,
            });
            assert.equal(h1Agent.kind, "managed");
            assert.equal(h1Control.kind, "managed");
            assert.equal(h2Agent.kind, "managed");

            // Foreign member, lifetime, role, allocation, epoch, and startId MUST fail before execution.
            const foreignWriteSpec = ctx.tools.countedWrite("must-not-run");
            const validBaseCall = makeManagedCall(h1Agent, m1Agent, binding.allocationId, foreignWriteSpec, {
                callId: "call-foreign-check",
            });
            const foreignCases: Array<{ label: string; ref: ToolsSandboxCallRef; code: ToolsSandboxErrorCode }> = [
                { label: "foreign sessionId", ref: { ...validBaseCall.ref, member: { ...m1Agent, sessionId: "sess-b" } }, code: "STALE_EPOCH" },
                { label: "foreign lifetimeId", ref: { ...validBaseCall.ref, member: { ...m1Agent, lifetimeId: "life-b" } }, code: "STALE_EPOCH" },
                { label: "foreign role", ref: { ...validBaseCall.ref, member: { ...m1Agent, role: "control" } }, code: "STALE_EPOCH" },
                { label: "foreign allocationId", ref: { ...validBaseCall.ref, allocationId: "alloc-foreign" }, code: "STALE_EPOCH" },
                { label: "wrong startId", ref: { ...validBaseCall.ref, startId: "start-foreign" }, code: "START_CHANGED" },
                { label: "future leaseEpoch", ref: { ...validBaseCall.ref, member: { ...m1Agent, leaseEpoch: 9 } }, code: "STALE_EPOCH" },
            ];
            for (const fc of foreignCases) {
                await assert.rejects(
                    () => h1Agent.sandbox.invoke({ ...validBaseCall, ref: fc.ref }, signal),
                    expectProviderError(isProv, fc.code),
                    `invoke must refuse ${fc.label}`,
                );
                if (fc.code === "STALE_EPOCH") {
                    await assert.rejects(
                        () => h1Agent.sandbox.lookup(fc.ref, signal),
                        expectProviderError(isProv, "STALE_EPOCH"),
                        `lookup must refuse ${fc.label}`,
                    );
                }
                await assert.rejects(
                    () => h1Agent.sandbox.cancel(fc.ref, signal),
                    expectProviderError(isProv, fc.code),
                    `cancel must refuse ${fc.label}`,
                );
            }
            // Prove none of the foreign invoke attempts executed the write tool.
            const verifyZeroSpec = ctx.tools.countedWrite("first-real");
            const firstReal = await h1Agent.sandbox.invoke(
                makeManagedCall(h1Agent, m1Agent, binding.allocationId, verifyZeroSpec, { callId: "call-verify-zero" }),
                signal,
            );
            assert.equal(verifyZeroSpec.readCount(firstReal.result), 1, "rejected foreign refs must not execute");

            // Independent callId "call-17" across two members and two channels.
            const [r1a, r1c, r2a] = await Promise.all([
                h1Agent.sandbox.invoke(makeManagedCall(h1Agent, m1Agent, binding.allocationId, ctx.tools.echo({ who: "m1-agent" }), { callId: "call-17" }), signal),
                h1Control.sandbox.invoke(makeManagedCall(h1Control, m1Control, binding.allocationId, ctx.tools.echo({ who: "m1-control" }), { callId: "call-17" }), signal),
                h2Agent.sandbox.invoke(makeManagedCall(h2Agent, m2Agent, binding.allocationId, ctx.tools.echo({ who: "m2-agent" }), { callId: "call-17" }), signal),
            ]);
            assert.deepEqual(r1a.result, { who: "m1-agent" });
            assert.deepEqual(r1c.result, { who: "m1-control" });
            assert.deepEqual(r2a.result, { who: "m2-agent" });

            // Advance leaseEpoch on m1Agent -> old handle fails STALE_EPOCH; m1Control stays live; new handle recovers old ref.
            const m1AgentV2 = { ...m1Agent, leaseEpoch: 2 };
            const h1AgentV2 = await ctx.provider.acquire({
                binding, member: m1AgentV2, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal,
            });
            assert.equal(h1AgentV2.kind, "managed");

            await assert.rejects(
                () => h1Agent.sandbox.invoke(makeManagedCall(h1Agent, m1Agent, binding.allocationId, ctx.tools.echo({ who: "stale" }), { callId: "call-stale" }), signal),
                expectProviderError(isProv, "STALE_EPOCH"),
            );
            await assert.rejects(() => h1Agent.sandbox.lookup(r1a.ref, signal), expectProviderError(isProv, "STALE_EPOCH"));
            await assert.rejects(() => h1Agent.sandbox.cancel(r1a.ref, signal), expectProviderError(isProv, "STALE_EPOCH"));

            const recovered = await h1AgentV2.sandbox.lookup(r1a.ref, signal);
            assert.equal(recovered.status, "completed");
            assert.deepEqual(recovered.outcome.result, { who: "m1-agent" });

            const ctrlAfter = await h1Control.sandbox.invoke(
                makeManagedCall(h1Control, m1Control, binding.allocationId, ctx.tools.echo({ who: "still-live" }), { callId: "call-ctrl-2" }),
                signal,
            );
            assert.deepEqual(ctrlAfter.result, { who: "still-live" });

            // Dehydration/rehydration notifications preserve compute and startId.
            await ctx.provider.sessionDehydrated?.(binding, m1AgentV2);
            await ctx.provider.sessionRehydrated?.(binding, m1AgentV2);
            const postRehydrate = await h1AgentV2.sandbox.invoke(
                makeManagedCall(h1AgentV2, m1AgentV2, binding.allocationId, ctx.tools.echo({ ok: true }), { callId: "call-post-rehydrate" }),
                signal,
            );
            assert.deepEqual(postRehydrate.result, { ok: true });

            // Live workspace visibility (required probe, never skipped): control <-> m1 <-> m2 without copy.
            await ctx.workspace.writeFromControl("total.txt", "17\n");
            const readSpec1 = ctx.tools.readWorkspaceFile("total.txt");
            const read1 = await h1AgentV2.sandbox.invoke(
                makeManagedCall(h1AgentV2, m1AgentV2, binding.allocationId, readSpec1, { callId: "call-ws-read" }),
                signal,
            );
            assert.equal(readSpec1.readContent(read1.result), "17\n");

            await h1AgentV2.sandbox.invoke(
                makeManagedCall(h1AgentV2, m1AgentV2, binding.allocationId, ctx.tools.writeWorkspaceFile("total.txt", "29\n"), { callId: "call-ws-write" }),
                signal,
            );
            assert.equal(await ctx.workspace.readFromControl("total.txt"), "29\n");

            const readSpec2 = ctx.tools.readWorkspaceFile("total.txt");
            const read2 = await h2Agent.sandbox.invoke(
                makeManagedCall(h2Agent, m2Agent, binding.allocationId, readSpec2, { callId: "call-ws-read-m2" }),
                signal,
            );
            assert.equal(readSpec2.readContent(read2.result), "29\n");

            await ctx.provider.stop({ binding });
        });

        it("enforces channel-scoped outputHandles, SANDBOX_BUSY at cap, and AbortSignal on managed invoke", async (t) => {
            const ctx = await createManaged();
            t.after(() => ctx.cleanup?.());
            validateContractSuiteContext("managed", ctx);
            const nextId = createIdGenerator(ctx.ids);
            const isProv = ctx.isProviderError ?? isToolsSandboxProviderError;
            const signal = new AbortController().signal;

            const [profile] = await ctx.provider.listProfiles();
            const binding = makeBinding(nextId, ctx.provider.id, profile);
            const m1 = makeMember(nextId);
            const m2 = makeMember(nextId);

            const h1 = await ctx.provider.acquire({
                binding, member: m1, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal,
            });
            const h2 = await ctx.provider.acquire({
                binding, member: m2, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal,
            });
            assert.equal(h1.kind, "managed");
            assert.equal(h2.kind, "managed");

            // Large output exceeding caps.inlineMaxBytes returns bounded preview + channel-scoped outputHandle.
            const bigBytes = ctx.caps.inlineMaxBytes * 4;
            const bigSpec = ctx.tools.largeOutput(bigBytes, "Z");
            const bigRes = await h1.sandbox.invoke(
                makeManagedCall(h1, m1, binding.allocationId, bigSpec, { callId: "call-big" }),
                signal,
            );
            const outputHandle = bigRes.outputHandle;
            assert.ok(typeof outputHandle === "string" && outputHandle.length > 0);
            assert.ok(bigSpec.readPreview(bigRes.result).length <= ctx.caps.inlineMaxBytes);

            const splitAt = Math.floor(bigBytes / 2);
            const chunk1 = await h1.sandbox.readOutput(outputHandle, 0, splitAt, signal);
            const chunk2 = await h1.sandbox.readOutput(outputHandle, splitAt, bigBytes, signal);
            assert.equal(Buffer.concat([Buffer.from(chunk1), Buffer.from(chunk2)]).toString("utf8"), "Z".repeat(bigBytes));

            await assert.rejects(
                () => h2.sandbox.readOutput(outputHandle, 0, 64, signal),
                expectProviderError(isProv, "OUTPUT_EXPIRED"),
            );
            await assert.rejects(
                () => h1.sandbox.readOutput("non-existent-handle", 0, 64, signal),
                expectProviderError(isProv, "OUTPUT_EXPIRED"),
            );

            // Fill per-channel concurrency cap and verify SANDBOX_BUSY before start.
            const cap = ctx.caps.maxConcurrentPerChannel;
            const runningCalls: Array<{ call: ToolsSandboxManagedCall; promise: Promise<unknown>; tag: string }> = [];
            for (let i = 0; i < cap; i += 1) {
                const tag = nextId("busy");
                const call = makeManagedCall(h1, m1, binding.allocationId, ctx.tools.blockingJob(tag), {
                    callId: `slow-${i}`,
                });
                runningCalls.push({ call, promise: h1.sandbox.invoke(call, signal), tag });
            }
            assert.equal(
                await waitForCondition(async () => {
                    for (const item of runningCalls) {
                        if (!(await ctx.observe.jobStarted(item.tag))) return false;
                    }
                    return true;
                }, waitMs, pollIntervalMs),
                true,
                "blocking jobs must start before testing SANDBOX_BUSY",
            );

            const overflowSpec = ctx.tools.countedWrite("overflow");
            await assert.rejects(
                () => h1.sandbox.invoke(
                    makeManagedCall(h1, m1, binding.allocationId, overflowSpec, { callId: "slow-overflow" }),
                    signal,
                ),
                expectProviderError(isProv, "SANDBOX_BUSY"),
            );
            assert.deepEqual(await h1.sandbox.lookup(runningCalls[0].call.ref, signal), { status: "running" });

            for (const item of runningCalls) {
                await h1.sandbox.cancel(item.call.ref, signal);
            }
            await Promise.allSettled(runningCalls.map((item) => item.promise));

            // AbortSignal on managed invoke rejects promptly without corrupting the channel.
            const abortAc = new AbortController();
            const abortTag = nextId("abort");
            const abortCall = makeManagedCall(h1, m1, binding.allocationId, ctx.tools.blockingJob(abortTag), {
                callId: "call-abort-1",
            });
            const abortedPromise = h1.sandbox.invoke(abortCall, abortAc.signal);
            assert.equal(await waitForCondition(() => ctx.observe.jobStarted(abortTag), waitMs, pollIntervalMs), true);
            abortAc.abort();
            await assert.rejects(
                () => abortedPromise,
                (err: unknown) => err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message)),
            );
            await h1.sandbox.cancel(abortCall.ref, signal);

            await ctx.provider.stop({ binding });
        });

        it("supervises full job trees (leader-exits, detached descendants when advertised), enforces release retry proof (B4) and closure, and preserves named sandbox after last member", async (t) => {
            const ctx = await createManaged();
            t.after(() => ctx.cleanup?.());
            validateContractSuiteContext("managed", ctx);
            const nextId = createIdGenerator(ctx.ids);
            const isProv = ctx.isProviderError ?? isToolsSandboxProviderError;
            const signal = new AbortController().signal;

            const profiles = await ctx.provider.listProfiles();
            const [profile] = profiles;
            const binding = makeBinding(nextId, ctx.provider.id, profile);
            const s1 = nextId("sess");
            const l1 = nextId("life");
            const m1Agent = makeMember(nextId, { sessionId: s1, lifetimeId: l1, role: "agent", leaseEpoch: 1 });
            const m1Control = makeMember(nextId, { sessionId: s1, lifetimeId: l1, role: "control", leaseEpoch: 1 });
            const m2Agent = makeMember(nextId);
            const mNever = makeMember(nextId);

            // Session release before any acquire permanently closes that lifetime.
            await ctx.provider.releaseSession({
                binding,
                member: { sessionId: mNever.sessionId, lifetimeId: mNever.lifetimeId },
            });

            const h1Agent = await ctx.provider.acquire({
                binding, member: m1Agent, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal,
            });
            const h1Control = await ctx.provider.acquire({
                binding, member: m1Control, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal,
            });
            const h2Agent = await ctx.provider.acquire({
                binding, member: m2Agent, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal,
            });
            assert.equal(h1Agent.kind, "managed");
            assert.equal(h1Control.kind, "managed");
            assert.equal(h2Agent.kind, "managed");

            await assert.rejects(
                () => ctx.provider.acquire({
                    binding, member: mNever, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal,
                }),
                expectProviderError(isProv, "STALE_EPOCH"),
            );

            // Leader exits while a same-group descendant stays alive -> jobTreeState MUST stay "running" until cancel.
            const leaderExitTag = nextId("leader-exit");
            const leaderExitCall = makeManagedCall(
                h1Agent, m1Agent, binding.allocationId, ctx.tools.leaderExitsWithLiveDescendant(leaderExitTag),
                { callId: "call-leader-exit-1" },
            );
            const leaderExitRes = await h1Agent.sandbox.invoke(leaderExitCall, signal);
            assert.equal(leaderExitRes.jobTreeState, "running", "live descendant after leader exit must report running");
            assert.equal(await waitForCondition(() => ctx.observe.jobTreeAlive(leaderExitTag), waitMs, pollIntervalMs), true);
            const lookupWhileAlive = await h1Agent.sandbox.lookup(leaderExitCall.ref, signal);
            assert.equal(lookupWhileAlive.status, "completed");
            assert.equal(lookupWhileAlive.outcome.jobTreeState, "running");

            await h1Agent.sandbox.cancel(leaderExitCall.ref, signal);
            assert.equal(
                await waitForCondition(async () => !(await ctx.observe.jobTreeAlive(leaderExitTag)), waitMs, pollIntervalMs),
                true,
                "descendant must exit after cancel",
            );
            const lookupAfterCancel = await h1Agent.sandbox.lookup(leaderExitCall.ref, signal);
            assert.equal(lookupAfterCancel.status, "completed");
            assert.equal(lookupAfterCancel.outcome.jobTreeState, "exited");

            // When any profile advertises background execution, require detachedDescendant and prove supervision!
            const bgProfile = profiles.find((p) => p.supportsBackground);
            if (bgProfile) {
                const detachedAdapter = ctx.tools.detachedDescendant;
                assert.equal(
                    typeof detachedAdapter,
                    "function",
                    `profile "${bgProfile.profileId}" advertises supportsBackground:true but missing required capability: ctx.tools.detachedDescendant`,
                );
                if (typeof detachedAdapter !== "function") throw new Error("unreachable");
                const bgBinding = bgProfile.profileId === profile.profileId
                    ? binding
                    : makeBinding(nextId, ctx.provider.id, bgProfile);
                const bgMember = bgProfile.profileId === profile.profileId ? m1Agent : makeMember(nextId);
                const bgHandle = bgProfile.profileId === profile.profileId
                    ? h1Agent
                    : await ctx.provider.acquire({
                        binding: bgBinding, member: bgMember, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal,
                    });
                assert.equal(bgHandle.kind, "managed");
                const detachedTag = nextId("detached");
                const detachedCall = makeManagedCall(
                    bgHandle, bgMember, bgBinding.allocationId, detachedAdapter(detachedTag),
                    { callId: "call-detached-descendant" },
                );
                const detachedRes = await bgHandle.sandbox.invoke(detachedCall, signal);
                assert.equal(detachedRes.jobTreeState, "running", "detached descendant must report jobTreeState: running");
                assert.equal(await waitForCondition(() => ctx.observe.jobTreeAlive(detachedTag), waitMs, pollIntervalMs), true);
                await bgHandle.sandbox.cancel(detachedCall.ref, signal);
                assert.equal(
                    await waitForCondition(async () => !(await ctx.observe.jobTreeAlive(detachedTag)), waitMs, pollIntervalMs),
                    true,
                    "detached descendant must exit on cancel",
                );
                const detachedLookup = await bgHandle.sandbox.lookup(detachedCall.ref, signal);
                assert.equal(detachedLookup.status, "completed");
                assert.equal(detachedLookup.outcome.jobTreeState, "exited");
                if (bgBinding !== binding) {
                    await ctx.provider.stop({ binding: bgBinding });
                }
            }

            // Start jobs on m1Control and m2Agent, then release scope:"session" for m1 only.
            const m1CtrlTag = nextId("m1-ctrl");
            const m2JobTag = nextId("m2-job");
            const m1CtrlCall = makeManagedCall(
                h1Control, m1Control, binding.allocationId, ctx.tools.leaderExitsWithLiveDescendant(m1CtrlTag),
                { callId: "call-m1-ctrl" },
            );
            const m2JobCall = makeManagedCall(
                h2Agent, m2Agent, binding.allocationId, ctx.tools.leaderExitsWithLiveDescendant(m2JobTag),
                { callId: "call-m2-job" },
            );
            await h1Control.sandbox.invoke(m1CtrlCall, signal);
            await h2Agent.sandbox.invoke(m2JobCall, signal);
            assert.equal(
                await waitForCondition(
                    async () => (await ctx.observe.jobTreeAlive(m1CtrlTag)) && (await ctx.observe.jobTreeAlive(m2JobTag)),
                    waitMs, pollIntervalMs,
                ),
                true,
            );

            await ctx.provider.releaseSession({ binding, member: { sessionId: m1Agent.sessionId, lifetimeId: m1Agent.lifetimeId } });
            await ctx.provider.releaseSession({ binding, member: { sessionId: m1Agent.sessionId, lifetimeId: m1Agent.lifetimeId } });

            assert.equal(
                await waitForCondition(async () => !(await ctx.observe.jobTreeAlive(m1CtrlTag)), waitMs, pollIntervalMs),
                true,
                "m1 control descendants must stop on session release",
            );
            assert.equal(await ctx.observe.jobTreeAlive(m2JobTag), true, "m2 descendants must survive m1 session release");

            // Old handle fails after session release, and re-acquiring the released lifetime is permanently refused.
            await assert.rejects(
                () => h1Agent.sandbox.invoke(
                    makeManagedCall(h1Agent, m1Agent, binding.allocationId, ctx.tools.echo({ late: true }), { callId: "call-late-1" }),
                    signal,
                ),
                expectProviderError(isProv, "STALE_EPOCH"),
            );
            await assert.rejects(
                () => ctx.provider.acquire({
                    binding, member: m1Agent, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal,
                }),
                expectProviderError(isProv, "STALE_EPOCH"),
            );

            // Named sandbox outlives its last member — release m2, then a fresh member m4 joins the same allocation!
            await ctx.workspace.writeFromControl("survived.txt", "31\n");
            await ctx.provider.releaseSession({ binding, member: { sessionId: m2Agent.sessionId, lifetimeId: m2Agent.lifetimeId } });
            assert.equal(
                await waitForCondition(async () => !(await ctx.observe.jobTreeAlive(m2JobTag)), waitMs, pollIntervalMs),
                true,
            );
            const m4Agent = makeMember(nextId);
            const h4Agent = await ctx.provider.acquire({
                binding, member: m4Agent, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal,
            });
            assert.equal(h4Agent.kind, "managed");
            assert.equal(h4Agent.startId, h2Agent.startId, "named sandbox allocation must outlive its last member");
            const readSurvivedSpec = ctx.tools.readWorkspaceFile("survived.txt");
            const readSurvived = await h4Agent.sandbox.invoke(
                makeManagedCall(h4Agent, m4Agent, binding.allocationId, readSurvivedSpec, { callId: "call-m4-read" }),
                signal,
            );
            assert.equal(readSurvivedSpec.readContent(readSurvived.result), "31\n");

            // Unproven stop must throw RELEASE_UNCONFIRMED on #1 AND retry #2 while job lives,
            // confirming only after termination is proven.
            const retryTag = nextId("retry-release");
            const retryJobCall = makeManagedCall(
                h4Agent, m4Agent, binding.allocationId, ctx.tools.leaderExitsWithLiveDescendant(retryTag),
                { callId: "call-retry-release" },
            );
            await h4Agent.sandbox.invoke(retryJobCall, signal);
            assert.equal(await waitForCondition(() => ctx.observe.jobTreeAlive(retryTag), waitMs, pollIntervalMs), true);

            const unblockTermination = await ctx.faults.blockTermination(binding.allocationId);
            try {
                await assert.rejects(
                    () => ctx.provider.stop({ binding }),
                    expectProviderError(isProv, "RELEASE_UNCONFIRMED"),
                    "first unproven stop must reject RELEASE_UNCONFIRMED",
                );
                await assert.rejects(
                    () => ctx.provider.stop({ binding }),
                    expectProviderError(isProv, "RELEASE_UNCONFIRMED"),
                    "retry of unproven stop must still reject RELEASE_UNCONFIRMED while job lives",
                );
                assert.equal(await ctx.observe.jobTreeAlive(retryTag), true, "job must still be observable while release is unconfirmed");
            } finally {
                await unblockTermination();
            }

            // Now termination can be proven: release confirms, job is dead, duplicate release is idempotent, and allocationId is permanently closed.
            await ctx.provider.stop({ binding });
            assert.equal(
                await waitForCondition(async () => !(await ctx.observe.jobTreeAlive(retryTag)), waitMs, pollIntervalMs),
                true,
                "job tree must be exited once the stop confirms",
            );
            await ctx.provider.stop({ binding });
            await assert.rejects(
                () => ctx.provider.acquire({
                    binding, member: m4Agent, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal,
                }),
                expectProviderError(isProv, "ALLOCATION_LOST"),
            );

            // A stop before creation permanently closes allocationId.
            const neverStarted = makeBinding(nextId, ctx.provider.id, profile);
            await ctx.provider.stop({ binding: neverStarted });
            await assert.rejects(
                () => ctx.provider.acquire({
                    binding: neverStarted, member: m4Agent, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal,
                }),
                expectProviderError(isProv, "ALLOCATION_LOST"),
            );
        });

        it("allows re-acquiring the same sandboxId with a new allocationId after a stop", async (t) => {
            const ctx = await createManaged();
            t.after(() => ctx.cleanup?.());
            validateContractSuiteContext("managed", ctx);
            const nextId = createIdGenerator(ctx.ids);
            const isProv = ctx.isProviderError ?? isToolsSandboxProviderError;
            const signal = new AbortController().signal;

            const [profile] = await ctx.provider.listProfiles();
            const bindingA = makeBinding(nextId, ctx.provider.id, profile);
            const memberV1 = makeMember(nextId, { leaseEpoch: 1 });

            await ctx.workspace.writeFromControl("reacquire-check.txt", "before-stop\n");
            const hA = await ctx.provider.acquire({
                binding: bindingA,
                member: memberV1,
                workspace: ctx.workspace.descriptor,
                catalog: ctx.catalog,
                signal,
            });
            assert.equal(hA.kind, "managed");

            const readSpec = ctx.tools.readWorkspaceFile("reacquire-check.txt");
            const resA = await hA.sandbox.invoke(
                makeManagedCall(hA, memberV1, bindingA.allocationId, readSpec, { callId: "call-before-stop" }),
                signal,
            );
            assert.equal(readSpec.readContent(resA.result), "before-stop\n");

            // Stop the compute of allocation A.
            await ctx.provider.stop({ binding: bindingA });

            // Old allocation A stays permanently closed.
            await assert.rejects(
                () => ctx.provider.acquire({
                    binding: bindingA,
                    member: memberV1,
                    workspace: ctx.workspace.descriptor,
                    catalog: ctx.catalog,
                    signal,
                }),
                expectProviderError(isProv, "ALLOCATION_LOST"),
            );

            // Re-acquire the EXACT SAME sandboxId with a fresh allocationId B and bumped epoch.
            const bindingB: ToolsSandboxBinding = {
                ...bindingA,
                allocationId: nextId("alloc"),
            };
            const memberV2: ToolsSandboxMember = {
                ...memberV1,
                leaseEpoch: memberV1.leaseEpoch + 1,
            };
            const hB = await ctx.provider.acquire({
                binding: bindingB,
                member: memberV2,
                workspace: ctx.workspace.descriptor,
                catalog: ctx.catalog,
                signal,
            });
            assert.equal(hB.kind, "managed");
            assert.notEqual(bindingB.allocationId, bindingA.allocationId);

            // Same mounted workspace folders remain accessible on allocation B.
            const resB = await hB.sandbox.invoke(
                makeManagedCall(hB, memberV2, bindingB.allocationId, readSpec, { callId: "call-after-restart" }),
                signal,
            );
            assert.equal(readSpec.readContent(resB.result), "before-stop\n");

            await ctx.provider.stop({ binding: bindingB });
        });

        it("accepts the end of a sandbox more than once, also of one that it does not know, and leaves the others alone, as a sweep does", async (t) => {
            const ctx = await createManaged();
            t.after(() => ctx.cleanup?.());
            validateContractSuiteContext("managed", ctx);
            const nextId = createIdGenerator(ctx.ids);
            const signal = new AbortController().signal;
            const [profile] = await ctx.provider.listProfiles();
            const start = async () => {
                const binding = makeBinding(nextId, ctx.provider.id, profile);
                const member = makeMember(nextId);
                const handle = await ctx.provider.acquire({ binding, member, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal });
                assert.equal(handle.kind, "managed");
                const { allocationId: _allocationId, ...sandbox } = binding;
                return { binding, member, handle, sandbox };
            };
            const over = await start();
            const other = await start();
            await ctx.provider.stop({ binding: over.binding });
            await ctx.provider.release({ sandbox: over.sandbox });
            await ctx.provider.release({ sandbox: over.sandbox });
            await ctx.provider.release({ sandbox: { ...over.sandbox, sandboxId: nextId("never-started") } });
            if (ctx.provider.sweep) {
                await ctx.provider.sweep({ signal });
                await ctx.provider.sweep({ signal });
            }
            const write = ctx.tools.countedWrite("still-here");
            const call = makeManagedCall(other.handle, other.member, other.binding.allocationId, write, { callId: "call-after-other-ended" });
            assert.equal(write.readCount((await other.handle.sandbox.invoke(call, signal)).result), 1);
            await ctx.provider.stop({ binding: other.binding });
        });

        it("surfaces START_CHANGED on executor restart and ALLOCATION_LOST on confirmed loss", async (t) => {
            const ctx = await createManaged();
            t.after(() => ctx.cleanup?.());
            validateContractSuiteContext("managed", ctx);
            const nextId = createIdGenerator(ctx.ids);
            const isProv = ctx.isProviderError ?? isToolsSandboxProviderError;
            const signal = new AbortController().signal;

            const [profile] = await ctx.provider.listProfiles();
            const binding = makeBinding(nextId, ctx.provider.id, profile);
            const member = makeMember(nextId);

            const h1 = await ctx.provider.acquire({
                binding, member, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal,
            });
            assert.equal(h1.kind, "managed");

            const oldCall = makeManagedCall(h1, member, binding.allocationId, ctx.tools.echo({ v: 1 }), {
                callId: "call-before-restart",
            });
            await h1.sandbox.invoke(oldCall, signal);

            await ctx.faults.restartExecutor(binding.allocationId);
            await assert.rejects(
                () => h1.sandbox.invoke(
                    makeManagedCall(h1, member, binding.allocationId, ctx.tools.echo({ v: 2 }), { callId: "call-stale-start" }),
                    signal,
                ),
                expectProviderError(isProv, "START_CHANGED"),
            );

            const h2 = await ctx.provider.acquire({
                binding, member, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal,
            });
            assert.equal(h2.kind, "managed");
            assert.notEqual(h2.startId, h1.startId);
            const oldLookup = await h2.sandbox.lookup(oldCall.ref, signal);
            assert.equal(oldLookup.status, "unknown");

            await ctx.faults.loseAllocation(binding.allocationId);
            await assert.rejects(
                () => ctx.provider.acquire({
                    binding, member, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal,
                }),
                expectProviderError(isProv, "ALLOCATION_LOST"),
            );
        });

        it("D8c-M2: executor restart during an in-flight invoke must NOT answer START_CHANGED (START_CHANGED is pre-entry refusal only)", async (t) => {
            const ctx = await createManaged();
            t.after(() => ctx.cleanup?.());
            validateContractSuiteContext("managed", ctx);
            const nextId = createIdGenerator(ctx.ids);
            const isProv = ctx.isProviderError ?? isToolsSandboxProviderError;
            const waitMs = 10_000;
            const pollIntervalMs = 50;
            const signal = new AbortController().signal;

            const [profile] = await ctx.provider.listProfiles();
            const binding = makeBinding(nextId, ctx.provider.id, profile);
            const member = makeMember(nextId);

            const h1 = await ctx.provider.acquire({
                binding, member, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, signal,
            });
            assert.equal(h1.kind, "managed");

            const jobTag = nextId("inflight-restart");
            const blockCall = makeManagedCall(
                h1,
                member,
                binding.allocationId,
                ctx.tools.blockingJob(jobTag),
                { callId: nextId("call-inflight-restart") },
            );
            const inFlightPromise = h1.sandbox.invoke(blockCall, signal);
            inFlightPromise.catch(() => {});
            assert.equal(
                await waitForCondition(() => ctx.observe.jobStarted(jobTag), waitMs, pollIntervalMs),
                true,
                "in-flight call must have entered execution before restarting executor",
            );

            await ctx.faults.restartExecutor(binding.allocationId);
            let inFlightErr: unknown = null;
            try {
                await inFlightPromise;
            } catch (err) {
                inFlightErr = err;
            }
            if (inFlightErr !== null) {
                const errCode = (inFlightErr as { code?: unknown })?.code;
                assert.equal(
                    errCode,
                    "PROVIDER_UNAVAILABLE",
                    "D8c-M2 / D9-m2 contract rule: an executor restart during an in-flight invoke must complete or reject with PROVIDER_UNAVAILABLE (never START_CHANGED or ALLOCATION_LOST)",
                );
            }

            // A subsequent new invoke sent on stale handle h1 (before entry on the restarted executor) MUST answer START_CHANGED.
            await assert.rejects(
                () => h1.sandbox.invoke(
                    makeManagedCall(h1, member, binding.allocationId, ctx.tools.echo({ v: 3 }), { callId: nextId("call-post-restart-stale") }),
                    signal,
                ),
                expectProviderError(isProv, "START_CHANGED"),
            );
        });

        it("Job 9f + D9f-m1: after an invoke refused with START_CHANGED, the next acquire with intent invoke at the SAME leaseEpoch (and at epoch + 1) returns a different startId and a call on it runs", async (t) => {
            const ctx = await createManaged();
            t.after(() => ctx.cleanup?.());
            validateContractSuiteContext("managed", ctx);
            const nextId = createIdGenerator(ctx.ids);
            const isProv = ctx.isProviderError ?? isToolsSandboxProviderError;
            const signal = new AbortController().signal;

            const [profile] = await ctx.provider.listProfiles();
            const binding = makeBinding(nextId, ctx.provider.id, profile);
            const member = makeMember(nextId);

            const h1 = await ctx.provider.acquire({
                binding, member, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, intent: "invoke", signal,
            });
            assert.equal(h1.kind, "managed");

            await ctx.faults.restartExecutor(binding.allocationId);

            await assert.rejects(
                () => h1.sandbox.invoke(
                    makeManagedCall(h1, member, binding.allocationId, ctx.tools.echo({ v: 10 }), { callId: nextId("call-sc-stale") }),
                    signal,
                ),
                expectProviderError(isProv, "START_CHANGED"),
            );

            // Dispatcher re-acquires at the SAME leaseEpoch after draining a START_CHANGED handle.
            const h2SameEpoch = await ctx.provider.acquire({
                binding, member, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, intent: "invoke", signal,
            });
            assert.equal(h2SameEpoch.kind, "managed");
            assert.notEqual(
                h2SameEpoch.startId,
                h1.startId,
                "next acquire with intent invoke at the SAME leaseEpoch after START_CHANGED must return a different startId",
            );
            const ranSame = await h2SameEpoch.sandbox.invoke(
                makeManagedCall(h2SameEpoch, member, binding.allocationId, ctx.tools.echo({ v: 11 }), { callId: nextId("call-sc-fresh-same") }),
                signal,
            );
            assert.equal(ranSame.exitCode, 0);

            // Also verify re-acquire at leaseEpoch + 1 works cleanly and runs.
            const nextMember: ToolsSandboxMember = { ...member, leaseEpoch: member.leaseEpoch + 1 };
            const h3NextEpoch = await ctx.provider.acquire({
                binding, member: nextMember, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, intent: "invoke", signal,
            });
            assert.equal(h3NextEpoch.kind, "managed");
            assert.notEqual(
                h3NextEpoch.startId,
                h1.startId,
                "next acquire with intent invoke at epoch + 1 after START_CHANGED must return a different startId",
            );
            const ranNext = await h3NextEpoch.sandbox.invoke(
                makeManagedCall(h3NextEpoch, nextMember, binding.allocationId, ctx.tools.echo({ v: 12 }), { callId: nextId("call-sc-fresh-next") }),
                signal,
            );
            assert.equal(ranNext.exitCode, 0);
        });

        it("Job 9g (Part 3c): already-aborted signals perform zero side effects and aborts during acquire/invoke/lookup settle promptly with zero uncaughtException or unhandledRejection", async (t) => {
            const ctx = await createManaged();
            t.after(() => ctx.cleanup?.());
            validateContractSuiteContext("managed", ctx);
            const nextId = createIdGenerator(ctx.ids);
            const liveSignal = new AbortController().signal;
            const abortedSignal = AbortSignal.abort(new Error("already aborted"));
            const settleBoundMs = 5_000;

            const unhandled: unknown[] = [];
            const onUncaught = (err: unknown) => { unhandled.push(err); };
            const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
            process.on("uncaughtException", onUncaught);
            process.on("unhandledRejection", onUnhandled);

            const settlePromptly = async <T>(label: string, p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> => {
                p.catch(() => {});
                let timer: ReturnType<typeof setTimeout> | undefined;
                const timeout = new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${settleBoundMs} ms`)), settleBoundMs);
                });
                try {
                    const value = await Promise.race([p, timeout]);
                    return { ok: true, value };
                } catch (error) {
                    if (error instanceof Error && error.message.includes("did not settle within")) throw error;
                    return { ok: false, error };
                } finally {
                    if (timer) clearTimeout(timer);
                }
            };

            try {
                const [profile] = await ctx.provider.listProfiles();
                const abortedBinding = makeBinding(nextId, ctx.provider.id, profile);
                const member = makeMember(nextId);

                // 1. Already-aborted acquire: settles promptly (rejects) with zero side effect (no allocation started).
                const abortedAcq = await settlePromptly(
                    "already-aborted acquire",
                    ctx.provider.acquire({
                        binding: abortedBinding,
                        member,
                        workspace: ctx.workspace.descriptor,
                        catalog: ctx.catalog,
                        intent: "invoke",
                        signal: abortedSignal,
                    }),
                );
                assert.equal(abortedAcq.ok, false, "already-aborted acquire must reject");

                // 2. Acquire a real handle, then call invoke, lookup, cancel, readOutput with an already-aborted signal.
                const binding = makeBinding(nextId, ctx.provider.id, profile);
                const h1 = await ctx.provider.acquire({
                    binding, member, workspace: ctx.workspace.descriptor, catalog: ctx.catalog, intent: "invoke", signal: liveSignal,
                });
                assert.equal(h1.kind, "managed");

                const noSideEffectTag = nextId("aborted-no-side-effect");
                const abortedWriteCall = makeManagedCall(
                    h1,
                    member,
                    binding.allocationId,
                    ctx.tools.blockingJob(noSideEffectTag),
                    { callId: nextId("call-aborted-invoke") },
                );
                const invRes = await settlePromptly(
                    "already-aborted invoke",
                    h1.sandbox.invoke(abortedWriteCall, abortedSignal),
                );
                assert.equal(invRes.ok, false, "already-aborted invoke must reject");
                assert.equal(
                    await ctx.observe.jobStarted(noSideEffectTag),
                    false,
                    "already-aborted invoke must perform NO side effect",
                );
                const probeLookup = await h1.sandbox.lookup(abortedWriteCall.ref, liveSignal);
                assert.equal(probeLookup.status, "notStarted", "already-aborted invoke must remain notStarted");

                const abortedLookup = await settlePromptly(
                    "already-aborted lookup",
                    h1.sandbox.lookup(abortedWriteCall.ref, abortedSignal),
                );
                assert.equal(abortedLookup.ok, false, "already-aborted lookup must reject");

                const abortedCancel = await settlePromptly(
                    "already-aborted cancel",
                    h1.sandbox.cancel(abortedWriteCall.ref, abortedSignal),
                );
                assert.equal(abortedCancel.ok, false, "already-aborted cancel must reject");

                const abortedRead = await settlePromptly(
                    "already-aborted readOutput",
                    h1.sandbox.readOutput("handle-aborted", 0, 256, abortedSignal),
                );
                assert.equal(abortedRead.ok, false, "already-aborted readOutput must reject");

                // 3. Abort DURING acquire, invoke, and lookup -> each settles promptly with zero unhandled errors.
                const acAcq = new AbortController();
                const midAcqBinding = makeBinding(nextId, ctx.provider.id, profile);
                const midAcqP = ctx.provider.acquire({
                    binding: midAcqBinding,
                    member,
                    workspace: ctx.workspace.descriptor,
                    catalog: ctx.catalog,
                    intent: "invoke",
                    signal: acAcq.signal,
                });
                acAcq.abort(new Error("abort during acquire"));
                await settlePromptly("abort-during acquire", midAcqP);

                const acInv = new AbortController();
                const midTag = nextId("abort-mid-invoke");
                const midCall = makeManagedCall(
                    h1,
                    member,
                    binding.allocationId,
                    ctx.tools.blockingJob(midTag),
                    { callId: nextId("call-abort-mid-invoke") },
                );
                const midInvP = h1.sandbox.invoke(midCall, acInv.signal);
                midInvP.catch(() => {});
                await waitForCondition(() => ctx.observe.jobStarted(midTag), 5_000, 25);
                acInv.abort(new Error("abort during invoke"));
                await settlePromptly("abort-during invoke", midInvP);

                const acLkp = new AbortController();
                const midLkpP = h1.sandbox.lookup(midCall.ref, acLkp.signal);
                acLkp.abort(new Error("abort during lookup"));
                await settlePromptly("abort-during lookup", midLkpP);

                // Allow microtasks/timers one tick to surface any stray unhandled error.
                await new Promise((r) => setTimeout(r, 25));
                assert.deepEqual(
                    unhandled,
                    [],
                    `provider must never raise uncaughtException or unhandledRejection on abort (got ${unhandled.length})`,
                );
            } finally {
                process.off("uncaughtException", onUncaught);
                process.off("unhandledRejection", onUnhandled);
            }
        });
    });
}
