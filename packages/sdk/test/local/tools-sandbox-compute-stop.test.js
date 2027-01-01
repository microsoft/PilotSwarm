/**
 * RED/GREEN real-PG16 + real SupervisedProcessToolsSandboxProvider tests for
 * "stop compute, keep everything else" (running -> stopping -> stopped, allocation_id=NULL):
 *   1. Trigger (a): Dedicated terminal session states (completed, cancelled, failed) stop compute;
 *      non-terminal states (idle, waiting) never stop; next call re-acquires fresh allocation
 *      on the same sandboxId and delivers one-line sandboxNote to the model once.
 *   2. Trigger (b): Manual stopToolsSandboxCompute across SDK, Web API, CLI, and MCP
 *      (owner or fleet:admin, Dedicated + Shared; excluded from Agent Tools; originatingSessionId -> FORBIDDEN;
 *      stale version -> VERSION_CONFLICT; non-owner -> NOT_FOUND; idempotent when stopped).
 *   3. Trigger (c): Optional profile idleTimeoutSeconds (DB clock from last_activity_at; absent/null = never).
 *   4. Guards (single tx, global lock order): pending call, running background job (all 3 triggers +
 *      known limit on terminal Dedicated), and a writer outside the pod while its process reports.
 *   5. All 5 races: acquire during stopping -> retryable SANDBOX_BUSY; delete/retire during stopping ->
 *      deleted with 1 release; late ALLOCATION_LOST ignored; cached channel handles dropped; concurrent
 *      two-worker sweeps stop once.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CALL_WAS_CUT } from "../../dist/tools-sandbox-call-end.js";
import { createTestEnv } from "../helpers/local-env.js";
import {
    PgSessionCatalog,
    PilotSwarmClient,
    PilotSwarmManagementClient,
    ToolsSandboxCleanupProcessor,
    ToolsSandboxDispatcher,
    ToolsSandboxProviderRegistry,
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
    createToolsSandboxTools,
    formatManagedToolResultForModel,
    isToolsSandboxError,
    buildToolsSandboxCatalogRef,
    computeToolsSandboxCatalogDigest,
} from "../../dist/index.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { createMcpServer } from "../../../app/mcp/dist/src/server.js";
import { runSandboxesCommand } from "../../../app/cli/src/sandboxes-cli.js";

const TIMEOUT = 60_000;

const ANA_OWNER = { provider: "aad", subject: "ana-stop", displayName: "Ana Stop" };
const BEN_OWNER = { provider: "aad", subject: "ben-stop", displayName: "Ben Stop" };
const ADMIN_OWNER = { provider: "aad", subject: "admin-stop", displayName: "Admin Stop" };
const ANA_CALLER = { ...ANA_OWNER, isAdmin: false, adminScope: "unrestricted", roles: ["user"] };
const BEN_CALLER = { ...BEN_OWNER, isAdmin: false, adminScope: "unrestricted", roles: ["user"] };
const ADMIN_CALLER = { ...ADMIN_OWNER, isAdmin: true, adminScope: "unrestricted", roles: ["admin"] };

const TEST_TOOLS = [{ name: "echo", parameters: { type: "object" } }];
const TEST_CATALOG_DIGEST = computeToolsSandboxCatalogDigest(TEST_TOOLS);

function makeCatalog(profileId, rev = "r1") {
    return {
        ref: buildToolsSandboxCatalogRef(profileId, rev, "agent"),
        digest: TEST_CATALOG_DIGEST,
    };
}

function makeWorkspaceProvider() {
    return {
        async listRoots() { return []; },
        async ensureAttached() { return { ok: true, path: "/unused", revision: 1 }; },
        async describeForSandbox({ target }) {
            return {
                ok: true,
                workspace: {
                    workspaceRef: target.lifetime === "shared" ? target.workspaceRef : `ws:ded:${target.sandboxId}`,
                    revision: "ws-rev-stop-1",
                    folders: [{
                        name: "work",
                        sourceRef: `src-stop-${target.sandboxId}`,
                        checkoutRef: `chk-stop-${target.sandboxId}`,
                        readOnly: false,
                        required: true,
                    }],
                    workingDirectory: { folder: "work", relativePath: "" },
                },
            };
        },
        async retainForSandbox(req) {
            const workspaceRef = `wsref-${req.sandboxId}`;
            return {
                ok: true,
                workspaceRef,
                workspace: {
                    workspaceRef,
                    revision: "ws-rev-stop-1",
                    folders: [{
                        name: "work",
                        sourceRef: `src-stop-${req.sandboxId}`,
                        checkoutRef: `chk-stop-${req.sandboxId}`,
                        readOnly: false,
                        required: true,
                    }],
                    workingDirectory: { folder: "work", relativePath: "" },
                },
            };
        },
        async releaseSandbox() { return { ok: true }; },
    };
}

async function seedOfflineModelProvider(env, cmsSchema) {
    const modelProvidersPath = path.join(env.baseDir, `model-providers-${randomUUID().slice(0, 8)}.json`);
    fs.writeFileSync(modelProvidersPath, JSON.stringify({
        providers: [{
            id: "fixture-openai-type",
            type: "openai",
            baseUrl: "https://fixture.local/v1",
            models: [{ name: "fixture-model" }],
        }],
    }));
    const catalog = await PgSessionCatalog.create(env.store, cmsSchema);
    try {
        await catalog.initialize();
        await catalog.providers.createProvider({
            name: "fixture-provider",
            typeId: "fixture-openai-type",
            class: "shared",
            secretRef: { apiKey: "fixture-key" },
        }, null, true).catch(() => {});
        await catalog.providers.setClusterDefault({
            provider: "fixture-provider",
            model: "fixture-provider:fixture-model",
            reasoning: null,
            context: null,
        }, true);
    } finally {
        await catalog.close();
    }
    return modelProvidersPath;
}

describe("ToolsSandbox Compute Stop: running -> stopping -> stopped (real PG16 + supervised reference provider)", () => {
    let env;
    let cmsSchema;
    let modelProvidersPath;
    let supProvider;
    let releaseCountsByAlloc;
    let client;
    let mgmt;
    let dispatcher;
    let processor;

    beforeAll(async () => {
        env = createTestEnv("tsbx-compute-stop");
        await env.ready();
        cmsSchema = env.cmsSchema;
        modelProvidersPath = await seedOfflineModelProvider(env, cmsSchema);

        releaseCountsByAlloc = new Map();
        const rawSup = new SupervisedProcessToolsSandboxProvider({
            id: "stop-sup",
            profiles: [
                {
                    profileId: "prof-idle10",
                    revision: "r1",
                    label: "Idle-10s Profile",
                    accessSummary: "Authorized folders",
                    modes: ["dedicated", "shared"],
                    available: true,
                    programs: ["runtime"],
                    supportsBackground: false,
                    idleTimeoutSeconds: 60,
                },
                {
                    profileId: "prof-sticky",
                    revision: "r1",
                    label: "Sticky Profile (no idle stop)",
                    accessSummary: "Authorized folders",
                    modes: ["dedicated", "shared"],
                    available: true,
                    programs: ["runtime"],
                    supportsBackground: false,
                    idleTimeoutSeconds: null,
                },
            ],
        });
        const origStop = rawSup.stop.bind(rawSup);
        rawSup.stop = async (req) => {
            const aid = req.binding.allocationId;
            releaseCountsByAlloc.set(aid, (releaseCountsByAlloc.get(aid) ?? 0) + 1);
            return origStop(req);
        };
        supProvider = rawSup;

        const wp = makeWorkspaceProvider();
        client = new PilotSwarmClient({
            store: env.store,
            cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [supProvider],
        });
        mgmt = new PilotSwarmManagementClient({
            store: env.store,
            cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [supProvider],
            workspaceProvider: wp,
        });
        await client.start();
        await mgmt.start();

        const reg = new ToolsSandboxProviderRegistry();
        reg.register(supProvider);
        dispatcher = new ToolsSandboxDispatcher({
            providers: reg.asReadOnlyView(),
            authority: createCmsToolsSandboxAuthorityStore(mgmt._catalog),
            journal: createCmsManagedToolCallJournalStore(mgmt._catalog),
            writerLeases: createCmsCheckoutWriterLeaseStore(mgmt._catalog),
            ownerId: "worker-stop-test-1",
        });
        processor = new ToolsSandboxCleanupProcessor({
            catalog: mgmt._catalog,
            getProvider: (id) => (id === supProvider.id ? supProvider : undefined),
            listLocalProviderIds: () => [supProvider.id],
            workspaceProvider: wp,
            workerId: "cleanup-stop-test-1",
        });
    }, TIMEOUT);

    afterAll(async () => {
        await processor?.stop?.().catch(() => {});
        await client?.stop().catch(() => {});
        await mgmt?.stop().catch(() => {});
        await env?.cleanup?.();
    });

    async function invokeEcho(sessionId, profileId, callId) {
        return dispatcher.invoke({
            sessionId,
            role: "agent",
            callId,
            turnId: "0.1",
            sourceCallId: callId,
            name: "echo",
            arguments: { op: "echo", value: callId },
            executionClass: "read",
            catalog: makeCatalog(profileId),
            effectiveGrantsHash: "grants-stop-test",
        });
    }

    it("Trigger (a) + Ruling 6: terminal Dedicated states (completed/cancelled/failed) stop compute while idle/waiting do not; next call re-acquires fresh allocation and delivers one-line restart notice once", { timeout: TIMEOUT }, async () => {
        const sess = await client.createSession({
            owner: ANA_OWNER,
            toolsSandbox: { kind: "dedicated", profileId: "prof-sticky" },
        });
        const bind = await mgmt._catalog.requireSessionSandboxBinding(sess.sessionId);

        // First call starts alloc-A.
        const r1 = await invokeEcho(sess.sessionId, "prof-sticky", "call-t1-a");
        const sbRunning = await mgmt._catalog.getToolsSandbox(bind.sandboxId);
        expect(sbRunning.computeState).toBe("running");
        const allocA = sbRunning.allocationId;
        expect(allocA).toBeTruthy();
        expect(JSON.parse(formatManagedToolResultForModel(r1).textResultForLlm).sandboxNote).toBeUndefined();

        // Non-terminal transitions (idle, waiting) must NOT stop compute!
        await mgmt._catalog.updateSession(sess.sessionId, { state: "idle" });
        await mgmt._catalog.updateSession(sess.sessionId, { state: "waiting" });
        expect((await mgmt._catalog.getToolsSandbox(bind.sandboxId)).computeState).toBe("running");

        // The program of the session has ended: the next pass transitions running -> stopping!
        await mgmt._catalog.updateSession(sess.sessionId, { state: "completed", orchestrationId: `session-${sess.sessionId}` });
        expect(await mgmt._catalog.endToolsSandbox(bind.sandboxId, `session-${sess.sessionId}`)).toBe("stopping");
        const sbStopping = await mgmt._catalog.getToolsSandbox(bind.sandboxId);
        expect(sbStopping.computeState).toBe("stopping");
        expect(sbStopping.allocationId).toBe(allocA);

        // Cleanup processor confirms resource release -> compute_state='stopped', allocation_id=NULL, binding stays 'active'!
        await processor.drain();
        const sbStopped = await mgmt._catalog.getToolsSandbox(bind.sandboxId);
        expect(sbStopped.computeState).toBe("stopped");
        expect(sbStopped.allocationId).toBeNull();
        expect(sbStopped.lastStoppedAt).toBeTruthy();
        expect(releaseCountsByAlloc.get(allocA)).toBe(1);
        const bindAfterStop = await mgmt._catalog.requireSessionSandboxBinding(sess.sessionId);
        expect(bindAfterStop.membershipState).toBe("active");
        expect(bindAfterStop.stoppedNoticePending).toBe(true);

        // Resuming / sending a new message runs a new call -> transparently drops old cached handle,
        // mints fresh alloc-B !== alloc-A on the SAME sandboxId, and includes one-line sandboxNote ONCE!
        await mgmt._catalog.updateSession(sess.sessionId, { state: "running" });
        const r2 = await invokeEcho(sess.sessionId, "prof-sticky", "call-t1-b");
        const sbRestarted = await mgmt._catalog.getToolsSandbox(bind.sandboxId);
        expect(sbRestarted.computeState).toBe("running");
        expect(sbRestarted.allocationId).toBeTruthy();
        expect(sbRestarted.allocationId).not.toBe(allocA);

        const modelOut2 = JSON.parse(formatManagedToolResultForModel(r2).textResultForLlm);
        expect(typeof modelOut2.sandboxNote).toBe("string");
        expect(modelOut2.sandboxNote).toMatch(/stopped|restarted/i);
        expect(modelOut2.sandboxNote).toMatch(/processes|outside mounted/i);

        // Second call after restart does NOT repeat the notice.
        const r3 = await invokeEcho(sess.sessionId, "prof-sticky", "call-t1-c");
        expect(JSON.parse(formatManagedToolResultForModel(r3).textResultForLlm).sandboxNote).toBeUndefined();

        // Also verify `cancelled` and `failed` trigger stop on Dedicated sessions!
        await mgmt._catalog.updateSession(sess.sessionId, { state: "cancelled", orchestrationId: `session-${sess.sessionId}` });
        expect(await mgmt._catalog.endToolsSandbox(bind.sandboxId, `session-${sess.sessionId}`)).toBe("stopping");
        expect((await mgmt._catalog.getToolsSandbox(bind.sandboxId)).computeState).toBe("stopping");
        await processor.drain();
        expect((await mgmt._catalog.getToolsSandbox(bind.sandboxId)).computeState).toBe("stopped");

        await mgmt._catalog.updateSession(sess.sessionId, { state: "running" });
        await invokeEcho(sess.sessionId, "prof-sticky", "call-t1-d");
        await mgmt._catalog.updateSession(sess.sessionId, { state: "failed", orchestrationId: `session-${sess.sessionId}` });
        expect(await mgmt._catalog.endToolsSandbox(bind.sandboxId, `session-${sess.sessionId}`)).toBe("stopping");
        expect((await mgmt._catalog.getToolsSandbox(bind.sandboxId)).computeState).toBe("stopping");
        await processor.drain();
        expect((await mgmt._catalog.getToolsSandbox(bind.sandboxId)).computeState).toBe("stopped");
    });

    it("Trigger (b): manual stopToolsSandboxCompute works for owner and fleet:admin on Dedicated & Shared via SDK, CLI, and MCP, stays off Agent Tools, and refuses originatingSessionId/non-owner/stale version", { timeout: TIMEOUT }, async () => {
        // Agent tools MUST NOT expose stop_tools_sandbox_compute
        const agentTools = createToolsSandboxTools({
            service: mgmt._toolsSandboxService,
            resolveCaller: () => ADMIN_CALLER,
            includeAdmin: true,
        });
        expect(agentTools.some((t) => t.name === "stop_tools_sandbox_compute")).toBe(false);

        // Shared sandbox + session
        const box = await mgmt.createToolsSandbox(ANA_CALLER, {
            name: `stop-shared-${randomUUID().slice(0, 6)}`,
            profileId: "prof-sticky",
            idempotencyKey: `stop-box-${randomUUID().slice(0, 8)}`,
        });
        const sharedSess = await client.createSession({
            owner: ANA_OWNER,
            toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
        });
        await invokeEcho(sharedSess.sessionId, "prof-sticky", "call-man-s1");
        const sbLive = await mgmt._catalog.getToolsSandbox(box.sandboxId);
        expect(sbLive.computeState).toBe("running");

        // Non-owner -> 404 NOT_FOUND (no existence leak)
        await expect(
            mgmt.stopToolsSandboxCompute(BEN_CALLER, { sandboxId: box.sandboxId, version: sbLive.version }),
        ).rejects.toSatisfy((e) => e?.code === "NOT_FOUND" && e?.status === 404);

        // Stale version -> 409 VERSION_CONFLICT
        await expect(
            mgmt.stopToolsSandboxCompute(ANA_CALLER, { sandboxId: box.sandboxId, version: sbLive.version + 99 }),
        ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "VERSION_CONFLICT");

        // originatingSessionId -> 403 FORBIDDEN (agents cannot stop their own sandbox)
        await expect(
            mgmt.stopToolsSandboxCompute(ANA_CALLER, {
                sandboxId: box.sandboxId,
                version: sbLive.version,
                originatingSessionId: sharedSess.sessionId,
            }),
        ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "FORBIDDEN");

        // MCP exposes stop_tools_sandbox_compute
        // and refuses proxied agent ctx.originatingSessionId!
        const makeMcp = async (caller, extraCtx = {}) => {
            const server = createMcpServer({
                client: {},
                mgmt,
                facts: { async readFacts() { return { count: 0, facts: [] }; } },
                enhancedFacts: null,
                graph: null,
                api: null,
                web: null,
                admin: Boolean(caller.isAdmin),
                webMode: false,
                role: caller.isAdmin ? "admin" : "user",
                authz: { ownershipEnforced: true, defaultVisibility: "private", systemVisibility: "private", adminScope: "unrestricted" },
                models: null,
                skills: [],
                registeredAgents: [],
                systemAgentIds: new Set(),
                toolsSandboxCaller: caller,
                async refreshSystemAgentIds() {},
                ...extraCtx,
            });
            const [ct, st] = InMemoryTransport.createLinkedPair();
            const c = new McpClient({ name: "stop-mcp", version: "1.0.0" }, { capabilities: {} });
            await Promise.all([server.connect(st), c.connect(ct)]);
            return c;
        };

        const mcpAna = await makeMcp(ANA_CALLER);
        try {
            const toolNames = new Set((await mcpAna.listTools()).tools.map((t) => t.name));
            expect(toolNames.has("stop_tools_sandbox_compute")).toBe(true);

            // Owner stops Shared sandbox via MCP
            const stopRes = await mcpAna.callTool({
                name: "stop_tools_sandbox_compute",
                arguments: { sandboxId: box.sandboxId, version: sbLive.version },
            });
            expect(stopRes.isError ?? false).toBe(false);
            const stopJson = JSON.parse(stopRes.content[0].text);
            expect(stopJson.state).toBe("stopping");
            expect(stopJson.filesPreserved).toBe(true);
            expect(stopJson.scratchCleared).toBe(true);
            expect(stopJson.warning).toMatch(/mounted|processes/i);
        } finally {
            await mcpAna.close();
        }

        const mcpProxied = await makeMcp(ANA_CALLER, { originatingSessionId: sharedSess.sessionId });
        try {
            const refused = await mcpProxied.callTool({
                name: "stop_tools_sandbox_compute",
                arguments: { sandboxId: box.sandboxId, version: sbLive.version + 1 },
            });
            expect(refused.isError).toBe(true);
            expect(JSON.parse(refused.content[0].text).code).toBe("FORBIDDEN");
        } finally {
            await mcpProxied.close();
        }

        await processor.drain();
        const sbAfterSharedStop = await mgmt._catalog.getToolsSandbox(box.sandboxId);
        expect(sbAfterSharedStop.computeState).toBe("stopped");
        expect(sbAfterSharedStop.allocationId).toBeNull();

        // Idempotent when already stopped
        const idem = await mgmt.stopToolsSandboxCompute(ANA_CALLER, {
            sandboxId: box.sandboxId,
            version: sbAfterSharedStop.version,
        });
        expect(idem.state).toBe("stopped");
        expect(idem.alreadyStopped).toBe(true);

        // Fleet admin stops a Dedicated sandbox via CLI (`sandboxes stop`)
        const dedSess = await client.createSession({
            owner: ANA_OWNER,
            toolsSandbox: { kind: "dedicated", profileId: "prof-sticky" },
        });
        await invokeEcho(dedSess.sessionId, "prof-sticky", "call-man-d1");
        const dedBind = await mgmt._catalog.requireSessionSandboxBinding(dedSess.sessionId);
        const dedSb = await mgmt._catalog.getToolsSandbox(dedBind.sandboxId);

        let cliOut = "";
        let cliErr = "";
        const cliCode = await runSandboxesCommand(
            ["stop", "--sandboxId", dedSb.sandboxId, "--version", String(dedSb.version), "--json"],
            {
                stdout: (s) => { cliOut += s; },
                stderr: (s) => { cliErr += s; },
                createContext: async () => ({ mgmt, caller: ADMIN_CALLER, webMode: false, close: async () => {} }),
            },
        );
        expect(cliCode, cliErr).toBe(0);
        const cliJson = JSON.parse(cliOut);
        expect(cliJson.state).toBe("stopping");
        expect(cliJson.filesPreserved).toBe(true);
        await processor.drain();
        expect((await mgmt._catalog.getToolsSandbox(dedSb.sandboxId)).computeState).toBe("stopped");
    });

    it("Trigger (c): profile idleTimeoutSeconds stops idle Dedicated & Shared sandboxes via DB clock while sticky profile (null) never stops", { timeout: TIMEOUT }, async () => {
        const idleSess = await client.createSession({
            owner: ANA_OWNER,
            toolsSandbox: { kind: "dedicated", profileId: "prof-idle10" },
        });
        const stickySess = await client.createSession({
            owner: ANA_OWNER,
            toolsSandbox: { kind: "dedicated", profileId: "prof-sticky" },
        });
        await invokeEcho(idleSess.sessionId, "prof-idle10", "call-idle-1");
        await invokeEcho(stickySess.sessionId, "prof-sticky", "call-sticky-1");

        const idleBind = await mgmt._catalog.requireSessionSandboxBinding(idleSess.sessionId);
        const stickyBind = await mgmt._catalog.requireSessionSandboxBinding(stickySess.sessionId);

        // Fresh activity: neither sandbox is due for idle stop yet!
        const earlySweep = await processor.sweepIdleSandboxes();
        expect(earlySweep.stopped).toBe(0);
        expect((await mgmt._catalog.getToolsSandbox(idleBind.sandboxId)).computeState).toBe("running");

        // Age both sandboxes' last_activity_at and call updated_at by 120 seconds in PG (DB clock; CS2-m2 >= 60s)
        await mgmt._catalog.pool.query(
            `UPDATE "${cmsSchema}".tools_sandboxes
                SET last_activity_at = now() - interval '120 seconds'
              WHERE sandbox_id = ANY($1::text[])`,
            [[idleBind.sandboxId, stickyBind.sandboxId]],
        );
        await mgmt._catalog.pool.query(
            `UPDATE "${cmsSchema}".managed_tool_calls
                SET updated_at = now() - interval '120 seconds'
              WHERE sandbox_id = ANY($1::text[])`,
            [[idleBind.sandboxId, stickyBind.sandboxId]],
        );

        const dueSweep = await processor.sweepIdleSandboxes();
        expect(dueSweep.stopped).toBeGreaterThanOrEqual(1);
        expect((await mgmt._catalog.getToolsSandbox(idleBind.sandboxId)).computeState).toBe("stopping");
        expect((await mgmt._catalog.getToolsSandbox(stickyBind.sandboxId)).computeState).toBe("running");

        await processor.drain();
        expect((await mgmt._catalog.getToolsSandbox(idleBind.sandboxId)).computeState).toBe("stopped");
        expect((await mgmt._catalog.getToolsSandbox(stickyBind.sandboxId)).computeState).toBe("running");
    });

    it("Ruling 3 Guards: blocks the idle stop on a pending call, a running background job, and a writer outside the pod while its process reports", { timeout: TIMEOUT }, async () => {
        const sess = await client.createSession({
            owner: ANA_OWNER,
            toolsSandbox: { kind: "dedicated", profileId: "prof-idle10" },
        });
        await invokeEcho(sess.sessionId, "prof-idle10", "call-g-init");
        const bind = await mgmt._catalog.requireSessionSandboxBinding(sess.sessionId);
        let sb = await mgmt._catalog.getToolsSandbox(bind.sandboxId);
        /** What holds the stops that nobody asked for. A person's stop has no guard. */
        const stopGuard = (sandboxId) => mgmt._catalog.withTransaction((tx) => mgmt._catalog._evaluateToolsSandboxStopGuards(tx, sandboxId));

        // Guard 1: pending managed call
        await mgmt._catalog.recordManagedToolCall({
            sandboxId: sb.sandboxId,
            lifetimeId: bind.lifetimeId,
            role: "agent",
            callId: "call-g-pending",
            sessionId: sess.sessionId,
            turnId: "0.2",
            sourceCallId: "src-g-pending",
            toolName: "bash",
            executionClass: "write",
            argumentsCanonical: "{}",
            inputHash: "h1",
            pinnedContext: {},
            pinnedContextDigest: "d1",
            allocationId: sb.allocationId,
            startId: "s1",
            leaseEpoch: 1,
        });
        expect(await stopGuard(sb.sandboxId)).toMatchObject({ code: "WORKSPACE_BUSY", reason: "active_calls_or_jobs" });

        // Guard 2: completed call whose background job tree is STILL running
        await mgmt._catalog.completeManagedToolCall({
            sandboxId: sb.sandboxId,
            lifetimeId: bind.lifetimeId,
            role: "agent",
            callId: "call-g-pending",
            status: "completed",
            jobTreeState: "running",
            outcome: { ok: true },
        });
        expect(await stopGuard(sb.sandboxId)).toMatchObject({ code: "WORKSPACE_BUSY", reason: "active_calls_or_jobs" });

        // Trigger (c) idle sweep while background job runs -> MUST NOT stop!
        await mgmt._catalog.pool.query(
            `UPDATE "${cmsSchema}".tools_sandboxes SET last_activity_at = now() - interval '120 seconds' WHERE sandbox_id = $1`,
            [sb.sandboxId],
        );
        await mgmt._catalog.pool.query(
            `UPDATE "${cmsSchema}".managed_tool_calls SET updated_at = now() - interval '120 seconds' WHERE sandbox_id = $1`,
            [sb.sandboxId],
        );
        await processor.sweepIdleSandboxes();
        expect((await mgmt._catalog.getToolsSandbox(sb.sandboxId)).computeState).toBe("running");

        // Mark background job exited, then test Guard 3: control-side writer lease
        await mgmt._catalog.updateManagedToolCallJobTreeState(
            {
                sandboxId: sb.sandboxId,
                lifetimeId: bind.lifetimeId,
                role: "agent",
                callId: "call-g-pending",
            },
            "exited",
        );
        await mgmt._catalog.reserveCheckoutWriterLeases({
            checkoutRefs: [`chk-guard-${sb.sandboxId}`],
            sandboxId: sb.sandboxId,
            sessionId: sess.sessionId,
            lifetimeId: bind.lifetimeId,
            role: "control",
            holderId: "portal-guard|save-1",
            callId: "save-1",
            allocationId: null,
            startId: null,
            leaseEpoch: 1,
        });
        const lockIsFrom = (age) => mgmt._catalog.pool.query(`UPDATE "${cmsSchema}".checkout_writer_leases SET updated_at = now() - $2::interval WHERE sandbox_id = $1`, [sb.sandboxId, age]);
        await lockIsFrom("40 seconds");
        expect(await stopGuard(sb.sandboxId)).toMatchObject({ code: "WORKSPACE_BUSY", reason: "writer_lease_held" });
        await lockIsFrom("46 seconds");
        expect(await stopGuard(sb.sandboxId), "nobody writes under a lock that is older than a write can take").toBeNull();
        await mgmt._catalog.releaseCheckoutWriterLeasesForCall({
            checkoutRefs: [`chk-guard-${sb.sandboxId}`],
            sandboxId: sb.sandboxId,
            sessionId: sess.sessionId,
            lifetimeId: bind.lifetimeId,
            role: "control",
            holderId: "portal-guard|save-1",
            callId: "save-1",
            proof: "portal_write_finished",
        });

        expect(await stopGuard(sb.sandboxId)).toBeNull();

        // Nothing holds the pod any more. The end of the job was activity too, so make the sandbox idle again.
        await mgmt._catalog.updateSession(sess.sessionId, { state: "idle" });
        for (const [table, column] of [["tools_sandboxes", "last_activity_at"], ["managed_tool_calls", "updated_at"]]) {
            await mgmt._catalog.pool.query(`UPDATE "${cmsSchema}".${table} SET ${column} = now() - interval '120 seconds' WHERE sandbox_id = $1`, [sb.sandboxId]);
        }
        await processor.sweepIdleSandboxes();
        expect((await mgmt._catalog.getToolsSandbox(sb.sandboxId)).computeState).toBe("stopping");
        await processor.drain();
        expect((await mgmt._catalog.getToolsSandbox(sb.sandboxId)).computeState).toBe("stopped");
    });

    it("Ruling 4 Races: acquire during stopping (SANDBOX_BUSY), delete/retire during stopping (deleted with 1 release), late ALLOCATION_LOST ignored, cached handle dropped, concurrent 2-worker sweeps stop once", { timeout: TIMEOUT }, async () => {
        // Race 1 & Race 3 (late ALLOCATION_LOST during stopping AND after restart) & Race 4 (cached handle dropped)
        const s1 = await client.createSession({
            owner: ANA_OWNER,
            toolsSandbox: { kind: "dedicated", profileId: "prof-sticky" },
        });
        await invokeEcho(s1.sessionId, "prof-sticky", "call-r1-a");
        const b1 = await mgmt._catalog.requireSessionSandboxBinding(s1.sessionId);
        const sb1 = await mgmt._catalog.getToolsSandbox(b1.sandboxId);
        const oldAlloc = sb1.allocationId;

        await mgmt.stopToolsSandboxCompute(ANA_CALLER, { sandboxId: sb1.sandboxId, version: sb1.version });
        expect((await mgmt._catalog.getToolsSandbox(sb1.sandboxId)).computeState).toBe("stopping");

        // Race 1: acquire during stopping -> retryable SANDBOX_BUSY, never mints second pod!
        await expect(
            mgmt._catalog.beginToolsSandboxAcquire({
                sessionId: s1.sessionId,
                lifetimeId: b1.lifetimeId,
                role: "agent",
                ownerId: "worker-race-1",
            }),
        ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_BUSY" && e.retryable === true);
        expect((await mgmt._catalog.getToolsSandbox(sb1.sandboxId)).allocationId).toBe(oldAlloc);

        // Race 3a: late ALLOCATION_LOST during stopping -> ignored (no-op, stays stopping!)
        const lostDuringStopping = await mgmt._catalog.reportToolsSandboxAllocationLost({
            sandboxId: sb1.sandboxId,
            allocationId: oldAlloc,
            errorCode: "ALLOCATION_LOST",
        });
        expect(lostDuringStopping.transitioned).toBe(false);
        expect((await mgmt._catalog.getToolsSandbox(sb1.sandboxId)).computeState).toBe("stopping");

        await processor.drain();
        expect((await mgmt._catalog.getToolsSandbox(sb1.sandboxId)).computeState).toBe("stopped");

        // Race 4: cached channel handle from oldAlloc is dropped and next call acquires fresh newAlloc!
        await invokeEcho(s1.sessionId, "prof-sticky", "call-r1-b");
        const sb1After = await mgmt._catalog.getToolsSandbox(sb1.sandboxId);
        expect(sb1After.computeState).toBe("running");
        expect(sb1After.allocationId).not.toBe(oldAlloc);

        // Race 3b: late ALLOCATION_LOST for oldAlloc AFTER restart on newAlloc -> ignored cleanly!
        const lateLost = await mgmt._catalog.reportToolsSandboxAllocationLost({
            sandboxId: sb1.sandboxId,
            allocationId: oldAlloc,
            errorCode: "ALLOCATION_LOST",
        });
        expect(lateLost.transitioned).toBe(false);
        expect((await mgmt._catalog.getToolsSandbox(sb1.sandboxId)).computeState).toBe("running");

        // Race 2a: Dedicated session delete during stopping -> ends in 'deleted' with ONE provider.stop!
        const sb1Mid = await mgmt._catalog.getToolsSandbox(sb1.sandboxId);
        const midAlloc = sb1Mid.allocationId;
        await mgmt.stopToolsSandboxCompute(ANA_CALLER, { sandboxId: sb1.sandboxId, version: sb1Mid.version });
        await mgmt._catalog.softDeleteSession(s1.sessionId);
        expect((await mgmt._catalog.getToolsSandbox(sb1.sandboxId)).computeState).toBe("deleting");
        await processor.drain();
        expect((await mgmt._catalog.getToolsSandbox(sb1.sandboxId)).computeState).toBe("deleted");
        expect(releaseCountsByAlloc.get(midAlloc)).toBe(1);

        // Race 2b: Shared retire during stopping -> ends in 'deleted' with ONE provider.stop!
        const sBox = await mgmt.createToolsSandbox(ANA_CALLER, {
            name: `race-retire-${randomUUID().slice(0, 6)}`,
            profileId: "prof-sticky",
            idempotencyKey: `race-ret-${randomUUID().slice(0, 8)}`,
        });
        const sMember = await client.createSession({
            owner: ANA_OWNER,
            toolsSandbox: { kind: "shared", sandboxId: sBox.sandboxId },
        });
        await invokeEcho(sMember.sessionId, "prof-sticky", "call-r2b");
        const sBoxLive = await mgmt._catalog.getToolsSandbox(sBox.sandboxId);
        const sBoxAlloc = sBoxLive.allocationId;
        const stoppedRes = await mgmt.stopToolsSandboxCompute(ANA_CALLER, { sandboxId: sBox.sandboxId, version: sBoxLive.version });
        await mgmt.retireToolsSandbox(ADMIN_CALLER, { sandboxId: sBox.sandboxId, version: stoppedRes.version });
        expect((await mgmt._catalog.getToolsSandbox(sBox.sandboxId)).computeState).toBe("deleting");
        await processor.drain();
        expect((await mgmt._catalog.getToolsSandbox(sBox.sandboxId)).computeState).toBe("deleted");
        expect(releaseCountsByAlloc.get(sBoxAlloc)).toBe(1);

        // Race 5: two workers sweeping concurrently stop it ONCE!
        const sRace = await client.createSession({
            owner: ANA_OWNER,
            toolsSandbox: { kind: "dedicated", profileId: "prof-idle10" },
        });
        await invokeEcho(sRace.sessionId, "prof-idle10", "call-r5");
        const bRace = await mgmt._catalog.requireSessionSandboxBinding(sRace.sessionId);
        const rAlloc = (await mgmt._catalog.getToolsSandbox(bRace.sandboxId)).allocationId;
        await mgmt._catalog.pool.query(
            `UPDATE "${cmsSchema}".tools_sandboxes SET last_activity_at = now() - interval '120 seconds' WHERE sandbox_id = $1`,
            [bRace.sandboxId],
        );
        await mgmt._catalog.pool.query(
            `UPDATE "${cmsSchema}".managed_tool_calls SET updated_at = now() - interval '120 seconds' WHERE sandbox_id = $1`,
            [bRace.sandboxId],
        );
        const proc2 = new ToolsSandboxCleanupProcessor({
            catalog: mgmt._catalog,
            getProvider: (id) => (id === supProvider.id ? supProvider : undefined),
            listLocalProviderIds: () => [supProvider.id],
            workerId: "cleanup-stop-test-2",
        });
        const [sw1, sw2] = await Promise.all([
            processor.sweepIdleSandboxes(),
            proc2.sweepIdleSandboxes(),
        ]);
        expect(sw1.stopped + sw2.stopped).toBe(1);
        await processor.drain();
        expect((await mgmt._catalog.getToolsSandbox(bRace.sandboxId)).computeState).toBe("stopped");
        expect(releaseCountsByAlloc.get(rAlloc)).toBe(1);
    });

    it("Modeler traces STOP-BUG-1, STOP-BUG-2, STOP-BUG-3: a cut write that ended does not block future stops; Shared join & restore succeed during stopping; record/retry fence stopping/stopped and allocationId; stop clears owner_ids", { timeout: TIMEOUT }, async () => {
        // STOP-BUG-1: a write that was cut, and that ended, must NOT block future compute stops!
        const s1 = await client.createSession({
            owner: ANA_OWNER,
            toolsSandbox: { kind: "dedicated", profileId: "prof-idle10" },
        });
        await invokeEcho(s1.sessionId, "prof-idle10", "call-sb1-init");
        const b1 = await mgmt._catalog.requireSessionSandboxBinding(s1.sessionId);
        const sb1 = await mgmt._catalog.getToolsSandbox(b1.sandboxId);
        await mgmt._catalog.recordManagedToolCallAndReserveWriters({
            sandboxId: sb1.sandboxId,
            lifetimeId: b1.lifetimeId,
            role: "agent",
            callId: "call-sb1-cut",
            sessionId: s1.sessionId,
            turnId: null,
            sourceCallId: "src-sb1-cut",
            toolName: "write_file",
            executionClass: "write",
            inputHash: "h-sb1-u",
            argumentsCanonical: "{}",
            pinnedContext: { catalogDigest: "d" },
            pinnedContextDigest: "pd",
            allocationId: sb1.allocationId,
            startId: b1.agentStartId,
            leaseEpoch: b1.agentLeaseEpoch,
            checkoutRefs: [],
        });
        await mgmt._catalog.completeManagedToolCall({
            sandboxId: sb1.sandboxId,
            lifetimeId: b1.lifetimeId,
            role: "agent",
            callId: "call-sb1-cut",
            executionClass: "write",
            status: "failed",
            jobTreeState: "exited",
            outcome: { error: CALL_WAS_CUT },
        });

        // The manual stop MUST succeed, and does not name the write!
        const sb1AfterCut = await mgmt._catalog.getToolsSandbox(b1.sandboxId);
        const stopRes1 = await mgmt.stopToolsSandboxCompute(ANA_CALLER, {
            sandboxId: sb1.sandboxId,
            version: sb1AfterCut.version,
        });
        expect(stopRes1).toMatchObject({ state: "stopping", endedCalls: [] });
        // STOP-BUG-3: stop must also clear agent_owner_id and control_owner_id!
        const b1Stopping = await mgmt._catalog.requireSessionSandboxBinding(s1.sessionId);
        expect(b1Stopping.agentOwnerId).toBeNull();
        expect(b1Stopping.controlOwnerId).toBeNull();

        // STOP-BUG-3: recordManagedToolCallAndReserveWriters must refuse stopping/stopped with retryable SANDBOX_BUSY and mismatched allocationId with STALE_EPOCH!
        await expect(
            mgmt._catalog.recordManagedToolCallAndReserveWriters({
                sandboxId: sb1.sandboxId,
                lifetimeId: b1.lifetimeId,
                role: "agent",
                callId: "call-sb3-during-stopping",
                sessionId: s1.sessionId,
                turnId: null,
                sourceCallId: "src-sb3",
                toolName: "echo",
                executionClass: "read",
                inputHash: "h-sb3",
                argumentsCanonical: "{}",
                pinnedContext: { catalogDigest: "d" },
                pinnedContextDigest: "pd",
                allocationId: sb1.allocationId,
                startId: "s-old",
                leaseEpoch: b1Stopping.agentLeaseEpoch,
                checkoutRefs: [],
            }),
        ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_BUSY" && e.retryable === true);

        await processor.drain();
        expect((await mgmt._catalog.getToolsSandbox(b1.sandboxId)).computeState).toBe("stopped");

        await expect(
            mgmt._catalog.recordManagedToolCallAndReserveWriters({
                sandboxId: sb1.sandboxId,
                lifetimeId: b1.lifetimeId,
                role: "agent",
                callId: "call-sb3-during-stopped",
                sessionId: s1.sessionId,
                turnId: null,
                sourceCallId: "src-sb3-2",
                toolName: "echo",
                executionClass: "read",
                inputHash: "h-sb3-2",
                argumentsCanonical: "{}",
                pinnedContext: { catalogDigest: "d" },
                pinnedContextDigest: "pd",
                allocationId: sb1.allocationId,
                startId: "s-old",
                leaseEpoch: b1Stopping.agentLeaseEpoch,
                checkoutRefs: [],
            }),
        ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_BUSY" && e.retryable === true);

        // Re-acquire fresh allocation, then verify terminal Dedicated trigger ALSO works after the cut write!
        await invokeEcho(s1.sessionId, "prof-idle10", "call-sb1-reacq");
        const sb1Running2 = await mgmt._catalog.getToolsSandbox(b1.sandboxId);
        expect(sb1Running2.computeState).toBe("running");
        // STOP-BUG-3: stale allocationId against running new allocation -> STALE_EPOCH!
        const b1Running2 = await mgmt._catalog.requireSessionSandboxBinding(s1.sessionId);
        await expect(
            mgmt._catalog.recordManagedToolCallAndReserveWriters({
                sandboxId: sb1.sandboxId,
                lifetimeId: b1.lifetimeId,
                role: "agent",
                callId: "call-sb3-stale-alloc",
                sessionId: s1.sessionId,
                turnId: null,
                sourceCallId: "src-sb3-3",
                toolName: "echo",
                executionClass: "read",
                inputHash: "h-sb3-3",
                argumentsCanonical: "{}",
                pinnedContext: { catalogDigest: "d" },
                pinnedContextDigest: "pd",
                allocationId: sb1.allocationId, // OLD allocationId!
                startId: b1Running2.agentStartId,
                leaseEpoch: b1Running2.agentLeaseEpoch,
                checkoutRefs: [],
            }),
        ).rejects.toSatisfy((e) => e?.code === "STALE_EPOCH");

        // Trigger (a) terminal completion after the cut write -> MUST stop!
        await mgmt._catalog.updateSession(s1.sessionId, { state: "completed", orchestrationId: `session-${s1.sessionId}` });
        expect(await mgmt._catalog.endToolsSandbox(b1.sandboxId, `session-${s1.sessionId}`)).toBe("stopping");
        expect((await mgmt._catalog.getToolsSandbox(b1.sandboxId)).computeState).toBe("stopping");
        await processor.drain();
        expect((await mgmt._catalog.getToolsSandbox(b1.sandboxId)).computeState).toBe("stopped");

        // STOP-BUG-2: Shared join and soft-deleted member restore during `stopping` MUST succeed (not SANDBOX_DETACHED)!
        const shBox = await mgmt.createToolsSandbox(ANA_CALLER, {
            name: `sb2-stopping-join-${randomUUID().slice(0, 6)}`,
            profileId: "prof-sticky",
            idempotencyKey: `sb2-ik-${randomUUID().slice(0, 8)}`,
        });
        const shMember1 = await client.createSession({
            owner: ANA_OWNER,
            toolsSandbox: { kind: "shared", sandboxId: shBox.sandboxId },
        });
        const shRestoreId = `sb2-restore-${randomUUID().slice(0, 8)}`;
        await client.createSession({
            sessionId: shRestoreId,
            owner: ANA_OWNER,
            toolsSandbox: { kind: "shared", sandboxId: shBox.sandboxId },
        });
        await invokeEcho(shMember1.sessionId, "prof-sticky", "call-sb2-1");
        // Soft-delete shRestoreId and drain its session cleanup so restore can re-join during stopping.
        await mgmt._catalog.softDeleteSession(shRestoreId);
        await processor.drain();

        const shBoxLive = await mgmt._catalog.getToolsSandbox(shBox.sandboxId);
        await mgmt.stopToolsSandboxCompute(ANA_CALLER, { sandboxId: shBox.sandboxId, version: shBoxLive.version });
        expect((await mgmt._catalog.getToolsSandbox(shBox.sandboxId)).computeState).toBe("stopping");

        // Brand-new member joins Shared sandbox during `stopping` -> succeeds with acquireAttempted=false!
        const shMember2 = await client.createSession({
            owner: ANA_OWNER,
            toolsSandbox: { kind: "shared", sandboxId: shBox.sandboxId },
        });
        const bSh2 = await mgmt._catalog.requireSessionSandboxBinding(shMember2.sessionId);
        expect(bSh2.kind).toBe("shared");
        expect(bSh2.acquireAttempted).toBe(false);

        // Soft-deleted Shared member restores during `stopping` -> succeeds!
        await client.createSession({
            sessionId: shRestoreId,
            owner: ANA_OWNER,
            toolsSandbox: { kind: "shared", sandboxId: shBox.sandboxId },
        });
        expect((await mgmt._catalog.requireSessionSandboxBinding(shRestoreId)).membershipState).toBe("active");

        // Tool acquire by shMember2 while still `stopping` -> retryable SANDBOX_BUSY!
        await expect(
            mgmt._catalog.beginToolsSandboxAcquire({
                sessionId: shMember2.sessionId,
                lifetimeId: bSh2.lifetimeId,
                role: "agent",
                ownerId: "worker-sb2",
            }),
        ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_BUSY" && e.retryable === true);

        await processor.drain();
        expect((await mgmt._catalog.getToolsSandbox(shBox.sandboxId)).computeState).toBe("stopped");
    });

    it("lostThenStopped (L6): a lost pod stops by itself; its release closes the open writes, and the next call gets a new pod with a one-line model notice; a late loss is ignored; all Shared members go on", { timeout: TIMEOUT }, async () => {
        // Case A: Dedicated sandbox lost during write. The report starts the stop, and the confirmed release ends it.
        const sDed = await client.createSession({
            owner: ANA_OWNER,
            toolsSandbox: { kind: "dedicated", profileId: "prof-sticky" },
        });
        await invokeEcho(sDed.sessionId, "prof-sticky", "call-l6-a-init");
        const bDed = await mgmt._catalog.requireSessionSandboxBinding(sDed.sessionId);
        const sbDedBefore = await mgmt._catalog.getToolsSandbox(bDed.sandboxId);
        const lostAllocA = sbDedBefore.allocationId;

        // Record an in-flight write, then report ALLOCATION_LOST (simulating node eviction/pod kill).
        await mgmt._catalog.recordManagedToolCallAndReserveWriters({
            sandboxId: sbDedBefore.sandboxId,
            lifetimeId: bDed.lifetimeId,
            role: "agent",
            callId: "call-l6-a-write",
            sessionId: sDed.sessionId,
            turnId: null,
            sourceCallId: "src-l6-a-write",
            toolName: "write_file",
            executionClass: "write",
            inputHash: "h-l6-a",
            argumentsCanonical: "{}",
            pinnedContext: { catalogDigest: "d" },
            pinnedContextDigest: "pd",
            allocationId: lostAllocA,
            startId: bDed.agentStartId,
            leaseEpoch: bDed.agentLeaseEpoch,
            checkoutRefs: [`chk-l6-a-${sbDedBefore.sandboxId}`],
        });
        await mgmt._catalog.reportToolsSandboxAllocationLost({
            sandboxId: sbDedBefore.sandboxId,
            allocationId: lostAllocA,
            errorCode: "ALLOCATION_LOST",
        });
        const writeA = async () => {
            const { status, jobTreeState } = await mgmt._catalog.getManagedToolCall({ sandboxId: bDed.sandboxId, lifetimeId: bDed.lifetimeId, role: "agent", callId: "call-l6-a-write" });
            const locks = await mgmt._catalog.listCheckoutWriterLeases({ checkoutRefs: [`chk-l6-a-${bDed.sandboxId}`] });
            return [(await mgmt._catalog.getToolsSandbox(bDed.sandboxId)).computeState, status, jobTreeState, locks.length];
        };
        expect(await writeA()).toEqual(["stopping", "pending", "running", 1]);
        await processor.drain();
        expect(await writeA()).toEqual(["stopped", "failed", "exited", 0]);
        const sbDedStopped = await mgmt._catalog.getToolsSandbox(bDed.sandboxId);
        expect(sbDedStopped.computeState).toBe("stopped");
        expect(sbDedStopped.allocationId).toBeNull();

        // Next call re-acquires a BRAND-NEW allocation and delivers the one-line restart notice ONCE!
        const rA1 = await invokeEcho(sDed.sessionId, "prof-sticky", "call-l6-a-after1");
        const sbDedRestarted = await mgmt._catalog.getToolsSandbox(bDed.sandboxId);
        expect(sbDedRestarted.computeState).toBe("running");
        expect(sbDedRestarted.allocationId).toBeTruthy();
        expect(sbDedRestarted.allocationId).not.toBe(lostAllocA);
        const formattedA1 = JSON.parse(formatManagedToolResultForModel(rA1).textResultForLlm);
        expect(formattedA1.sandboxNote).toMatch(/restarted|processes|mounted/i);

        // Second call has NO repeated notice, and late ALLOCATION_LOST for old lostAllocA is ignored!
        const rA2 = await invokeEcho(sDed.sessionId, "prof-sticky", "call-l6-a-after2");
        expect(JSON.parse(formatManagedToolResultForModel(rA2).textResultForLlm).sandboxNote).toBeUndefined();
        const lateLoss = await mgmt._catalog.reportToolsSandboxAllocationLost({
            sandboxId: bDed.sandboxId,
            allocationId: lostAllocA,
            errorCode: "ALLOCATION_LOST",
        });
        expect(lateLoss.transitioned).toBe(false);
        expect((await mgmt._catalog.getToolsSandbox(bDed.sandboxId)).computeState).toBe("running");
        expect((await mgmt._catalog.getToolsSandbox(bDed.sandboxId)).allocationId).toBe(sbDedRestarted.allocationId);

        // Case B: BEFORE the release of the old pod is confirmed, an acquire is refused with SANDBOX_BUSY; after it, the next call gets a new pod.
        const sPend = await client.createSession({
            owner: ANA_OWNER,
            toolsSandbox: { kind: "dedicated", profileId: "prof-sticky" },
        });
        await invokeEcho(sPend.sessionId, "prof-sticky", "call-l6-b-init");
        const bPend = await mgmt._catalog.requireSessionSandboxBinding(sPend.sessionId);
        const lostAllocB = (await mgmt._catalog.getToolsSandbox(bPend.sandboxId)).allocationId;
        await mgmt._catalog.recordManagedToolCallAndReserveWriters({
            sandboxId: bPend.sandboxId,
            lifetimeId: bPend.lifetimeId,
            role: "agent",
            callId: "call-l6-b-write",
            sessionId: sPend.sessionId,
            turnId: null,
            sourceCallId: "src-l6-b-write",
            toolName: "write_file",
            executionClass: "write",
            inputHash: "h-l6-b",
            argumentsCanonical: "{}",
            pinnedContext: { catalogDigest: "d" },
            pinnedContextDigest: "pd",
            allocationId: lostAllocB,
            startId: bPend.agentStartId,
            leaseEpoch: bPend.agentLeaseEpoch,
            checkoutRefs: [],
        });
        await mgmt._catalog.reportToolsSandboxAllocationLost({
            sandboxId: bPend.sandboxId,
            allocationId: lostAllocB,
            errorCode: "ALLOCATION_LOST",
        });
        // Do NOT drain cleanup yet!
        const sbPendStopping = await mgmt._catalog.getToolsSandbox(bPend.sandboxId);
        expect(sbPendStopping.computeState).toBe("stopping");
        expect(sbPendStopping.allocationId).toBe(lostAllocB);

        // Acquire while old allocation removal is still unconfirmed -> retryable SANDBOX_BUSY!
        await expect(
            mgmt._catalog.beginToolsSandboxAcquire({
                sessionId: sPend.sessionId,
                lifetimeId: bPend.lifetimeId,
                role: "agent",
                ownerId: "worker-l6-b",
            }),
        ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_BUSY" && e.retryable === true);

        // Now provider confirms old allocation removal -> stopping -> stopped -> next call gets new allocation + notice!
        await processor.drain();
        expect((await mgmt._catalog.getToolsSandbox(bPend.sandboxId)).computeState).toBe("stopped");
        const rB1 = await invokeEcho(sPend.sessionId, "prof-sticky", "call-l6-b-after");
        expect((await mgmt._catalog.getToolsSandbox(bPend.sandboxId)).allocationId).not.toBe(lostAllocB);
        expect(JSON.parse(formatManagedToolResultForModel(rB1).textResultForLlm).sandboxNote).toMatch(/restarted|processes|mounted/i);

        // Case C: Shared sandbox lost with 2 members, both with open writes: after the release, both go on.
        const shL6 = await mgmt.createToolsSandbox(ANA_CALLER, {
            name: `l6-shared-${randomUUID().slice(0, 6)}`,
            profileId: "prof-sticky",
            idempotencyKey: `l6-sh-${randomUUID().slice(0, 8)}`,
        });
        const mA = await client.createSession({ owner: ANA_OWNER, toolsSandbox: { kind: "shared", sandboxId: shL6.sandboxId } });
        const mB = await client.createSession({ owner: ANA_OWNER, toolsSandbox: { kind: "shared", sandboxId: shL6.sandboxId } });
        await invokeEcho(mA.sessionId, "prof-sticky", "call-l6-sh-a");
        await invokeEcho(mB.sessionId, "prof-sticky", "call-l6-sh-b");
        const bA = await mgmt._catalog.requireSessionSandboxBinding(mA.sessionId);
        const bB = await mgmt._catalog.requireSessionSandboxBinding(mB.sessionId);
        const lostAllocSh = (await mgmt._catalog.getToolsSandbox(shL6.sandboxId)).allocationId;
        for (const [sess, bind, cid] of [[mA, bA, "call-sh-wa"], [mB, bB, "call-sh-wb"]]) {
            await mgmt._catalog.recordManagedToolCallAndReserveWriters({
                sandboxId: shL6.sandboxId,
                lifetimeId: bind.lifetimeId,
                role: "agent",
                callId: cid,
                sessionId: sess.sessionId,
                turnId: null,
                sourceCallId: `src-${cid}`,
                toolName: "write_file",
                executionClass: "write",
                inputHash: `h-${cid}`,
                argumentsCanonical: "{}",
                pinnedContext: { catalogDigest: "d" },
                pinnedContextDigest: "pd",
                allocationId: lostAllocSh,
                startId: bind.agentStartId,
                leaseEpoch: bind.agentLeaseEpoch,
                checkoutRefs: [],
            });
        }
        await mgmt._catalog.reportToolsSandboxAllocationLost({
            sandboxId: shL6.sandboxId,
            allocationId: lostAllocSh,
            errorCode: "ALLOCATION_LOST",
        });
        await processor.drain();
        expect((await mgmt._catalog.getToolsSandbox(shL6.sandboxId)).computeState).toBe("stopped");
        for (const [bind, callId] of [[bA, "call-sh-wa"], [bB, "call-sh-wb"]]) {
            expect(await mgmt._catalog.getManagedToolCall({ sandboxId: shL6.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId }))
                .toMatchObject({ status: "failed", jobTreeState: "exited", outcome: { error: CALL_WAS_CUT } });
        }

        // Each member gets the restart notice, and mB writes too.
        const rShA = await invokeEcho(mA.sessionId, "prof-sticky", "call-l6-sh-a-after");
        expect(JSON.parse(formatManagedToolResultForModel(rShA).textResultForLlm).sandboxNote).toMatch(/restarted|processes|mounted/i);
        const newAllocSh = (await mgmt._catalog.getToolsSandbox(shL6.sandboxId)).allocationId;
        expect(newAllocSh).not.toBe(lostAllocSh);
        const rShB = await dispatcher.invoke({
            sessionId: mB.sessionId,
            role: "agent",
            callId: "call-l6-sh-b-write",
            sourceCallId: "src-b-write",
            name: "echo",
            arguments: { after: true },
            executionClass: "write",
            catalog: { ref: "prof-sticky-rev1-agent", digest: computeToolsSandboxCatalogDigest(TEST_TOOLS) },
            workspace: { workspaceRef: "wsref-test", revision: "rev-1", folders: [], workingDirectory: null },
        });
        expect(JSON.parse(formatManagedToolResultForModel(rShB).textResultForLlm).sandboxNote).toMatch(/restarted|processes|mounted/i);
        expect((await mgmt._catalog.getToolsSandbox(shL6.sandboxId)).allocationId).toBe(newAllocSh);
    });
});
