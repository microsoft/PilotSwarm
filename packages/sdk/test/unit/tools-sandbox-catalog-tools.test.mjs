/**
 * Unit tests for ToolsSandbox catalog.tools contract:
 *  1. validateToolsSandboxCatalog validates optional tools, normalizes parameters -> inputSchema,
 *     checks digest equality, rejects invalid/duplicate/non-canonical/mismatched tools, and freezes output.
 *  2. buildToolsSandboxRoutingTable exposes sorted managedCatalogTools matching catalogDigest for
 *     managed bindings and [] for Worker (null).
 *  3. ToolsSandboxDispatcher forwards catalog.tools unchanged to provider.acquire and refuses
 *     handle.catalogDigest mismatch.
 *  4. SupervisedProcessToolsSandboxProvider accepts consistent catalog.tools, refuses unsupported
 *     tools with CATALOG_MISMATCH naming them, refuses inconsistent tools/digest with INVALID_INPUT,
 *     and allows catalog re-acquire on an advanced leaseEpoch.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    ToolsSandboxDispatcher,
    ToolsSandboxProviderRegistry,
    buildToolsSandboxCatalogRef,
    buildToolsSandboxRoutingTable,
    computeToolsSandboxCatalogDigest,
    isToolsSandboxError,
    isToolsSandboxProviderError,
    validateToolsSandboxCatalog,
} from "../../dist/index.js";
import { InMemoryManagedToolCallJournalStore, InMemoryToolsSandboxWriterLeaseStore, createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";
import { CALL_DID_NOT_START, CALL_MAY_STILL_RUN } from "../../dist/tools-sandbox-call-end.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";

test("validateToolsSandboxCatalog validates optional tools, normalizes parameters, enforces digest equality, and freezes output", () => {
    // Backward compatibility: omitting tools remains valid and returns a frozen { ref, digest }.
    const bare = validateToolsSandboxCatalog({ ref: "p17:r1:v1", digest: "sha256-bare" });
    assert.deepEqual(bare, { ref: "p17:r1:v1", digest: "sha256-bare" });
    assert.equal("tools" in bare, false);
    assert.equal(Object.isFrozen(bare), true);

    // Valid tools with unsorted input, parameters alias, and undefined optional schema fields -> normalized, sorted, frozen.
    const rawTools = [
        { name: "view", parameters: { type: "object", properties: { path: { type: "string", description: undefined } } } },
        { name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
    ];
    const digest = computeToolsSandboxCatalogDigest(rawTools);
    const validated = validateToolsSandboxCatalog({
        ref: buildToolsSandboxCatalogRef("p17", "r1", "v1"),
        digest,
        tools: rawTools,
    });
    assert.equal(Object.isFrozen(validated), true);
    assert.equal(Array.isArray(validated.tools), true);
    assert.equal(Object.isFrozen(validated.tools), true);
    assert.deepEqual(validated.tools.map((t) => t.name), ["bash", "view"]);
    assert.deepEqual(validated.tools[1].inputSchema, { type: "object", properties: { path: { type: "string" } } });
    assert.equal(Object.isFrozen(validated.tools[0]), true);
    assert.equal(Object.isFrozen(validated.tools[0].inputSchema), true);

    // Inconsistent digest vs tools -> INVALID_INPUT.
    assert.throws(
        () => validateToolsSandboxCatalog({ ref: "p17:r1:v1", digest: "0".repeat(64), tools: rawTools }),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );

    // Duplicate tool names -> INVALID_INPUT.
    const dupTools = [
        { name: "bash", inputSchema: { type: "object" } },
        { name: "bash", inputSchema: { type: "object" } },
    ];
    assert.throws(
        () => validateToolsSandboxCatalog({
            ref: "p17:r1:v1",
            digest: computeToolsSandboxCatalogDigest(dupTools),
            tools: dupTools,
        }),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );

    // Invalid tool identifier name -> INVALID_INPUT.
    const badNameTools = [{ name: "bad@tool!", inputSchema: { type: "object" } }];
    assert.throws(
        () => validateToolsSandboxCatalog({
            ref: "p17:r1:v1",
            digest: computeToolsSandboxCatalogDigest(badNameTools),
            tools: badNameTools,
        }),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );

    // Non-array tools -> INVALID_INPUT.
    assert.throws(
        () => validateToolsSandboxCatalog({ ref: "p17:r1:v1", digest, tools: "not-an-array" }),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );

    // Non-serializable schema (e.g. NaN / function) -> INVALID_INPUT.
    assert.throws(
        () => validateToolsSandboxCatalog({
            ref: "p17:r1:v1",
            digest: "a".repeat(64),
            tools: [{ name: "bash", inputSchema: { bad: Number.NaN } }],
        }),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );
});

test("buildToolsSandboxRoutingTable exposes sorted managedCatalogTools matching catalogDigest and empty [] for Worker (null)", () => {
    const nullTable = buildToolsSandboxRoutingTable({
        binding: { kind: "null" },
        workerBuiltInNames: ["bash"],
        registeredTools: [],
        systemToolNames: [],
        mcpServers: {},
        grants: { allowedTools: null },
        executorCapabilities: null,
    });
    assert.equal(nullTable.mode, "direct");
    assert.deepEqual(nullTable.managedCatalogTools, []);
    assert.equal(nullTable.catalogDigest, "");

    const managedTable = buildToolsSandboxRoutingTable({
        binding: {
            kind: "dedicated",
            sandboxId: "sbx-1",
            providerId: "prov-1",
            profileId: "p17",
            profileRevision: "r1",
            ownerId: "entra:ana",
            lifetime: "dedicated",
            membershipState: "active",
        },
        workerBuiltInNames: ["view", "bash", "edit"],
        registeredTools: [],
        systemToolNames: ["store_fact"],
        mcpServers: {},
        grants: { allowedTools: null, excludedTools: new Set(["edit"]) },
        executorCapabilities: {
            tools: ["bash", "view", "edit"],
            builtInTools: [
                { name: "view", parameters: { type: "object", properties: { path: { type: "string", opt: undefined } } } },
                { name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
                { name: "edit", inputSchema: { type: "object" } },
            ],
            mcpServers: [],
            supportsScripts: false,
        },
    });
    assert.equal(managedTable.mode, "managed");
    assert.deepEqual(managedTable.managedCatalogTools.map((t) => t.name), ["bash", "view"]);
    assert.deepEqual(managedTable.managedCatalogTools[1].inputSchema, {
        type: "object",
        properties: { path: { type: "string" } },
    });
    assert.equal(
        computeToolsSandboxCatalogDigest(managedTable.managedCatalogTools),
        managedTable.catalogDigest,
    );
});

test("ToolsSandboxDispatcher forwards catalog.tools unchanged to provider.acquire and refuses handle.catalogDigest mismatch", async () => {
    const tools = [
        { name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
        { name: "view", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
    ];
    const digest = computeToolsSandboxCatalogDigest(tools);
    const catalog = { ref: "p17:r1:v1", digest, tools };

    const seenCatalogs = [];
    let returnBadDigest = false;
    const provider = {
        id: "probe-prov",
        async listProfiles() {
            return [{
                profileId: "p17",
                revision: "r1",
                label: "Probe",
                accessSummary: "Probe",
                modes: ["dedicated"],
                available: true,
                programs: ["bash"],
                supportsBackground: false,
            }];
        },
        async acquire(req) {
            seenCatalogs.push(req.catalog);
            return {
                kind: "managed",
                startId: "start-1",
                workspaceRevision: null,
                catalogDigest: returnBadDigest ? "wrong-digest" : req.catalog.digest,
                sandbox: {
                    invoke: async (call) => ({
                        callId: call.callId,
                        ref: call.ref,
                        result: { ok: true },
                        exitCode: 0,
                        jobTreeState: "exited",
                    }),
                    lookup: async () => ({ status: "notStarted" }),
                    cancel: async () => {},
                    readOutput: async () => new Uint8Array(),
                },
            };
        },
        async releaseSession() {}, async stop() {}, async release() {},
    };
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);

    const authority = {
        async requireSessionSandboxBinding() {
            return {
                sessionId: "sess-1",
                lifetimeId: "life-1",
                kind: "dedicated",
                sandboxId: "sbx-1",
                membershipState: "active",
                agentLeaseEpoch: 1,
                controlLeaseEpoch: 0,
            };
        },
        async getToolsSandbox() {
            return {
                sandboxId: "sbx-1",
                ownerId: "entra:ana",
                lifetime: "dedicated",
                providerId: "probe-prov",
                profileId: "p17",
                profileRevision: "r1",
                computeState: "running",
                allocationId: "alloc-1",
            };
        },
        async beginToolsSandboxAcquire() {
            return {
                binding: {
                    sandboxId: "sbx-1",
                    allocationId: "alloc-1",
                    providerId: "probe-prov",
                    profileId: "p17",
                    profileRevision: "r1",
                    ownerId: "entra:ana",
                    lifetime: "dedicated",
                },
                member: { sessionId: "sess-1", lifetimeId: "life-1", role: "agent", leaseEpoch: 1 },
            };
        },
        async completeToolsSandboxAcquire() {},
        async reportToolsSandboxAllocationLost() {},
    };

    const journal = new InMemoryManagedToolCallJournalStore();
    const writerLeases = new InMemoryToolsSandboxWriterLeaseStore({ journal });
    const dispatcher = new ToolsSandboxDispatcher({
        providers: providers.asReadOnlyView(),
        authority,
        journal,
        writerLeases,
        ownerId: "worker-probe",
    });

    const invokeRes = await dispatcher.invoke({
        sessionId: "sess-1",
        role: "agent",
        callId: "call-cat-1",
        turnId: "turn-1",
        sourceCallId: "src-1",
        name: "view",
        arguments: { path: "README.md" },
        executionClass: "read",
        catalog,
    });
    assert.deepEqual(invokeRes.result, { ok: true });
    assert.equal(seenCatalogs.length, 1);
    assert.deepEqual(seenCatalogs[0].tools, tools);

    // Provider returning mismatched catalogDigest is still rejected!
    returnBadDigest = true;
    const tools2 = [{ name: "view", inputSchema: { type: "object" } }];
    const catalog2 = {
        ref: "p1-r1-v2",
        digest: computeToolsSandboxCatalogDigest(tools2),
        tools: tools2,
    };
    await assert.rejects(
        () => dispatcher.invoke({
            sessionId: "sess-1",
            role: "agent",
            callId: "call-cat-2",
            turnId: "turn-2",
            sourceCallId: "src-2",
            name: "view",
            arguments: { path: "README.md" },
            executionClass: "read",
            catalog: catalog2,
        }),
        (err) => isToolsSandboxProviderError(err) && err.code === "CATALOG_MISMATCH",
    );
});

test("SupervisedProcessToolsSandboxProvider verifies catalog.tools against digest, names unsupported tools on CATALOG_MISMATCH, and allows re-acquire on higher leaseEpoch", async (t) => {
    const provider = new SupervisedProcessToolsSandboxProvider();
    const binding = {
        sandboxId: "box-cat-1",
        allocationId: "alloc-cat-1",
        providerId: provider.id,
        profileId: "proc-runtime24",
        profileRevision: "r1",
        ownerId: "entra:ana",
        lifetime: "dedicated",
    };
    const member1 = { sessionId: "sess-cat-1", lifetimeId: "life-cat-1", role: "agent", leaseEpoch: 1 };
    const signal = new AbortController().signal;
    t.after(() => provider.stop({ binding }).catch(() => {}));

    // 1. Inconsistent tools/digest -> INVALID_INPUT.
    await assert.rejects(
        () => provider.acquire({
            binding,
            member: member1,
            catalog: {
                ref: "proc-runtime24:r1:v1",
                digest: "0".repeat(64),
                tools: [{ name: "echo", inputSchema: { type: "object" } }],
            },
            signal,
        }),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );

    // 2. Unsupported tool -> CATALOG_MISMATCH naming the unsupported tool.
    const badTools = [
        { name: "echo", inputSchema: { type: "object" } },
        { name: "nonexistent_executor_tool", inputSchema: { type: "object" } },
    ];
    await assert.rejects(
        () => provider.acquire({
            binding,
            member: member1,
            catalog: {
                ref: "proc-runtime24:r1:v1",
                digest: computeToolsSandboxCatalogDigest(badTools),
                tools: badTools,
            },
            signal,
        }),
        (err) => isToolsSandboxProviderError(err)
            && err.code === "CATALOG_MISMATCH"
            && err.message.includes("nonexistent_executor_tool"),
    );

    // 3. Supported tools with matching digest -> accepted.
    const toolsV1 = [{ name: "echo", inputSchema: { type: "object" } }];
    const digestV1 = computeToolsSandboxCatalogDigest(toolsV1);
    const h1 = await provider.acquire({
        binding,
        member: member1,
        catalog: { ref: "proc-runtime24:r1:v1", digest: digestV1, tools: toolsV1 },
        signal,
    });
    assert.equal(h1.catalogDigest, digestV1);

    // 4. Re-acquire on an advanced leaseEpoch with updated valid tools (e.g. model/grant change) -> accepted.
    const toolsV2 = [
        { name: "echo", inputSchema: { type: "object" } },
        { name: "read_env", inputSchema: { type: "object" } },
    ];
    const digestV2 = computeToolsSandboxCatalogDigest(toolsV2);
    const h2 = await provider.acquire({
        binding,
        member: { ...member1, leaseEpoch: 2 },
        catalog: { ref: "proc-runtime24:r1:v2", digest: digestV2, tools: toolsV2 },
        signal,
    });
    assert.equal(h2.catalogDigest, digestV2);
});

test("Q2: ToolsSandboxDispatcher advances leaseEpoch on catalog change after notifyDehydrated AND after cold restart with the same ownerId", async (t) => {
    const provider = new SupervisedProcessToolsSandboxProvider();
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

    const sessionId = "sess-q2-restart";
    const sandboxId = "sbx-q2-restart";
    authority.registerDedicatedSandbox({
        sandboxId,
        ownerId: "entra:ana",
        providerId: provider.id,
        profileId: "proc-runtime24",
        profileRevision: "r1",
    });
    authority.bindSession({
        sessionId,
        lifetimeId: "life-q2",
        kind: "dedicated",
        sandboxId,
    });
    t.after(async () => {
        const sb = await authority.getToolsSandbox(sandboxId);
        if (sb?.allocationId) {
            await provider.stop({
                binding: {
                    sandboxId: sb.sandboxId,
                    allocationId: sb.allocationId,
                    providerId: sb.providerId,
                    profileId: sb.profileId,
                    profileRevision: sb.profileRevision,
                    ownerId: sb.ownerId,
                    lifetime: sb.lifetime,
                },
            }).catch(() => {});
        }
    });

    const tools1 = [{ name: "echo", inputSchema: { type: "object" } }];
    const catalog1 = { ref: "proc-runtime24:r1:v1", digest: computeToolsSandboxCatalogDigest(tools1), tools: tools1 };
    const tools2 = [
        { name: "echo", inputSchema: { type: "object" } },
        { name: "read_env", inputSchema: { type: "object" } },
    ];
    const catalog2 = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(tools2), tools: tools2 };
    const tools3 = [
        { name: "echo", inputSchema: { type: "object" } },
        { name: "read_env", inputSchema: { type: "object" } },
        { name: "exit_code", inputSchema: { type: "object", properties: { code: { type: "number" } } } },
    ];
    const catalog3 = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(tools3), tools: tools3 };

    const fixedOwnerId = "worker-fixed-0";
    const dispatcher1 = new ToolsSandboxDispatcher({
        providers: providers.asReadOnlyView(),
        authority,
        journal,
        writerLeases,
        ownerId: fixedOwnerId,
    });

    // 1. Initial call -> epoch 1.
    const r1 = await dispatcher1.invoke({
        sessionId,
        role: "agent",
        callId: "q2-call-1",
        turnId: "0.0",
        sourceCallId: "q2-src-1",
        name: "echo",
        arguments: { step: 1 },
        executionClass: "read",
        catalog: catalog1,
    });
    assert.equal(r1.ref.member.leaseEpoch, 1);

    // 2. Same worker dehydrates session, model/catalog changes to catalog2, session rehydrates on SAME worker!
    await dispatcher1.notifyDehydrated(sessionId);
    const r2 = await dispatcher1.invoke({
        sessionId,
        role: "agent",
        callId: "q2-call-2",
        turnId: "0.1",
        sourceCallId: "q2-src-2",
        name: "echo",
        arguments: { step: 2 },
        executionClass: "read",
        catalog: catalog2,
    });
    assert.equal(r2.ref.member.leaseEpoch, 2, "dehydrate + catalog change on same worker must advance leaseEpoch");

    // 3. Cold worker restart keeping the EXACT same ownerId + model/catalog changes to catalog3!
    const dispatcher2 = new ToolsSandboxDispatcher({
        providers: providers.asReadOnlyView(),
        authority,
        journal,
        writerLeases,
        ownerId: fixedOwnerId,
    });
    const r3 = await dispatcher2.invoke({
        sessionId,
        role: "agent",
        callId: "q2-call-3",
        turnId: "0.2",
        sourceCallId: "q2-src-3",
        name: "echo",
        arguments: { step: 3 },
        executionClass: "read",
        catalog: catalog3,
    });
    assert.equal(r3.ref.member.leaseEpoch, 3, "cold restart with same ownerId + catalog change must advance leaseEpoch");

    // 4. Genuine unsupported tool on cold restart still fails closed with CATALOG_MISMATCH naming the tool.
    const badTools = [{ name: "echo", inputSchema: { type: "object" } }, { name: "unsupported_xyz", inputSchema: { type: "object" } }];
    const badCatalog = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(badTools), tools: badTools };
    const dispatcher3 = new ToolsSandboxDispatcher({
        providers: providers.asReadOnlyView(),
        authority,
        journal,
        writerLeases,
        ownerId: fixedOwnerId,
    });
    await assert.rejects(
        () => dispatcher3.invoke({
            sessionId,
            role: "agent",
            callId: "q2-call-bad",
            turnId: "0.3",
            sourceCallId: "q2-src-bad",
            name: "echo",
            arguments: { step: 4 },
            executionClass: "read",
            catalog: badCatalog,
        }),
        (err) => isToolsSandboxProviderError(err)
            && err.code === "CATALOG_MISMATCH"
            && err.message.includes("unsupported_xyz"),
    );
});

test("S-M2: SupervisedProcessToolsSandboxProvider pins per member channel (allocation, lifetime, role), compares canonical schemas, and separates agent vs control catalogs", async (t) => {
    const provider = new SupervisedProcessToolsSandboxProvider({
        supportedToolsByRole: {
            agent: [
                { name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
                { name: "edit", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
                { name: "apply_patch", inputSchema: { type: "object", properties: { patch: { type: "string" } } } },
                { name: "echo", inputSchema: { type: "object" } },
            ],
            control: [
                { name: "canvas_command", inputSchema: { type: "object" } },
                { name: "workspace_git", inputSchema: { type: "object" } },
            ],
        },
    });
    const binding = {
        sandboxId: "box-sm2",
        allocationId: "alloc-sm2",
        providerId: provider.id,
        profileId: "proc-runtime24",
        profileRevision: "r1",
        ownerId: "entra:ana",
        lifetime: "shared",
    };
    const signal = new AbortController().signal;
    t.after(() => provider.stop({ binding }).catch(() => {}));

    const claudeTools = [
        { name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
        { name: "edit", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
    ];
    const codexTools = [
        { name: "apply_patch", inputSchema: { type: "object", properties: { patch: { type: "string" } } } },
        { name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
    ];
    const claudeCatalog = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(claudeTools), tools: claudeTools };
    const codexCatalog = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(codexTools), tools: codexTools };

    const memberA = { sessionId: "sess-A", lifetimeId: "life-A", role: "agent", leaseEpoch: 1 };
    const memberB = { sessionId: "sess-B", lifetimeId: "life-B", role: "agent", leaseEpoch: 1 };

    // 1. Shared sandbox: Member A (Claude, epoch 1) and Member B (Codex, epoch 1) BOTH succeed independently!
    const hA1 = await provider.acquire({ binding, member: memberA, catalog: claudeCatalog, signal });
    const hB1 = await provider.acquire({ binding, member: memberB, catalog: codexCatalog, signal });
    assert.equal(hA1.catalogDigest, claudeCatalog.digest);
    assert.equal(hB1.catalogDigest, codexCatalog.digest);

    // 2. Member B advances to epoch 2 with a new catalog -> does NOT overwrite Member A's epoch-1 pin!
    const echoOnly = [{ name: "echo", inputSchema: { type: "object" } }];
    const echoCatalog = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(echoOnly), tools: echoOnly };
    const hB2 = await provider.acquire({ binding, member: { ...memberB, leaseEpoch: 2 }, catalog: echoCatalog, signal });
    assert.equal(hB2.catalogDigest, echoCatalog.digest);
    const hA1Again = await provider.acquire({ binding, member: memberA, catalog: claudeCatalog, signal });
    assert.equal(hA1Again.catalogDigest, claudeCatalog.digest);

    // 3. Schema mismatch on `bash` ({ type: "integer" }) -> CATALOG_MISMATCH naming `bash`!
    const wrongSchemaTools = [{ name: "bash", inputSchema: { type: "integer" } }];
    await assert.rejects(
        () => provider.acquire({
            binding,
            member: { ...memberA, leaseEpoch: 2 },
            catalog: { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(wrongSchemaTools), tools: wrongSchemaTools },
            signal,
        }),
        (err) => isToolsSandboxProviderError(err) && err.code === "CATALOG_MISMATCH" && err.message.includes("bash"),
    );

    // 4. Separate supported sets per role: control catalog on agent role AND agent catalog on control role both refused!
    const controlTools = [
        { name: "canvas_command", inputSchema: { type: "object" } },
        { name: "workspace_git", inputSchema: { type: "object" } },
    ];
    const controlCatalog = { ref: "proc-runtime24:r1:control", digest: computeToolsSandboxCatalogDigest(controlTools), tools: controlTools };
    await assert.rejects(
        () => provider.acquire({ binding, member: { ...memberA, leaseEpoch: 3 }, catalog: controlCatalog, signal }),
        (err) => isToolsSandboxProviderError(err) && err.code === "CATALOG_MISMATCH" && err.message.includes("workspace_git"),
    );
    await assert.rejects(
        () => provider.acquire({ binding, member: { ...memberA, role: "control", leaseEpoch: 1 }, catalog: claudeCatalog, signal }),
        (err) => isToolsSandboxProviderError(err) && err.code === "CATALOG_MISMATCH" && err.message.includes("bash"),
    );
    // Control catalog on control role succeeds!
    const hCtrl = await provider.acquire({ binding, member: { ...memberA, role: "control", leaseEpoch: 1 }, catalog: controlCatalog, signal });
    assert.equal(hCtrl.catalogDigest, controlCatalog.digest);
});

test("S-m1 & S-m2: routing refuses duplicate built-in-colliding registered tools and non-identifier MCP/registered names in refusedTools while keeping valid tools admitted", () => {
    const table = buildToolsSandboxRoutingTable({
        binding: {
            kind: "dedicated",
            sandboxId: "sbx-sm12",
            allocationId: "alloc-sm12",
            providerId: "prov-a",
            profileId: "p17",
            profileRevision: "r1",
            ownerId: "entra:ana",
            lifetime: "dedicated",
            membershipState: "active",
        },
        workerBuiltInNames: ["grep", "view"],
        registeredTools: [
            // S-m1: collides with admitted built-in `grep`!
            { name: "grep", source: "package", sandboxExecutionClass: "read", parameters: { type: "object" } },
            // S-m2: invalid identifier names (leading '_', leading '-', slash)!
            { name: "_private_tool", source: "registered", sandboxExecutionClass: "read", parameters: { type: "object" } },
            { name: "-dash_tool", source: "registered", sandboxExecutionClass: "read", parameters: { type: "object" } },
            { name: "valid_custom", source: "registered", sandboxExecutionClass: "read", parameters: { type: "object" } },
        ],
        systemToolNames: ["wait"],
        mcpServers: {
            github: { type: "http", url: "https://example.invalid/mcp", tools: ["*"] },
            explicit: { type: "http", url: "https://example.invalid/mcp2", tools: ["a/b/c", "good_op"] },
        },
        grants: { allowedTools: null },
        executorCapabilities: {
            tools: ["grep", "view", "_private_tool", "-dash_tool", "valid_custom"],
            builtInTools: [
                { name: "grep", inputSchema: { type: "object", properties: { pattern: { type: "string" } } } },
                { name: "view", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
            ],
            mcpServers: ["github", "explicit"],
            mcpTools: {
                github: [
                    // S-m2: 'github/get_issue' contains '/' (outside identifier rule)!
                    { name: "github/get_issue", inputSchema: { type: "object" }, executionClass: "read" },
                    { name: "github_list_prs", inputSchema: { type: "object" }, executionClass: "read" },
                ],
            },
            supportsScripts: false,
        },
    });

    // Valid tools admitted cleanly with NO duplicates and valid catalog!
    assert.deepEqual(
        table.managedCatalogTools.map((t) => t.name),
        ["explicit-good_op", "github_list_prs", "grep", "valid_custom", "view"],
    );
    assert.doesNotThrow(() => validateToolsSandboxCatalog({
        ref: "p17:r1:v2",
        digest: table.catalogDigest,
        tools: table.managedCatalogTools,
    }));

    // Refused tools carry clear reasons for duplicate collision & invalid identifier names!
    const refusedNames = new Set(table.refusedTools.map((r) => r.name));
    assert.equal(refusedNames.has("grep"), true, "duplicate registered 'grep' must be recorded in refusedTools");
    assert.equal(refusedNames.has("_private_tool"), true, "leading '_' must be refused");
    assert.equal(refusedNames.has("-dash_tool"), true, "leading '-' must be refused");
    assert.equal(refusedNames.has("github/get_issue"), true, "MCP 'server/tool' with '/' must be refused");
    assert.equal(refusedNames.has("a/b/c") || refusedNames.has("a-b/c"), true, "multi-slash explicit MCP method must be refused");
});

test("S-m5 & S-m4: validateToolsSandboxCatalog accepts and drops 'description', and empty-schema built-in/registered tools use one canonical schema", () => {
    const toolsWithDesc = [
        { name: "bash", description: "Run shell commands", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
        { name: "list_bash", description: "List shells", inputSchema: { type: "object", properties: {} } },
    ];
    const digest = computeToolsSandboxCatalogDigest(toolsWithDesc);
    const validated = validateToolsSandboxCatalog({
        ref: "p17:r1:v2",
        digest,
        tools: toolsWithDesc,
    });
    assert.equal(validated.tools?.length, 2);
    assert.equal(Object.hasOwn(validated.tools[0], "description"), false, "description must be dropped from normalized frozen catalog.tools");
    assert.equal(Object.hasOwn(validated.tools[1], "description"), false);

    // S-m4: null/missing schema on an admitted registered tool normalizes consistently to { type: "object", properties: {} },
    // while provider-supplied builtInTools MUST provide a plain JSON Schema object (rejecting null fail-closed).
    const table = buildToolsSandboxRoutingTable({
        binding: {
            kind: "dedicated",
            sandboxId: "sbx-sm4",
            allocationId: "alloc-sm4",
            providerId: "prov-a",
            profileId: "p17",
            profileRevision: "r1",
            ownerId: "entra:ana",
            lifetime: "dedicated",
            membershipState: "active",
        },
        workerBuiltInNames: [],
        registeredTools: [{ name: "empty_schema_reg", source: "registered", sandboxExecutionClass: "read", inputSchema: null }],
        systemToolNames: [],
        mcpServers: {},
        grants: { allowedTools: null },
        executorCapabilities: { tools: ["empty_schema_reg"], builtInTools: [], mcpServers: [], supportsScripts: false },
    });
    assert.deepEqual(table.managedCatalogTools[0].inputSchema, { type: "object", properties: {} });
    assert.equal(computeToolsSandboxCatalogDigest(table.managedCatalogTools), table.catalogDigest);
    assert.throws(
        () => buildToolsSandboxRoutingTable({
            binding: {
                kind: "dedicated",
                sandboxId: "sbx-sm4",
                allocationId: "alloc-sm4",
                providerId: "prov-a",
                profileId: "p17",
                profileRevision: "r1",
                ownerId: "entra:ana",
                lifetime: "dedicated",
                membershipState: "active",
            },
            registeredTools: [],
            systemToolNames: [],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: { tools: ["list_bash"], builtInTools: [{ name: "list_bash", inputSchema: null }], mcpServers: [], supportsScripts: false },
        }),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );
});

test("S-F3: buildToolsSandboxRoutingTable enforces provider-reported maxCatalogBytes (with safe default) and raises a clear typed error when exceeded", () => {
    const bigSchema = {
        type: "object",
        properties: Object.fromEntries(
            Array.from({ length: 40 }, (_, i) => [
                `param_${i}`,
                { type: "string", description: `Detailed parameter description number ${i} `.repeat(6) },
            ]),
        ),
    };
    const bashBuiltIn = [{ name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }];
    const baseInput = {
        binding: {
            kind: "dedicated",
            sandboxId: "sbx-sf3",
            allocationId: "alloc-sf3",
            providerId: "prov-a",
            profileId: "p17",
            profileRevision: "r1",
            ownerId: "entra:ana",
            lifetime: "dedicated",
            membershipState: "active",
        },
        workerBuiltInNames: ["bash"],
        registeredTools: [
            { name: "huge_tool_a", source: "registered", sandboxExecutionClass: "read", inputSchema: bigSchema },
            { name: "huge_tool_b", source: "registered", sandboxExecutionClass: "read", inputSchema: bigSchema },
        ],
        systemToolNames: [],
        mcpServers: {},
        grants: { allowedTools: null },
    };

    // Exceeds default 12 KiB budget -> fails at routing time with clear typed INVALID_INPUT error!
    assert.throws(
        () => buildToolsSandboxRoutingTable({
            ...baseInput,
            executorCapabilities: { tools: ["bash", "huge_tool_a", "huge_tool_b"], builtInTools: bashBuiltIn, mcpServers: [], supportsScripts: false },
        }),
        (err) => isToolsSandboxError(err)
            && err.code === "INVALID_INPUT"
            && /budget|maxCatalogBytes|exceeds/i.test(err.message)
            && Number(err.details?.catalogToolsBytes) > Number(err.details?.maxCatalogBytes),
    );

    // Raising provider-reported maxCatalogBytes admits the exact same catalog!
    const allowed = buildToolsSandboxRoutingTable({
        ...baseInput,
        executorCapabilities: {
            tools: ["bash", "huge_tool_a", "huge_tool_b"],
            builtInTools: bashBuiltIn,
            mcpServers: [],
            supportsScripts: false,
            maxCatalogBytes: 256 * 1024,
        },
    });
    assert.equal(allowed.managedCatalogTools.length, 3);
    assert.ok(allowed.catalogToolsBytes > 12 * 1024);
    assert.equal(allowed.maxCatalogBytes, 256 * 1024);
});

test("S-M1 & S-m3: catalog change during a slow first acquire advances leaseEpoch, and a failed in-flight acquire does not fail a concurrent caller with a different catalog", async (t) => {
    const baseProvider = new SupervisedProcessToolsSandboxProvider();
    let gateFirstAcquire = null;
    let firstAcquireEntered = null;
    const firstEnteredPromise = new Promise((resolve) => { firstAcquireEntered = resolve; });
    const firstReleasePromise = new Promise((resolve) => { gateFirstAcquire = resolve; });
    let acquireCalls = 0;

    const slowProvider = {
        id: baseProvider.id,
        listProfiles: () => baseProvider.listProfiles(),
        releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
        async acquire(req) {
            acquireCalls += 1;
            const callNum = acquireCalls;
            if (callNum === 1) {
                firstAcquireEntered();
                await firstReleasePromise;
            }
            return baseProvider.acquire(req);
        },
    };

    const providers = new ToolsSandboxProviderRegistry();
    providers.register(slowProvider);
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

    const sessionId = "sess-sm1";
    const sandboxId = "sbx-sm1";
    authority.registerDedicatedSandbox({
        sandboxId,
        ownerId: "entra:ana",
        providerId: slowProvider.id,
        profileId: "proc-runtime24",
        profileRevision: "r1",
    });
    authority.bindSession({ sessionId, lifetimeId: "life-sm1", kind: "dedicated", sandboxId });
    t.after(async () => {
        const sb = await authority.getToolsSandbox(sandboxId);
        if (sb?.allocationId) {
            await baseProvider.stop({
                binding: {
                    sandboxId: sb.sandboxId,
                    allocationId: sb.allocationId,
                    providerId: sb.providerId,
                    profileId: sb.profileId,
                    profileRevision: sb.profileRevision,
                    ownerId: sb.ownerId,
                    lifetime: sb.lifetime,
                },
            }).catch(() => {});
        }
    });

    const dispatcher = new ToolsSandboxDispatcher({
        providers: providers.asReadOnlyView(),
        authority,
        journal,
        writerLeases,
        ownerId: "worker-sm1",
        releaseStoppedSandbox: (stopped) => authority.completeComputeStop(stopped),
    });

    const claudeTools = [{ name: "echo", inputSchema: { type: "object" } }];
    const codexTools = [
        { name: "echo", inputSchema: { type: "object" } },
        { name: "read_env", inputSchema: { type: "object" } },
    ];
    const claudeCat = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(claudeTools), tools: claudeTools };
    const codexCat = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(codexTools), tools: codexTools };

    // 1. S-M1: Slow first acquire on claudeCat while concurrent caller requests codexCat!
    const p1 = dispatcher.invoke({
        sessionId,
        role: "agent",
        callId: "sm1-call-1",
        turnId: "0.0",
        sourceCallId: "sm1-src-1",
        name: "echo",
        arguments: { which: "claude" },
        executionClass: "read",
        catalog: claudeCat,
    });
    await firstEnteredPromise;

    const p2 = dispatcher.invoke({
        sessionId,
        role: "agent",
        callId: "sm1-call-2",
        turnId: "0.1",
        sourceCallId: "sm1-src-2",
        name: "echo",
        arguments: { which: "codex" },
        executionClass: "read",
        catalog: codexCat,
    });
    // Let p2 hit the in-flight await before releasing p1!
    await new Promise((r) => setTimeout(r, 25));
    gateFirstAcquire();

    const [s1, s2] = await Promise.allSettled([p1, p2]);
    assert.equal(s2.status, "fulfilled", `S-M1: p2 with new catalog must succeed (got ${s2.status === "rejected" ? s2.reason?.message : ""})`);
    assert.equal(s2.value.ref.member.leaseEpoch, 2, "S-M1: caller with different catalog arriving during slow acquire MUST advance leaseEpoch");
    if (s1.status === "fulfilled") {
        assert.equal(s1.value.ref.member.leaseEpoch, 1);
    } else {
        assert.equal(isToolsSandboxProviderError(s1.reason) && s1.reason.code === "STALE_EPOCH", true,
            `superseded p1 may only fail with STALE_EPOCH, got ${s1.reason?.code ?? s1.reason?.message}`);
    }

    // 2. S-m3: In-flight acquire fails with CATALOG_MISMATCH on an unsupported tool; concurrent caller with valid catalog succeeds!
    const sessionId2 = "sess-sm3";
    const sandboxId2 = "sbx-sm3";
    authority.registerDedicatedSandbox({
        sandboxId: sandboxId2,
        ownerId: "entra:ana",
        providerId: slowProvider.id,
        profileId: "proc-runtime24",
        profileRevision: "r1",
    });
    authority.bindSession({ sessionId: sessionId2, lifetimeId: "life-sm3", kind: "dedicated", sandboxId: sandboxId2 });
    t.after(async () => {
        const sb = await authority.getToolsSandbox(sandboxId2);
        if (sb?.allocationId) {
            await baseProvider.stop({
                binding: {
                    sandboxId: sb.sandboxId,
                    allocationId: sb.allocationId,
                    providerId: sb.providerId,
                    profileId: sb.profileId,
                    profileRevision: sb.profileRevision,
                    ownerId: sb.ownerId,
                    lifetime: sb.lifetime,
                },
            }).catch(() => {});
        }
    });

    let gateBadAcquire = null;
    let badEntered = null;
    const badEnteredP = new Promise((resolve) => { badEntered = resolve; });
    const badReleaseP = new Promise((resolve) => { gateBadAcquire = resolve; });
    const origAcquire = slowProvider.acquire.bind(slowProvider);
    slowProvider.acquire = async (req) => {
        if (req.binding.sandboxId === sandboxId2 && req.catalog.tools?.some((t) => t.name === "bad_unsupported_sm3")) {
            badEntered();
            await badReleaseP;
        }
        return origAcquire(req);
    };

    const badTools = [{ name: "bad_unsupported_sm3", inputSchema: { type: "object" } }];
    const badCat = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(badTools), tools: badTools };

    const pBad = dispatcher.invoke({
        sessionId: sessionId2,
        role: "agent",
        callId: "sm3-call-bad",
        turnId: "0.0",
        sourceCallId: "sm3-src-bad",
        name: "bad_unsupported_sm3",
        arguments: {},
        executionClass: "read",
        catalog: badCat,
    });
    await badEnteredP;

    const pGood = dispatcher.invoke({
        sessionId: sessionId2,
        role: "agent",
        callId: "sm3-call-good",
        turnId: "0.1",
        sourceCallId: "sm3-src-good",
        name: "echo",
        arguments: { ok: true },
        executionClass: "read",
        catalog: codexCat,
    });
    await new Promise((r) => setTimeout(r, 25));
    gateBadAcquire();

    await assert.rejects(pBad, (err) => isToolsSandboxProviderError(err) && err.code === "CATALOG_MISMATCH");
    const rGood = await pGood;
    assert.deepEqual(rGood.result, { ok: true });
});

test("reconcileIntent: reconcile/cancel/readOutput use intent='reconcile' without catalog comparison, reuse cached invoke handle across catalog changes, and never cache reconcile handle as invoke", async (t) => {
    const baseProvider = new SupervisedProcessToolsSandboxProvider({ inlineMaxBytes: 64 });
    const observedAcquires = [];
    let busyOnCatalogSwitch = false;
    const provider = {
        id: baseProvider.id,
        listProfiles: () => baseProvider.listProfiles(),
        releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
        async acquire(req) {
            observedAcquires.push({
                intent: req.intent ?? "invoke",
                digest: req.catalog.digest,
                leaseEpoch: req.member.leaseEpoch,
            });
            if (busyOnCatalogSwitch && (req.intent ?? "invoke") === "invoke") {
                throw new (await import("../../dist/index.js")).ToolsSandboxProviderError({
                    code: "SANDBOX_BUSY",
                    retryable: true,
                    retryAfterMs: 50,
                    message: "Cannot switch catalog while background call is running.",
                });
            }
            return baseProvider.acquire(req);
        },
    };
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

    const sessionId = "sess-rec-intent";
    const sandboxId = "sbx-rec-intent";
    authority.registerDedicatedSandbox({
        sandboxId,
        ownerId: "entra:ana",
        providerId: provider.id,
        profileId: "proc-runtime24",
        profileRevision: "r1",
    });
    authority.bindSession({ sessionId, lifetimeId: "life-rec", kind: "dedicated", sandboxId });
    t.after(async () => {
        const sb = await authority.getToolsSandbox(sandboxId);
        if (sb?.allocationId) {
            await baseProvider.stop({
                binding: {
                    sandboxId: sb.sandboxId,
                    allocationId: sb.allocationId,
                    providerId: sb.providerId,
                    profileId: sb.profileId,
                    profileRevision: sb.profileRevision,
                    ownerId: sb.ownerId,
                    lifetime: sb.lifetime,
                },
            }).catch(() => {});
        }
    });

    const dispatcher = new ToolsSandboxDispatcher({
        providers: providers.asReadOnlyView(),
        authority,
        journal,
        writerLeases,
        ownerId: "worker-rec-1",
    });

    const oldTools = [
        { name: "large_output", inputSchema: { type: "object", properties: { bytes: { type: "number" }, fill: { type: "string" } } } },
        { name: "spawn_tree", inputSchema: { type: "object" } },
    ];
    const oldCat = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(oldTools), tools: oldTools };
    const newTools = [{ name: "echo", inputSchema: { type: "object" } }];
    const newCat = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(newTools), tools: newTools };

    // 1. Run large_output on oldCat to obtain an outputHandle (populates cached invoke handle).
    const big = await dispatcher.invoke({
        sessionId,
        role: "agent",
        callId: "rec-big-1",
        turnId: "0.0",
        sourceCallId: "rec-src-1",
        name: "large_output",
        arguments: { bytes: 160, fill: "Q" },
        executionClass: "read",
        catalog: oldCat,
    });
    assert.ok(big.outputHandle);
    const acquiresAfterInvoke = observedAcquires.length;

    // 2. Cached invoke handle serves readOutput EVEN when caller now passes newCat (0 new provider.acquire calls!).
    const cachedChunk = await dispatcher.readOutput({
        sessionId,
        role: "agent",
        handle: big.outputHandle,
        offset: 0,
        limit: 16,
        catalog: newCat,
    });
    assert.equal(Buffer.from(cachedChunk).toString("utf8"), "Q".repeat(16));
    assert.equal(observedAcquires.length, acquiresAfterInvoke, "cached invoke handle must serve readOutput with 0 new acquires regardless of catalog");

    // 3. Simulate worker restart / drained cache + provider answering SANDBOX_BUSY on invoke catalog switch!
    const coldDispatcher = new ToolsSandboxDispatcher({
        providers: providers.asReadOnlyView(),
        authority,
        journal,
        writerLeases,
        ownerId: "worker-rec-2",
    });
    busyOnCatalogSwitch = true;

    // readOutput, reconcileOutstandingCalls, and cancelCall MUST all acquire with intent="reconcile" and SUCCEED despite busyOnCatalogSwitch & different catalog!
    const coldChunk = await coldDispatcher.readOutput({
        sessionId,
        role: "agent",
        handle: big.outputHandle,
        offset: 0,
        limit: 16,
        catalog: newCat,
    });
    assert.equal(Buffer.from(coldChunk).toString("utf8"), "Q".repeat(16));
    assert.equal(observedAcquires.at(-1).intent, "reconcile");

    const cancelRes = await coldDispatcher.cancelCall({
        sessionId,
        role: "agent",
        callId: "rec-big-1",
        catalog: newCat,
    });
    assert.equal(cancelRes.found, true);
    assert.equal(observedAcquires.at(-1).intent, "reconcile");

    // 4. Reconcile handle was NEVER cached as an invoke handle -> invoke still attempts intent="invoke" (hitting SANDBOX_BUSY while busyOnCatalogSwitch=true)!
    await assert.rejects(
        () => coldDispatcher.invoke({
            sessionId,
            role: "agent",
            callId: "rec-new-invoke",
            turnId: "0.1",
            sourceCallId: "rec-src-2",
            name: "echo",
            arguments: { after: true },
            executionClass: "read",
            catalog: newCat,
        }),
        (err) => isToolsSandboxProviderError(err) && err.code === "SANDBOX_BUSY",
    );
    assert.equal(observedAcquires.at(-1).intent, "invoke");
});

test("S2-m2: default SupervisedProcessToolsSandboxProvider enforces exact default agent schemas (rejects bash with command:integer by default)", async (t) => {
    // No options.supportedToolsByRole passed!
    const provider = new SupervisedProcessToolsSandboxProvider();
    const binding = {
        sandboxId: "box-s2m2",
        allocationId: "alloc-s2m2",
        providerId: provider.id,
        profileId: "proc-runtime24",
        profileRevision: "r1",
        ownerId: "entra:ana",
        lifetime: "dedicated",
    };
    const member = { sessionId: "sess-s2m2", lifetimeId: "life-s2m2", role: "agent", leaseEpoch: 1 };
    const signal = new AbortController().signal;
    t.after(() => provider.stop({ binding }).catch(() => {}));

    const wrongBash = [{ name: "bash", inputSchema: { type: "object", properties: { command: { type: "integer" } } } }];
    await assert.rejects(
        () => provider.acquire({
            binding,
            member,
            catalog: { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(wrongBash), tools: wrongBash },
            signal,
        }),
        (err) => isToolsSandboxProviderError(err)
            && err.code === "CATALOG_MISMATCH"
            && err.message.includes("bash"),
    );
});

test("S2-m3: ToolsSandboxDispatcher retries retryable SANDBOX_BUSY from acquire honoring retryAfterMs, and on exhaustion names tools_sandbox_cancel_call and blocking calls/shells", async (t) => {
    const { ToolsSandboxProviderError } = await import("../../dist/index.js");
    const baseProvider = new SupervisedProcessToolsSandboxProvider();
    let failBusyCount = 2;
    const acquireTimestamps = [];
    const provider = {
        id: baseProvider.id,
        listProfiles: () => baseProvider.listProfiles(),
        releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
        async acquire(req) {
            acquireTimestamps.push(Date.now());
            if (failBusyCount > 0) {
                failBusyCount -= 1;
                throw new ToolsSandboxProviderError({
                    code: "SANDBOX_BUSY",
                    retryable: true,
                    retryAfterMs: 60,
                    message: "Cannot switch catalog while active calls [call-bg-shell-1] and background shells [shell-42] are running.",
                });
            }
            return baseProvider.acquire(req);
        },
    };
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

    const sessionId = "sess-s2m3";
    const sandboxId = "sbx-s2m3";
    authority.registerDedicatedSandbox({
        sandboxId,
        ownerId: "entra:ana",
        providerId: provider.id,
        profileId: "proc-runtime24",
        profileRevision: "r1",
    });
    authority.bindSession({ sessionId, lifetimeId: "life-s2m3", kind: "dedicated", sandboxId });
    t.after(async () => {
        const sb = await authority.getToolsSandbox(sandboxId);
        if (sb?.allocationId) {
            await baseProvider.stop({
                binding: {
                    sandboxId: sb.sandboxId,
                    allocationId: sb.allocationId,
                    providerId: sb.providerId,
                    profileId: sb.profileId,
                    profileRevision: sb.profileRevision,
                    ownerId: sb.ownerId,
                    lifetime: sb.lifetime,
                },
            }).catch(() => {});
        }
    });

    const dispatcher = new ToolsSandboxDispatcher({
        providers: providers.asReadOnlyView(),
        authority,
        journal,
        writerLeases,
        ownerId: "worker-s2m3",
    });

    const tools = [{ name: "echo", inputSchema: { type: "object" } }];
    const catalog = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(tools), tools };

    // 1. Two transient SANDBOX_BUSY responses with retryAfterMs=60 -> retries twice and succeeds on attempt 3!
    const res = await dispatcher.invoke({
        sessionId,
        role: "agent",
        callId: "s2m3-call-1",
        turnId: "0.0",
        sourceCallId: "s2m3-src-1",
        name: "echo",
        arguments: { ok: true },
        executionClass: "read",
        catalog,
    });
    assert.deepEqual(res.result, { ok: true });
    assert.equal(acquireTimestamps.length, 3, "must retry twice after 2 SANDBOX_BUSY responses");
    assert.ok(acquireTimestamps[1] - acquireTimestamps[0] >= 45, "must honor retryAfterMs before retry 1");

    // 2. Persistent SANDBOX_BUSY -> exhausts bounded retries and names tools_sandbox_cancel_call + blocking calls/shells!
    failBusyCount = 10;
    const tools2 = [
        { name: "echo", inputSchema: { type: "object" } },
        { name: "read_env", inputSchema: { type: "object" } },
    ];
    const catalog2 = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(tools2), tools: tools2 };
    await assert.rejects(
        () => dispatcher.invoke({
            sessionId,
            role: "agent",
            callId: "s2m3-call-2",
            turnId: "0.1",
            sourceCallId: "s2m3-src-2",
            name: "echo",
            arguments: { ok: false },
            executionClass: "read",
            catalog: catalog2,
        }),
        (err) => isToolsSandboxProviderError(err)
            && err.code === "SANDBOX_BUSY"
            && err.message.includes("tools_sandbox_cancel_call")
            && err.message.includes("call-bg-shell-1")
            && err.message.includes("shell-42"),
    );
});

test("REC-1: reconcile acquire on a fresh/stopped sandbox with allocation_id=null mints nothing, reports no loss, and answers readOutput/reconcile/cancel cleanly", async (t) => {
    const baseProvider = new SupervisedProcessToolsSandboxProvider();
    let providerAcquireCount = 0;
    const provider = {
        id: baseProvider.id,
        listProfiles: () => baseProvider.listProfiles(),
        releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
        async acquire(req) {
            providerAcquireCount += 1;
            return baseProvider.acquire(req);
        },
    };
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

    const sessionId = "sess-rec1";
    const sandboxId = "sbx-rec1";
    authority.registerDedicatedSandbox({
        sandboxId,
        ownerId: "entra:ana",
        providerId: provider.id,
        profileId: "proc-runtime24",
        profileRevision: "r1",
    });
    authority.bindSession({ sessionId, lifetimeId: "life-rec1", kind: "dedicated", sandboxId });
    t.after(async () => {
        const sb = await authority.getToolsSandbox(sandboxId);
        if (sb?.allocationId) {
            await baseProvider.stop({
                binding: {
                    sandboxId: sb.sandboxId,
                    allocationId: sb.allocationId,
                    providerId: sb.providerId,
                    profileId: sb.profileId,
                    profileRevision: sb.profileRevision,
                    ownerId: sb.ownerId,
                    lifetime: sb.lifetime,
                },
            }).catch(() => {});
        }
    });

    const dispatcher = new ToolsSandboxDispatcher({
        providers: providers.asReadOnlyView(),
        authority,
        journal,
        writerLeases,
        ownerId: "worker-rec1",
    });
    const tools = [{ name: "echo", inputSchema: { type: "object" } }];
    const catalog = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(tools), tools };

    // 1. Model calls readOutput for an old handle on a fresh/stopped sandbox (allocationId === null)!
    await assert.rejects(
        () => dispatcher.readOutput({
            sessionId,
            role: "agent",
            handle: "old-shell-handle-99",
            offset: 0,
            limit: 64,
            catalog,
        }),
        (err) => (isToolsSandboxProviderError(err) && err.code === "OUTPUT_EXPIRED")
            || (isToolsSandboxError(err) && err.code === "INVALID_INPUT"),
    );

    // Sandbox MUST remain stopped with allocationId=null, and 0 provider.acquire calls!
    const sbAfterRead = await authority.getToolsSandbox(sandboxId);
    assert.equal(sbAfterRead.computeState, "stopped", "REC-1: readOutput on fresh sandbox must NEVER mark sandbox lost or starting");
    assert.equal(sbAfterRead.allocationId, null, "REC-1: reconcile must NEVER mint allocationId");
    assert.equal(providerAcquireCount, 0, "REC-1: provider.acquire must not be called when no allocation exists");

    // 2. Subsequent real invoke on the same sandbox still works cleanly!
    const okRes = await dispatcher.invoke({
        sessionId,
        role: "agent",
        callId: "rec1-real-call",
        turnId: "0.0",
        sourceCallId: "rec1-src-1",
        name: "echo",
        arguments: { alive: true },
        executionClass: "read",
        catalog,
    });
    assert.deepEqual(okRes.result, { alive: true });
    assert.equal(providerAcquireCount, 1);
});

test("REC-2: reconcile refreshes _lastChannelMeta from non-null reconcile digest and invoke allows single force-epoch retry when stale prevMeta exists", async (t) => {
    const baseProvider = new SupervisedProcessToolsSandboxProvider();
    let hideReconcileDigest = false;
    const provider = {
        id: baseProvider.id,
        listProfiles: () => baseProvider.listProfiles(),
        releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
        async acquire(req) {
            const h = await baseProvider.acquire(req);
            if (hideReconcileDigest && req.intent === "reconcile") {
                return { ...h, catalogDigest: null };
            }
            return h;
        },
    };
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

    const sessionId = "sess-rec2";
    const sandboxId = "sbx-rec2";
    authority.registerDedicatedSandbox({
        sandboxId,
        ownerId: "entra:ana",
        providerId: provider.id,
        profileId: "proc-runtime24",
        profileRevision: "r1",
    });
    authority.bindSession({ sessionId, lifetimeId: "life-rec2", kind: "dedicated", sandboxId });
    t.after(async () => {
        const sb = await authority.getToolsSandbox(sandboxId);
        if (sb?.allocationId) {
            await baseProvider.stop({
                binding: {
                    sandboxId: sb.sandboxId,
                    allocationId: sb.allocationId,
                    providerId: sb.providerId,
                    profileId: sb.profileId,
                    profileRevision: sb.profileRevision,
                    ownerId: sb.ownerId,
                    lifetime: sb.lifetime,
                },
            }).catch(() => {});
        }
    });

    const w1 = new ToolsSandboxDispatcher({ providers: providers.asReadOnlyView(), authority, journal, writerLeases, ownerId: "worker-w1" });
    const w2 = new ToolsSandboxDispatcher({ providers: providers.asReadOnlyView(), authority, journal, writerLeases, ownerId: "worker-w2" });

    const toolsC1 = [{ name: "echo", inputSchema: { type: "object" } }];
    const catC1 = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(toolsC1), tools: toolsC1 };
    const toolsC2 = [
        { name: "echo", inputSchema: { type: "object" } },
        { name: "read_env", inputSchema: { type: "object" } },
    ];
    const catC2 = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(toolsC2), tools: toolsC2 };
    // A read of an output reconciles, whatever the sandbox answers.
    journal.hasOutputHandle = async () => true;
    const reconcile = () => w1.readOutput({ sessionId, role: "agent", handle: "any", offset: 0, limit: 1, catalog: catC1 }).catch(() => {});

    // Step 1: W1 runs Turn 1 under C1 (epoch 1, _lastChannelMeta[W1] = C1).
    const r1 = await w1.invoke({
        sessionId, role: "agent", callId: "rec2-c1", turnId: "0.0", sourceCallId: "s1",
        name: "echo", arguments: { step: 1 }, executionClass: "read", catalog: catC1,
    });
    assert.equal(r1.ref.member.leaseEpoch, 1);
    await w1.notifyDehydrated(sessionId);

    // Step 2: W2 runs Turn 2 under C2 (epoch 2; pod pins C2 at epoch 2).
    const r2 = await w2.invoke({
        sessionId, role: "agent", callId: "rec2-c2", turnId: "0.1", sourceCallId: "s2",
        name: "echo", arguments: { step: 2 }, executionClass: "read", catalog: catC2,
    });
    assert.equal(r2.ref.member.leaseEpoch, 2);

    // Step 3: Session returns to W1 under C1. W1 reconciles at epoch 3 (sees C2 from provider), then invokes C1!
    await reconcile();
    const r3 = await w1.invoke({
        sessionId, role: "agent", callId: "rec2-c3", turnId: "0.2", sourceCallId: "s3",
        name: "echo", arguments: { step: 3 }, executionClass: "read", catalog: catC1,
    });
    assert.equal(r3.ref.member.leaseEpoch, 4, "REC-2: W1 must advance epoch past 3 when switching from reconciled C2 back to C1");

    // Step 4: Even when reconcile returns catalogDigest: null while W2 pinned C2 at epoch 5, W1's invoke(C1) still recovers via single force-epoch retry!
    await w1.notifyDehydrated(sessionId);
    const r4 = await w2.invoke({
        sessionId, role: "agent", callId: "rec2-c4", turnId: "0.3", sourceCallId: "s4",
        name: "echo", arguments: { step: 4 }, executionClass: "read", catalog: catC2,
    });
    assert.equal(r4.ref.member.leaseEpoch, 5);
    hideReconcileDigest = true;
    await reconcile();
    const r5 = await w1.invoke({
        sessionId, role: "agent", callId: "rec2-c5", turnId: "0.4", sourceCallId: "s5",
        name: "echo", arguments: { step: 5 }, executionClass: "read", catalog: catC1,
    });
    assert.equal(r5.ref.member.leaseEpoch, 7, "REC-2: single force-epoch retry must apply even when stale prevMeta exists");
});

test("REC-3: the portal asks about an open write with intent='reconcile', skips catalog negotiation under SANDBOX_BUSY, and never mints an allocation when absent", async (t) => {
    const { ToolsSandboxProviderError, createToolsSandboxControlChannel } = await import("../../dist/index.js");
    const baseProvider = new SupervisedProcessToolsSandboxProvider();
    let blockInvokeWithBusy = false;
    const seenAcquires = [];
    const provider = {
        id: baseProvider.id,
        listProfiles: () => baseProvider.listProfiles(),
        releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
        async acquire(req) {
            seenAcquires.push({ intent: req.intent ?? "invoke", role: req.member.role, digest: req.catalog.digest });
            if (blockInvokeWithBusy && (req.intent ?? "invoke") === "invoke") {
                throw new ToolsSandboxProviderError({
                    code: "SANDBOX_BUSY",
                    retryable: true,
                    retryAfterMs: 500,
                    message: "Live control shell blocks catalog switch",
                });
            }
            return baseProvider.acquire(req);
        },
    };
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

    const controlTools = [
        { name: "canvas_command", inputSchema: { type: "object" } },
        { name: "workspace_git", inputSchema: { type: "object" } },
    ];
    const controlCatalog = { ref: "proc-runtime24:r1:control", digest: computeToolsSandboxCatalogDigest(controlTools), tools: controlTools };
    const controlChannel = createToolsSandboxControlChannel({
        providers: providers.asReadOnlyView(),
        authority,
        journal,
        writerLeases,
        ownerId: "portal-rec3",
    });

    // Case A: Sandbox has NO allocation -> asking about an open write MUST NOT mint an allocation or call provider.acquire!
    authority.registerDedicatedSandbox({
        sandboxId: "sbx-rec3-none",
        ownerId: "entra:ana",
        providerId: provider.id,
        profileId: "proc-runtime24",
        profileRevision: "r1",
    });
    authority.bindSession({ sessionId: "sess-rec3-none", lifetimeId: "life-none", kind: "dedicated", sandboxId: "sbx-rec3-none" });
    t.after(async () => {
        for (const id of ["sbx-rec3-none", "sbx-rec3-live"]) {
            const sb = await authority.getToolsSandbox(id);
            if (sb?.allocationId) {
                await baseProvider.stop({
                    binding: {
                        sandboxId: sb.sandboxId,
                        allocationId: sb.allocationId,
                        providerId: sb.providerId,
                        profileId: sb.profileId,
                        profileRevision: sb.profileRevision,
                        ownerId: sb.ownerId,
                        lifetime: sb.lifetime,
                    },
                }).catch(() => {});
            }
        }
    });
    await journal.recordPending({
        sandboxId: "sbx-rec3-none",
        sessionId: "sess-rec3-none",
        lifetimeId: "life-none",
        role: "control",
        callId: "ctrl-phantom",
        turnId: null,
        sourceCallId: "ctrl-phantom",
        toolName: "workspace_git",
        executionClass: "write",
        inputHash: "a".repeat(64),
        pinnedContext: { catalogDigest: controlCatalog.digest, checkoutRefs: ["chk:1"] },
        allocationId: "alloc-none",
        startId: "start-none",
        leaseEpoch: 1,
    });
    const resNone = await controlChannel.reconcileControlCalls({
        sessionId: "sess-rec3-none",
        catalog: controlCatalog,
    });
    assert.deepEqual([resNone.blocked, resNone.resolved.map((call) => [call.callId, call.status, call.error])], [false, [["ctrl-phantom", "failed", CALL_MAY_STILL_RUN]]]);
    assert.equal((await authority.getToolsSandbox("sbx-rec3-none")).allocationId, null, "REC-3: must not mint allocation");
    assert.equal((await authority.getToolsSandbox("sbx-rec3-none")).computeState, "stopped", "REC-3: must not mark lost");
    assert.equal(seenAcquires.length, 0, "REC-3: must not call provider.acquire when allocation is absent");

    // The time limit of the command of the first portal is over, so the second one may take the channel.
    const callsOf = journal.listMemberCallsSync.bind(journal);
    journal.listMemberCallsSync = (filter) => callsOf(filter).map((call) => ({ ...call, createdAt: new Date(Date.now() - 86_000).toISOString() }));

    // Case B: Existing live allocation + invoke blocked by SANDBOX_BUSY -> the question uses intent='reconcile' and gets its answer!
    authority.registerDedicatedSandbox({
        sandboxId: "sbx-rec3-live",
        ownerId: "entra:ana",
        providerId: provider.id,
        profileId: "proc-runtime24",
        profileRevision: "r1",
    });
    authority.bindSession({ sessionId: "sess-rec3-live", lifetimeId: "life-live", kind: "dedicated", sandboxId: "sbx-rec3-live" });
    t.after(async () => {
        const sb = await authority.getToolsSandbox("sbx-rec3-live");
        if (sb?.allocationId) {
            await baseProvider.stop({
                binding: {
                    sandboxId: sb.sandboxId,
                    allocationId: sb.allocationId,
                    providerId: sb.providerId,
                    profileId: sb.profileId,
                    profileRevision: sb.profileRevision,
                    ownerId: sb.ownerId,
                    lifetime: sb.lifetime,
                },
            }).catch(() => {});
        }
    });
    const initIntent = await authority.beginToolsSandboxAcquire({
        sessionId: "sess-rec3-live",
        lifetimeId: "life-live",
        role: "control",
        ownerId: "portal-prev",
    });
    const liveH = await baseProvider.acquire({
        binding: initIntent.binding,
        member: initIntent.member,
        catalog: controlCatalog,
        signal: new AbortController().signal,
    });
    await authority.completeToolsSandboxAcquire({
        sandboxId: "sbx-rec3-live",
        sessionId: "sess-rec3-live",
        lifetimeId: "life-live",
        role: "control",
        leaseEpoch: initIntent.member.leaseEpoch,
        allocationId: initIntent.binding.allocationId,
        startId: liveH.startId,
        workspaceRevision: null,
    });
    await journal.recordPending({
        sandboxId: "sbx-rec3-live",
        sessionId: "sess-rec3-live",
        lifetimeId: "life-live",
        role: "control",
        callId: "ctrl-open-live",
        turnId: null,
        sourceCallId: "ctrl-open-live",
        toolName: "workspace_git",
        executionClass: "write",
        inputHash: "b".repeat(64),
        pinnedContext: { catalogDigest: controlCatalog.digest, checkoutRefs: ["chk:2"] },
        allocationId: initIntent.binding.allocationId,
        startId: liveH.startId,
        leaseEpoch: initIntent.member.leaseEpoch,
    });
    blockInvokeWithBusy = true;
    const altTools = [{ name: "workspace_git", inputSchema: { type: "object" } }];
    const altControlCatalog = { ref: "proc-runtime24:r1:control", digest: computeToolsSandboxCatalogDigest(altTools), tools: altTools };
    const resLive = await controlChannel.reconcileControlCalls({
        sessionId: "sess-rec3-live",
        catalog: altControlCatalog,
    });
    assert.deepEqual([resLive.blocked, resLive.resolved.map((call) => [call.callId, call.status, call.error])], [false, [["ctrl-open-live", "failed", CALL_DID_NOT_START]]]);
    assert.ok(seenAcquires.length > 0 && seenAcquires.every((acquire) => acquire.intent === "reconcile"));
});

test("m1: readOutput checks journal handle ownership before acquire, and reconcile ALLOCATION_LOST while compute_state='starting' reports no loss", async () => {
    const { ToolsSandboxProviderError } = await import("../../dist/index.js");
    const baseProvider = new SupervisedProcessToolsSandboxProvider();
    let reconcileAcquires = 0;
    const provider = {
        id: baseProvider.id,
        listProfiles: () => baseProvider.listProfiles(),
        releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
        async acquire(req) {
            if (req.intent === "reconcile") {
                reconcileAcquires += 1;
                throw new ToolsSandboxProviderError({
                    code: "ALLOCATION_LOST",
                    retryable: false,
                    message: "allocation never started",
                });
            }
            throw new ToolsSandboxProviderError({
                code: "PROVIDER_UNAVAILABLE",
                retryable: true,
                message: "quota full",
            });
        },
    };
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

    const sessionId = "sess-m1";
    const sandboxId = "sbx-m1";
    authority.registerDedicatedSandbox({
        sandboxId,
        ownerId: "entra:ana",
        providerId: provider.id,
        profileId: "proc-runtime24",
        profileRevision: "r1",
    });
    authority.bindSession({ sessionId, lifetimeId: "life-m1", kind: "dedicated", sandboxId });

    const dispatcher = new ToolsSandboxDispatcher({
        providers: providers.asReadOnlyView(),
        authority,
        journal,
        writerLeases,
        ownerId: "worker-m1",
    });
    const tools = [{ name: "echo", inputSchema: { type: "object" } }];
    const catalog = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(tools), tools };

    // Step 1: invoke mints allocation_id and transitions sandbox to 'starting', then provider fails (quota full).
    await assert.rejects(
        () => dispatcher.invoke({
            sessionId,
            role: "agent",
            callId: "m1-invoke-1",
            turnId: "0.0",
            sourceCallId: "s-m1",
            name: "echo",
            arguments: { x: 1 },
            executionClass: "read",
            catalog,
        }),
        (err) => err instanceof ToolsSandboxProviderError && err.code === "PROVIDER_UNAVAILABLE",
    );
    const sbAfterFail = await authority.getToolsSandbox(sandboxId);
    assert.ok(sbAfterFail.allocationId, "allocation_id was minted during failed start");
    assert.equal(sbAfterFail.computeState, "starting");

    // Step 2 (m1 part A): readOutput for an old/unowned handle MUST fail OUTPUT_EXPIRED BEFORE acquiring!
    await assert.rejects(
        () => dispatcher.readOutput({
            sessionId,
            role: "agent",
            handle: "old-handle-from-prior-session",
            offset: 0,
            limit: 64,
            catalog,
        }),
        (err) => err instanceof ToolsSandboxProviderError && err.code === "OUTPUT_EXPIRED",
    );
    assert.equal(reconcileAcquires, 0, "m1: readOutput must verify handle belongs to session journal before calling provider.acquire");
    assert.equal((await authority.getToolsSandbox(sandboxId)).computeState, "starting", "m1: sandbox must stay 'starting', never 'lost'");

    // Step 3 (m1 part B): Even when reconcile DOES reach provider while sandbox is still 'starting' (e.g. pending call),
    // provider's ALLOCATION_LOST reports NO loss and resolves the call cleanly as notStarted!
    await journal.recordPending({
        sandboxId,
        sessionId,
        lifetimeId: "life-m1",
        role: "agent",
        callId: "m1-pending-call",
        turnId: "0.0",
        sourceCallId: "s-m1-p",
        toolName: "echo",
        executionClass: "read",
        inputHash: "b".repeat(64),
        pinnedContext: { catalogDigest: catalog.digest, checkoutRefs: [] },
        allocationId: sbAfterFail.allocationId,
        startId: "never-started",
        leaseEpoch: 1,
    });
    const recRes = await dispatcher.reconcileOutstandingCalls({ sessionId, role: "agent", catalog });
    assert.equal(reconcileAcquires, 1, "reconcile reached provider once");
    assert.equal(recRes.blocked, false, "m1: reconcile on 'starting' sandbox must not block with ALLOCATION_LOST");
    assert.equal(recRes.resolved.length, 1);
    assert.equal((await authority.getToolsSandbox(sandboxId)).computeState, "starting", "m1: sandbox must remain 'starting' (no loss reported)");
});

test("m2: reconcile acquire skips catalog validation on both dispatcher and control channel (malformed catalog succeeds)", async (t) => {
    const { createToolsSandboxControlChannel } = await import("../../dist/index.js");
    const baseProvider = new SupervisedProcessToolsSandboxProvider({ inlineMaxBytes: 64 });
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(baseProvider);
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

    const sessionId = "sess-m2";
    const sandboxId = "sbx-m2";
    authority.registerDedicatedSandbox({
        sandboxId,
        ownerId: "entra:ana",
        providerId: baseProvider.id,
        profileId: "proc-runtime24",
        profileRevision: "r1",
    });
    authority.bindSession({ sessionId, lifetimeId: "life-m2", kind: "dedicated", sandboxId });
    t.after(async () => {
        const sb = await authority.getToolsSandbox(sandboxId);
        if (sb?.allocationId) {
            await baseProvider.stop({
                binding: {
                    sandboxId: sb.sandboxId,
                    allocationId: sb.allocationId,
                    providerId: sb.providerId,
                    profileId: sb.profileId,
                    profileRevision: sb.profileRevision,
                    ownerId: sb.ownerId,
                    lifetime: sb.lifetime,
                },
            }).catch(() => {});
        }
    });

    const dispatcher = new ToolsSandboxDispatcher({
        providers: providers.asReadOnlyView(),
        authority,
        journal,
        writerLeases,
        ownerId: "worker-m2-a",
    });
    const goodTools = [{ name: "large_output", inputSchema: { type: "object", properties: { bytes: { type: "number" }, fill: { type: "string" } } } }];
    const goodCatalog = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(goodTools), tools: goodTools };

    const inv = await dispatcher.invoke({
        sessionId,
        role: "agent",
        callId: "m2-big",
        turnId: "0.0",
        sourceCallId: "s-m2",
        name: "large_output",
        arguments: { bytes: 128, fill: "M" },
        executionClass: "read",
        catalog: goodCatalog,
    });
    assert.ok(inv.outputHandle);

    // Cold dispatcher reads output with a MALFORMED catalog -> MUST succeed without INVALID_INPUT!
    const coldDispatcher = new ToolsSandboxDispatcher({
        providers: providers.asReadOnlyView(),
        authority,
        journal,
        writerLeases,
        ownerId: "worker-m2-b",
    });
    const malformedCatalog = { ref: "", digest: "malformed-not-sha256", tools: [{ name: "", inputSchema: "not-an-object" }] };
    const chunk = await coldDispatcher.readOutput({
        sessionId,
        role: "agent",
        handle: inv.outputHandle,
        offset: 0,
        limit: 16,
        catalog: malformedCatalog,
    });
    assert.equal(Buffer.from(chunk).toString("utf8"), "M".repeat(16));

    // The portal asks about its open write with a MALFORMED catalog -> MUST also succeed!
    const controlChannel = createToolsSandboxControlChannel({
        providers: providers.asReadOnlyView(),
        authority,
        journal,
        writerLeases,
        ownerId: "portal-m2",
    });
    const sbLive = await authority.getToolsSandbox(sandboxId);
    await journal.recordPending({
        sandboxId,
        sessionId,
        lifetimeId: "life-m2",
        role: "control",
        callId: "m2-ctrl-open",
        turnId: null,
        sourceCallId: "s-m2-ctrl",
        toolName: "workspace_git",
        executionClass: "write",
        inputHash: "c".repeat(64),
        pinnedContext: { catalogDigest: goodCatalog.digest, checkoutRefs: ["chk:m2"] },
        allocationId: sbLive.allocationId,
        startId: inv.ref.startId,
        leaseEpoch: 1,
    });
    const asked = await controlChannel.reconcileControlCalls({
        sessionId,
        catalog: malformedCatalog,
    });
    assert.deepEqual([asked.blocked, asked.resolved.map((call) => [call.callId, call.status])], [false, [["m2-ctrl-open", "failed"]]]);
});

test("m3: single force-epoch retry shares start time and attempt counter with first attempt (<= 3 attempts and <= 5s total)", async (t) => {
    const { ToolsSandboxProviderError } = await import("../../dist/index.js");
    const baseProvider = new SupervisedProcessToolsSandboxProvider();
    let probeActive = false;
    const probeResponses = [
        new ToolsSandboxProviderError({ code: "SANDBOX_BUSY", retryable: true, retryAfterMs: 50, message: "busy-1" }),
        new ToolsSandboxProviderError({ code: "CATALOG_MISMATCH", retryable: false, message: "stale-catalog" }),
        new ToolsSandboxProviderError({ code: "SANDBOX_BUSY", retryable: true, retryAfterMs: 50, message: "busy-2" }),
        new ToolsSandboxProviderError({ code: "SANDBOX_BUSY", retryable: true, retryAfterMs: 50, message: "busy-3-should-never-run" }),
    ];
    let probeCalls = 0;
    const provider = {
        id: baseProvider.id,
        listProfiles: () => baseProvider.listProfiles(),
        releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
        async acquire(req) {
            if (probeActive) {
                const idx = probeCalls;
                probeCalls += 1;
                throw probeResponses[Math.min(idx, probeResponses.length - 1)];
            }
            return baseProvider.acquire(req);
        },
    };
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

    const sessionId = "sess-m3";
    const sandboxId = "sbx-m3";
    authority.registerDedicatedSandbox({
        sandboxId,
        ownerId: "entra:ana",
        providerId: provider.id,
        profileId: "proc-runtime24",
        profileRevision: "r1",
    });
    authority.bindSession({ sessionId, lifetimeId: "life-m3", kind: "dedicated", sandboxId });
    t.after(async () => {
        const sb = await authority.getToolsSandbox(sandboxId);
        if (sb?.allocationId) {
            await baseProvider.stop({
                binding: {
                    sandboxId: sb.sandboxId,
                    allocationId: sb.allocationId,
                    providerId: sb.providerId,
                    profileId: sb.profileId,
                    profileRevision: sb.profileRevision,
                    ownerId: sb.ownerId,
                    lifetime: sb.lifetime,
                },
            }).catch(() => {});
        }
    });

    const tools = [{ name: "echo", inputSchema: { type: "object" } }];
    const catalog = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(tools), tools };

    const w1 = new ToolsSandboxDispatcher({ providers: providers.asReadOnlyView(), authority, journal, writerLeases, ownerId: "worker-m3" });
    await w1.invoke({
        sessionId, role: "agent", callId: "m3-init", turnId: "0.0", sourceCallId: "s-m3-0",
        name: "echo", arguments: { ok: true }, executionClass: "read", catalog,
    });
    await w1.notifyDehydrated(sessionId);

    const wCold = new ToolsSandboxDispatcher({ providers: providers.asReadOnlyView(), authority, journal, writerLeases, ownerId: "worker-m3" });
    probeActive = true;
    await assert.rejects(
        () => wCold.invoke({
            sessionId, role: "agent", callId: "m3-probe", turnId: "0.1", sourceCallId: "s-m3-1",
            name: "echo", arguments: { ok: true }, executionClass: "read", catalog,
        }),
        (err) => err instanceof ToolsSandboxProviderError && err.code === "SANDBOX_BUSY",
    );
    assert.equal(probeCalls, 3, "m3: shared attempt counter across first attempt + single force-epoch retry must cap at 3 total attempts");
});

test("sm3m1: look-alike cross-bundle branded INVALID_INPUT error from invoke is recognized via isToolsSandboxError as pre-start refusal", async (t) => {
    const baseProvider = new SupervisedProcessToolsSandboxProvider();
    const SERVICE_BRAND = Symbol.for("pilotswarm.toolsSandbox.serviceError");
    const provider = {
        id: baseProvider.id,
        listProfiles: () => baseProvider.listProfiles(),
        releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
        async acquire(req) {
            const acq = await baseProvider.acquire(req);
            const inner = acq.sandbox;
            return {
                ...acq,
                sandbox: {
                    ...inner,
                    async invoke(call, sig) {
                        if (call.callId === "sm3m1-branded-refuse") {
                            // Cross-bundle look-alike error: NOT instanceof ToolsSandboxError, carries brand symbol.
                            const crossBundleErr = new Error("cross-bundle INVALID_INPUT refusal");
                            crossBundleErr.code = "INVALID_INPUT";
                            crossBundleErr.retryable = false;
                            Object.defineProperty(crossBundleErr, SERVICE_BRAND, { value: true, enumerable: false });
                            throw crossBundleErr;
                        }
                        return inner.invoke(call, sig);
                    },
                },
            };
        },
    };
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

    const sessionId = "sess-sm3m1";
    const sandboxId = "sbx-sm3m1";
    authority.registerDedicatedSandbox({
        sandboxId,
        ownerId: "entra:ana",
        providerId: provider.id,
        profileId: "proc-runtime24",
        profileRevision: "r1",
    });
    authority.bindSession({ sessionId, lifetimeId: "life-sm3m1", kind: "dedicated", sandboxId });
    t.after(async () => {
        const sb = await authority.getToolsSandbox(sandboxId);
        if (sb?.allocationId) {
            await baseProvider.stop({
                binding: {
                    sandboxId: sb.sandboxId,
                    allocationId: sb.allocationId,
                    providerId: sb.providerId,
                    profileId: sb.profileId,
                    profileRevision: sb.profileRevision,
                    ownerId: sb.ownerId,
                    lifetime: sb.lifetime,
                },
            }).catch(() => {});
        }
    });

    const dispatcher = new ToolsSandboxDispatcher({
        providers: providers.asReadOnlyView(),
        authority,
        journal,
        writerLeases,
        ownerId: "worker-sm3m1",
    });
    const tools = [{ name: "echo", inputSchema: { type: "object" } }];
    const catalog = { ref: "proc-runtime24:r1:v2", digest: computeToolsSandboxCatalogDigest(tools), tools };
    const workspace = {
        workspaceRef: "ws:sm3m1",
        revision: "wrev-1",
        folders: [{ name: "work", sourceRef: "src:sm3m1", checkoutRef: "chk:sm3m1", readOnly: false, required: true }],
        workingDirectory: { folder: "work", relativePath: "" },
    };

    await assert.rejects(
        () => dispatcher.invoke({
            sessionId,
            role: "agent",
            callId: "sm3m1-branded-refuse",
            turnId: "0.0",
            sourceCallId: "s-sm3m1",
            name: "echo",
            arguments: { x: 1 },
            executionClass: "write",
            catalog,
            workspace,
        }),
        (err) => err && err.code === "INVALID_INPUT",
    );
    const row = await journal.getCall({ sandboxId, lifetimeId: "life-sm3m1", role: "agent", callId: "sm3m1-branded-refuse" });
    assert.equal(row?.status, "failed", "sm3m1: cross-bundle branded INVALID_INPUT must mark journal failed");
    assert.equal(row?.jobTreeState, "exited");
    assert.equal((await writerLeases.list(["chk:sm3m1"])).length, 0, "sm3m1: checkout writer lease must be released");
});





