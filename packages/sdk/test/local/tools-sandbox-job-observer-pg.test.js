/**
 * JOB C (JX-1): Background job-exit observer real-PostgreSQL 16 + reference provider suite.
 *
 * Covers every requirement of the JX-1 observer ruling:
 *   1. Finished sub-agent's background job exits by itself -> parent's next write succeeds within 1 sweep
 *      (and refusal text while running says "reserved by a background job", no session/job IDs).
 *   2. Idle holder in a Shared sandbox + portal save succeeds within 1 sweep after job exit.
 *   3. Stop line: idle stop AND terminal stop of a finished Dedicated child both fire once job exits.
 *   4. Still-running job is NOT released (lease stays job_running).
 *   5. Provider errors (PROVIDER_UNAVAILABLE, ALLOCATION_LOST from another worker, STALE_EPOCH) release
 *      nothing and NEVER call reportToolsSandboxAllocationLost.
 *   6. Holder mid-turn on another worker is NEVER fenced (epoch, ownerId, startId unchanged; next invoke succeeds).
 *   7. After a restart of the program in the pod: a command that the new start does not know keeps its result and its lock, and
 *      its tree is "unknown"; one that ended frees its lock; no answer changes nothing.
 *   9. Two concurrent workers do not look up the same call twice within one observe interval (SKIP LOCKED).
 *  10. Worker-only deployment (0 local managed providers) executes 0 observer SQL queries.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestEnv } from "../helpers/local-env.js";
import {
    CatalogToolsSandboxManagementStore,
    PgSessionCatalog,
    ToolsSandboxCleanupProcessor,
    ToolsSandboxDispatcher,
    ToolsSandboxError,
    ToolsSandboxManagementService,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    computeToolsSandboxCatalogDigest,
    computeToolsSandboxInputHash,
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
    createToolsSandboxControlChannel,
    isToolsSandboxError,
} from "../../dist/index.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";

const TIMEOUT = 60_000;
const ANA = { provider: "entra", subject: "ana-jx1", displayName: "Ana JX1" };

async function createCatalog(env) {
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    await catalog.initialize();
    return catalog;
}

function instrumentPool(pool) {
    const queries = [];
    const origConnect = pool.connect.bind(pool);
    const record = (firstArg) => {
        const sql = typeof firstArg === "string"
            ? firstArg
            : (typeof firstArg?.text === "string" ? firstArg.text : String(firstArg ?? ""));
        queries.push(sql.replace(/\s+/g, " ").trim());
    };
    const wrap = (client) => {
        if (client && !client.__jx1Wrapped) {
            const origQ = client.query.bind(client);
            client.query = function wrappedQ(firstArg, ...rest) {
                record(firstArg);
                return origQ(firstArg, ...rest);
            };
            client.__jx1Wrapped = true;
        }
        return client;
    };
    pool.connect = function wrappedConnect(cb) {
        if (typeof cb === "function") {
            return origConnect((err, client, done) => {
                if (!err && client) wrap(client);
                cb(err, client, done);
            });
        }
        return origConnect().then(wrap);
    };
    return {
        reset() { queries.length = 0; },
        snapshot() { return [...queries]; },
        restore() { pool.connect = origConnect; },
    };
}

function makeAgentCatalog() {
    const tools = [
        { name: "spawn_tree", inputSchema: { type: "object" } },
        { name: "write_file", inputSchema: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" }, content: { type: "string" } } } },
        { name: "echo", inputSchema: { type: "object" } },
    ];
    return {
        ref: "proc-runtime24:r1:jx1",
        digest: computeToolsSandboxCatalogDigest(tools),
        tools,
    };
}

function makeControlCatalog() {
    const tools = [
        { name: "workspace_files", inputSchema: { type: "object" } },
        { name: "workspace_git", inputSchema: { type: "object" } },
        { name: "canvas_command", inputSchema: { type: "object" } },
    ];
    return {
        ref: "proc-runtime24:r1:jx1-ctrl",
        digest: computeToolsSandboxCatalogDigest(tools),
        tools,
    };
}

async function releaseSandboxSafe(provider, catalog, sandboxId) {
    const sb = await catalog.getToolsSandbox(sandboxId).catch(() => null);
    if (!sb?.allocationId) return;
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

async function waitForJobExit(provider, jobTag, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const alive = await provider.observeJobTreeAlive(jobTag).catch(() => false);
        if (!alive) return true;
        await new Promise((r) => setTimeout(r, 80));
    }
    return false;
}

describe("JOB C (JX-1): Background job-exit observer (real PG16 + SupervisedProcessToolsSandboxProvider)", () => {
    let env;
    let catalog;
    let home;

    beforeAll(async () => {
        env = createTestEnv("tsbx-jx1-obs");
        await env.ready();
        catalog = await createCatalog(env);
        home = mkdtempSync(join(tmpdir(), "ps-tsbx-jx1-"));
    }, TIMEOUT);

    // The observer looks at every sandbox of the database: a command that one test leaves behind must not count in the next.
    afterEach(() => catalog.pool.query(
        `UPDATE "${env.cmsSchema}".managed_tool_calls SET job_tree_state = 'exited' WHERE status <> 'pending' AND job_tree_state <> 'exited'`,
    ));

    afterAll(async () => {
        await catalog?.close?.();
        if (home) rmSync(home, { recursive: true, force: true });
        await env?.cleanup?.();
    });

    it("1 & 4: finished sub-agent background job blocks parent while alive ('reserved by a background job'), stays blocked while running, and frees parent write in 1 sweep once exited", { timeout: TIMEOUT }, async () => {
        const workDir = join(home, "shared-1");
        mkdirSync(workDir, { recursive: true });
        const provider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:work1": workDir },
            supportsBackground: true,
        });
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);

        const res = await catalog.reserveSharedToolsSandbox({
            owner: ANA,
            requestKey: `jx1-s1-${randomUUID()}`,
            inputHash: computeToolsSandboxInputHash("create", { k: "jx1-s1" }),
            name: `jx1-shared-1-${randomUUID().slice(0, 8)}`,
            providerId: provider.id,
            profileId: "proc-runtime24",
            profileRevision: "r1",
        });
        const box = await catalog.completeSharedToolsSandboxRetention({
            sandboxId: res.sandbox.sandboxId,
            workspaceRef: `ws:jx1-s1:${res.sandbox.sandboxId}`,
            workspaceRevision: "wrev-1",
        });

        const parentId = randomUUID();
        const childId = randomUUID();
        const checkoutRef = `chk:jx1-s1-${box.sandboxId}`;
        const workspace = {
            workspaceRef: box.workspaceRef,
            revision: "wrev-1",
            folders: [{ name: "work", sourceRef: "src:work1", checkoutRef, readOnly: false, required: true }],
            workingDirectory: { folder: "work", relativePath: "" },
        };
        const agentCat = makeAgentCatalog();

        try {
            await catalog.createSession(parentId, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            await catalog.createSession(childId, { parentSessionId: parentId, owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });

            const dispChild = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId: "w-child" });
            const dispParent = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId: "w-parent" });

            // Child spawns a background job that exits by itself after 600ms, then child finishes its work (idle, not ended:
            // the commands of an ended session end with it, tools-sandbox-ended-sessions-pg.test.js).
            const jobTag = `jx1-bg-1-${randomUUID().slice(0, 8)}`;
            const childRes = await dispChild.invoke({
                sessionId: childId,
                role: "agent",
                callId: "child-bg-build",
                turnId: "0.0",
                sourceCallId: "child-s1",
                name: "spawn_tree",
                arguments: { mode: "leader_exit", jobTag, durationMs: 600 },
                executionClass: "write",
                catalog: agentCat,
                workspace,
            });
            expect(childRes.jobTreeState).toBe("running");
            await catalog.updateSession(childId, { state: "idle" });

            // While the job is STILL running: parent write is refused with "reserved by a background job" (no session/job IDs),
            // AND running a sweep MUST NOT release the lease!
            await expect(dispParent.invoke({
                sessionId: parentId,
                role: "agent",
                callId: "parent-write-blocked",
                turnId: "0.0",
                sourceCallId: "parent-s1",
                name: "write_file",
                arguments: { sourceRef: "src:work1", relativePath: "p.txt", content: "early" },
                executionClass: "write",
                catalog: agentCat,
                workspace,
            })).rejects.toSatisfy((e) =>
                isToolsSandboxError(e)
                && e.code === "WORKSPACE_BUSY"
                && e.message.includes("reserved by a background job")
                && !e.message.includes("ongoing")
                && !e.message.includes(childId),
            );

            let clockMs = Date.now();
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === provider.id ? provider : undefined),
                listLocalProviderIds: () => [provider.id],
                observeIntervalMs: 1_000,
                now: () => new Date(clockMs),
            });

            // Sweep #1 while job is still alive -> lease MUST stay held!
            await processor.processOnce();
            expect((await writerLeases.list([checkoutRef])).length).toBe(1);

            // Wait for background job to exit by itself (child never takes another turn!).
            expect(await waitForJobExit(provider, jobTag)).toBe(true);

            // Advance clock past observe interval -> 1 sweep observes exit and frees the checkout!
            clockMs += 2_000;
            await processor.processOnce();
            expect((await writerLeases.list([checkoutRef])).length).toBe(0);

            // Parent's next write succeeds immediately!
            const parentOk = await dispParent.invoke({
                sessionId: parentId,
                role: "agent",
                callId: "parent-write-after-exit",
                turnId: "0.1",
                sourceCallId: "parent-s2",
                name: "write_file",
                arguments: { sourceRef: "src:work1", relativePath: "p.txt", content: "after-exit\n" },
                executionClass: "write",
                catalog: agentCat,
                workspace,
            });
            expect(parentOk.result.written).toBe(true);
        } finally {
            await releaseSandboxSafe(provider, catalog, box.sandboxId);
        }
    });

    it("2: idle holder in a Shared sandbox + portal write succeeds within 1 sweep after background job exits", { timeout: TIMEOUT }, async () => {
        const workDir = join(home, "shared-2");
        mkdirSync(workDir, { recursive: true });
        writeFileSync(join(workDir, "item.txt"), "v1\n");
        const provider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:work2": workDir },
            supportsBackground: true,
        });
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);

        const res = await catalog.reserveSharedToolsSandbox({
            owner: ANA,
            requestKey: `jx1-s2-${randomUUID()}`,
            inputHash: computeToolsSandboxInputHash("create", { k: "jx1-s2" }),
            name: `jx1-shared-2-${randomUUID().slice(0, 8)}`,
            providerId: provider.id,
            profileId: "proc-runtime24",
            profileRevision: "r1",
        });
        const box = await catalog.completeSharedToolsSandboxRetention({
            sandboxId: res.sandbox.sandboxId,
            workspaceRef: `ws:jx1-s2:${res.sandbox.sandboxId}`,
            workspaceRevision: "wrev-2",
        });

        const idleHolderId = randomUUID();
        const checkoutRef = `chk:jx1-s2-${box.sandboxId}`;
        const workspace = {
            workspaceRef: box.workspaceRef,
            revision: "wrev-2",
            folders: [{ name: "work", sourceRef: "src:work2", checkoutRef, readOnly: false, required: true }],
            workingDirectory: { folder: "work", relativePath: "" },
        };
        const agentCat = makeAgentCatalog();
        const ctrlCat = makeControlCatalog();

        try {
            await catalog.createSession(idleHolderId, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            const dispHolder = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId: "w-idle" });
            const controlChannel = createToolsSandboxControlChannel({
                providers: providers.asReadOnlyView(),
                authority,
                journal,
                writerLeases,
                ownerId: "portal-jx1",
            });

            const jobTag = `jx1-bg-2-${randomUUID().slice(0, 8)}`;
            await dispHolder.invoke({
                sessionId: idleHolderId,
                role: "agent",
                callId: "idle-bg-1",
                turnId: "0.0",
                sourceCallId: "idle-s1",
                name: "spawn_tree",
                arguments: { mode: "leader_exit", jobTag, durationMs: 300 },
                executionClass: "write",
                catalog: agentCat,
                workspace,
            });
            // Holder goes idle/dehydrated and never runs another turn.
            await dispHolder.notifyDehydrated(idleHolderId);

            // Wait for background job to exit by itself.
            expect(await waitForJobExit(provider, jobTag)).toBe(true);

            // Portal write before sweep is still blocked; after 1 sweep, portal write succeeds!
            const portalInput = {
                sessionId: idleHolderId,
                surface: "portal",
                workspace,
                filesConfig: { roots: { work: workDir }, requireMarker: false },
                op: "write",
                folderName: "work",
                operationId: `op-portal-${randomUUID().slice(0, 8)}`,
                request: {
                    op: "write",
                    base: workDir,
                    rootPath: workDir,
                    path: "item.txt",
                    contentBase64: Buffer.from("v2-from-portal\n").toString("base64"),
                },
            };
            await expect(controlChannel.runPortalFileCall(portalInput)).rejects.toSatisfy(
                (e) => isToolsSandboxError(e) && e.code === "WORKSPACE_BUSY" && e.message.includes("reserved by a background job"),
            );

            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === provider.id ? provider : undefined),
                listLocalProviderIds: () => [provider.id],
                observeIntervalMs: 1_000,
            });
            await processor.processOnce();
            expect((await writerLeases.list([checkoutRef])).length).toBe(0);

            const portalRes = await controlChannel.runPortalFileCall({
                ...portalInput,
                operationId: `op-portal-after-${randomUUID().slice(0, 8)}`,
            });
            expect(portalRes).toBeTruthy();
            expect(readFileSync(join(workDir, "item.txt"), "utf8")).toBe("v2-from-portal\n");
        } finally {
            await releaseSandboxSafe(provider, catalog, box.sandboxId);
        }
    });

    it("3: stop line — both idle stop AND terminal stop of a finished Dedicated child fire after background job exits", { timeout: TIMEOUT }, async () => {
        const workDirA = join(home, "ded-term");
        const workDirB = join(home, "ded-idle");
        mkdirSync(workDirA, { recursive: true });
        mkdirSync(workDirB, { recursive: true });
        const provider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:term": workDirA, "src:idle": workDirB },
            profiles: [{
                profileId: "proc-runtime24",
                revision: "r1",
                label: "Local Process Fixture",
                accessSummary: "Authorized local directories",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["runtime"],
                supportsBackground: false,
                idleTimeoutSeconds: 60,
            }],
        });
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
        const agentCat = makeAgentCatalog();

        const termSessId = randomUUID();
        const idleSessId = randomUUID();
        let termSandboxId = null;
        let idleSandboxId = null;

        try {
            // (a) Finished Dedicated child whose background job exits after session completes -> terminal stop fires!
            await catalog.createSession(termSessId, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                resolvedToolsSandboxProfile: { providerId: provider.id, profileId: "proc-runtime24", profileRevision: "r1" },
            });
            const termBind = await catalog.requireSessionSandboxBinding(termSessId);
            termSandboxId = termBind.sandboxId;
            const wsTerm = {
                workspaceRef: `ws:term:${termSandboxId}`,
                revision: "wrev-t",
                folders: [{ name: "work", sourceRef: "src:term", checkoutRef: `chk:term:${termSandboxId}`, readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            };
            const dispTerm = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId: "w-term" });
            const tagTerm = `jx1-term-${randomUUID().slice(0, 8)}`;
            await dispTerm.invoke({
                sessionId: termSessId,
                role: "agent",
                callId: "term-bg-1",
                turnId: "0.0",
                sourceCallId: "t-s1",
                name: "spawn_tree",
                arguments: { mode: "leader_exit", jobTag: tagTerm, durationMs: 300 },
                executionClass: "write",
                catalog: agentCat,
                workspace: wsTerm,
            });
            // The session ends while its job still runs. Its pod stops in the next pass.
            await catalog.updateSession(termSessId, { state: "completed", orchestrationId: `session-${termSessId}` });
            expect((await catalog.getToolsSandbox(termSandboxId))?.computeState).toBe("running");

            // (b) Idle Dedicated session whose background job exits after idleTimeoutSeconds -> idle stop fires!
            await catalog.createSession(idleSessId, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                resolvedToolsSandboxProfile: { providerId: provider.id, profileId: "proc-runtime24", profileRevision: "r1" },
            });
            const idleBind = await catalog.requireSessionSandboxBinding(idleSessId);
            idleSandboxId = idleBind.sandboxId;
            const wsIdle = {
                workspaceRef: `ws:idle:${idleSandboxId}`,
                revision: "wrev-i",
                folders: [{ name: "work", sourceRef: "src:idle", checkoutRef: `chk:idle:${idleSandboxId}`, readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            };
            const dispIdle = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId: "w-idle2" });
            const tagIdle = `jx1-idle-${randomUUID().slice(0, 8)}`;
            await dispIdle.invoke({
                sessionId: idleSessId,
                role: "agent",
                callId: "idle-bg-2",
                turnId: "0.0",
                sourceCallId: "i-s1",
                name: "spawn_tree",
                arguments: { mode: "leader_exit", jobTag: tagIdle, durationMs: 300 },
                executionClass: "write",
                catalog: agentCat,
                workspace: wsIdle,
            });

            expect(await waitForJobExit(provider, tagTerm)).toBe(true);
            expect(await waitForJobExit(provider, tagIdle)).toBe(true);

            // OB-m1: Backdate prior activity, observe exit at t0 -> end of background job counts as
            // activity (last_activity_at = t0), so terminal Dedicated child stops IMMEDIATELY at t0,
            // while idle Dedicated sandbox stays running at t0 and stops at t0 + 61s (idleTimeoutSeconds = 60s)!
            await catalog.pool.query(
                `UPDATE "${env.cmsSchema}".tools_sandboxes SET last_activity_at = now() - interval '120 seconds', updated_at = now() - interval '120 seconds' WHERE sandbox_id = $1`,
                [idleSandboxId],
            );
            await catalog.pool.query(
                `UPDATE "${env.cmsSchema}".managed_tool_calls SET updated_at = now() - interval '120 seconds' WHERE sandbox_id = $1`,
                [idleSandboxId],
            );

            let clockMs = Date.now() + 5_000;
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === provider.id ? provider : undefined),
                listLocalProviderIds: () => [provider.id],
                observeIntervalMs: 1_000,
                now: () => new Date(clockMs),
                endOfProgram: async (id) => id === `session-${termSessId}` ? "completed" : null,
            });

            // Sweep at t0: observes both exits; the Dedicated child whose program has ended stops
            // immediately, while idle Dedicated sandbox gets last_activity_at = t0 and stays running until t0 + 60s!
            await processor.processOnce();

            const sbTermAfter = await catalog.getToolsSandbox(termSandboxId);
            expect(sbTermAfter?.computeState).toBe("stopped");
            expect(sbTermAfter?.allocationId).toBeNull();

            const sbIdleAtT0 = await catalog.getToolsSandbox(idleSandboxId);
            expect(sbIdleAtT0?.computeState).toBe("running");
            expect(sbIdleAtT0?.lastActivityAt?.getTime()).toBeGreaterThanOrEqual(clockMs - 1000);

            // Advance clock past idleTimeoutSeconds (60s) from job-exit observation -> idle stop fires!
            clockMs += 65_000;
            await processor.processOnce();
            const sbIdleAfter = await catalog.getToolsSandbox(idleSandboxId);
            expect(sbIdleAfter?.computeState).toBe("stopped");
            expect(sbIdleAfter?.allocationId).toBeNull();
        } finally {
            if (termSandboxId) await releaseSandboxSafe(provider, catalog, termSandboxId);
            if (idleSandboxId) await releaseSandboxSafe(provider, catalog, idleSandboxId);
        }
    });

    it("5 & 6: provider errors (PROVIDER_UNAVAILABLE, ALLOCATION_LOST, STALE_EPOCH) release nothing & report no loss; holder mid-turn on another worker is NEVER fenced", { timeout: TIMEOUT }, async () => {
        const workDir = join(home, "midturn-56");
        mkdirSync(workDir, { recursive: true });
        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:mt": workDir },
            supportsBackground: true,
        });
        let observerFault = null;
        const observerProvider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async acquire(req) {
                if (observerFault === "PROVIDER_UNAVAILABLE") {
                    throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "transient" });
                }
                if (observerFault === "ALLOCATION_LOST") {
                    throw new ToolsSandboxProviderError({ code: "ALLOCATION_LOST", retryable: false, message: "allocation in another worker process" });
                }
                if (observerFault === "STALE_EPOCH") {
                    throw new ToolsSandboxProviderError({ code: "STALE_EPOCH", retryable: false, message: "holder advanced epoch" });
                }
                return baseProvider.acquire(req);
            },
        };
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(baseProvider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
        const agentCat = makeAgentCatalog();

        const sessId = randomUUID();
        let sandboxId = null;

        try {
            await catalog.createSession(sessId, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                resolvedToolsSandboxProfile: { providerId: baseProvider.id, profileId: "proc-runtime24", profileRevision: "r1" },
            });
            const bind = await catalog.requireSessionSandboxBinding(sessId);
            sandboxId = bind.sandboxId;
            const checkoutRef = `chk:mt:${sandboxId}`;
            const ws = {
                workspaceRef: `ws:mt:${sandboxId}`,
                revision: "wrev-mt",
                folders: [{ name: "work", sourceRef: "src:mt", checkoutRef, readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            };

            const holderDispatcher = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId: "worker-holder-A" });
            const jobTag = `jx1-mt-${randomUUID().slice(0, 8)}`;
            await holderDispatcher.invoke({
                sessionId: sessId,
                role: "agent",
                callId: "mt-bg-1",
                turnId: "0.0",
                sourceCallId: "mt-s1",
                name: "spawn_tree",
                arguments: { mode: "leader_exit", jobTag, durationMs: 800 },
                executionClass: "write",
                catalog: agentCat,
                workspace: ws,
            });
            const beforeBind = await catalog.requireSessionSandboxBinding(sessId);
            expect(beforeBind.agentOwnerId).toBe("worker-holder-A");
            const epochBefore = beforeBind.agentLeaseEpoch;
            const startIdBefore = beforeBind.agentStartId;

            let clockMs = Date.now();
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === baseProvider.id ? observerProvider : undefined),
                listLocalProviderIds: () => [baseProvider.id],
                observeIntervalMs: 1_000,
                now: () => new Date(clockMs),
            });

            // 5. Inject every provider error -> releases NOTHING, marks NO loss, leaves epoch/owner untouched!
            for (const fault of ["PROVIDER_UNAVAILABLE", "ALLOCATION_LOST", "STALE_EPOCH"]) {
                observerFault = fault;
                clockMs += 2_000;
                await processor.processOnce();
                const sbNow = await catalog.getToolsSandbox(sandboxId);
                expect(sbNow?.computeState).toBe("running");
                expect((await writerLeases.list([checkoutRef])).length).toBe(1);
                const bNow = await catalog.requireSessionSandboxBinding(sessId);
                expect(bNow.agentLeaseEpoch).toBe(epochBefore);
                expect(bNow.agentOwnerId).toBe("worker-holder-A");
            }

            // 6. Real observer acquire+lookup while holder is mid-turn on another worker ->
            //    holder's epoch, ownerId, and startId stay UNCHANGED, and holder's next invoke succeeds!
            observerFault = null;
            clockMs += 2_000;
            await processor.processOnce();
            const afterObsBind = await catalog.requireSessionSandboxBinding(sessId);
            expect(afterObsBind.agentLeaseEpoch).toBe(epochBefore);
            expect(afterObsBind.agentOwnerId).toBe("worker-holder-A");
            expect(afterObsBind.agentStartId).toBe(startIdBefore);

            const nextHolderInvoke = await holderDispatcher.invoke({
                sessionId: sessId,
                role: "agent",
                callId: "mt-holder-next",
                turnId: "0.0",
                sourceCallId: "mt-s2",
                name: "echo",
                arguments: { stillMine: true },
                executionClass: "read",
                catalog: agentCat,
                workspace: ws,
            });
            expect(nextHolderInvoke.result).toEqual({ stillMine: true });
            expect(nextHolderInvoke.ref.member.leaseEpoch).toBe(epochBefore);

            await waitForJobExit(baseProvider, jobTag);
        } finally {
            if (sandboxId) await releaseSandboxSafe(baseProvider, catalog, sandboxId);
        }
    });

    it("7 & 7b (OB-M1): changed start + (unknown/unknown | notStarted | non-transient refusal) -> the tree is unknown and the lock stays; changed start + transient error -> nothing changes; changed start + (completed/exited | unknown/exited) -> the lock is free", { timeout: TIMEOUT }, async () => {
        const workDir = join(home, "lf1-7");
        mkdirSync(workDir, { recursive: true });
        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:lf1": workDir },
            supportsBackground: true,
        });
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(baseProvider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
        const agentCat = makeAgentCatalog();
        const disp = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId: "w-lf1" });

        const createdSandboxes = [];
        const spawnCase = async (tagPrefix, callId) => {
            const sid = randomUUID();
            await catalog.createSession(sid, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                resolvedToolsSandboxProfile: { providerId: baseProvider.id, profileId: "proc-runtime24", profileRevision: "r1" },
            });
            const bind = await catalog.requireSessionSandboxBinding(sid);
            createdSandboxes.push(bind.sandboxId);
            const checkoutRef = `chk:${tagPrefix}:${bind.sandboxId}`;
            const ws = {
                workspaceRef: `ws:${tagPrefix}:${bind.sandboxId}`,
                revision: `wrev-${tagPrefix}`,
                folders: [{ name: "work", sourceRef: "src:lf1", checkoutRef, readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            };
            const jobTag = `jx1-${tagPrefix}-${randomUUID().slice(0, 8)}`;
            const inv = await disp.invoke({
                sessionId: sid,
                role: "agent",
                callId,
                turnId: "0.0",
                sourceCallId: `s-${tagPrefix}`,
                name: "spawn_tree",
                arguments: { mode: "leader_exit", jobTag, durationMs: 300 },
                executionClass: "write",
                catalog: agentCat,
                workspace: ws,
            });
            expect(await waitForJobExit(baseProvider, jobTag)).toBe(true);
            return { sid, bind, sandboxId: bind.sandboxId, checkoutRef, origStartId: inv.ref.startId };
        };

        /** What the row says, and the lock of its checkout. */
        const stateOf = async ({ sandboxId, bind, checkoutRef }, callId) => {
            const { status, jobTreeState } = await journal.getCall({ sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId });
            return [status, jobTreeState, ...(await writerLeases.list([checkoutRef])).map((lease) => lease.state)];
        };

        const runRestartLookup = async (origStartId, lookupFn) => {
            const restartedProv = {
                id: baseProvider.id,
                listProfiles: () => baseProvider.listProfiles(),
                releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
                async acquire(req) {
                    const h = await baseProvider.acquire(req);
                    return {
                        ...h,
                        startId: `restarted-${origStartId}`,
                        sandbox: { ...h.sandbox, lookup: lookupFn },
                    };
                },
            };
            const proc = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === baseProvider.id ? restartedProv : undefined),
                listLocalProviderIds: () => [baseProvider.id],
                observeIntervalMs: 1_000,
            });
            await proc.observeRunningJobs();
        };

        try {
            // (a0) OB2-M1: Changed start + ANY running shape (status 'running', completed/running, unknown/running) -> nothing changes.
            for (const [tag, callId, answer] of [
                ["r1", "ob2m1-run-status", { status: "running" }],
                ["r2", "ob2m1-run-comp", { status: "completed", outcome: { jobTreeState: "running", exitCode: 0, callId: "ob2m1-run-comp" } }],
                ["r3", "ob2m1-run-unk", { status: "unknown", jobTreeState: "running" }],
            ]) {
                const cRun = await spawnCase(tag, callId);
                await runRestartLookup(cRun.origStartId, async (ref) =>
                    answer.outcome ? { ...answer, outcome: { ...answer.outcome, ref } } : answer);
                expect(await stateOf(cRun, callId)).toEqual(["completed", "running", "job_running"]);
            }

            // (a) Changed start + transient PROVIDER_UNAVAILABLE or STALE_EPOCH/ALLOCATION_LOST -> nothing changes.
            const cTransient = await spawnCase("tr", "obm1-transient");
            for (const errObj of [
                new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "transient" }),
                new ToolsSandboxProviderError({ code: "STALE_EPOCH", retryable: false, message: "holder moved on" }),
                new ToolsSandboxProviderError({ code: "ALLOCATION_LOST", retryable: false, message: "not local" }),
            ]) {
                await catalog.pool.query(
                    `UPDATE "${env.cmsSchema}".managed_tool_calls SET job_observed_at = NULL WHERE sandbox_id = $1 AND call_id = 'obm1-transient'`,
                    [cTransient.sandboxId],
                );
                await runRestartLookup(cTransient.origStartId, async () => { throw errObj; });
                expect(await stateOf(cTransient, "obm1-transient")).toEqual(["completed", "running", "job_running"]);
            }

            // (b) Changed start + unknown/unknown.
            const cUnk = await spawnCase("unk", "obm1-unk");
            await runRestartLookup(cUnk.origStartId, async () => ({ status: "unknown", jobTreeState: "unknown" }));
            expect(await stateOf(cUnk, "obm1-unk")).toEqual(["completed", "unknown", "job_running"]);

            // (c) Changed start + notStarted (contradiction for completed call, NEVER an exit!).
            const cNs = await spawnCase("ns", "obm1-notstarted");
            await runRestartLookup(cNs.origStartId, async () => ({ status: "notStarted" }));
            expect(await stateOf(cNs, "obm1-notstarted")).toEqual(["completed", "unknown", "job_running"]);

            // (d) Changed start + non-transient refusal other than STALE_EPOCH/START_CHANGED/ALLOCATION_LOST (e.g. CATALOG_MISMATCH).
            const cRef = await spawnCase("ref", "obm1-refusal");
            await runRestartLookup(cRef.origStartId, async () => {
                throw new ToolsSandboxProviderError({ code: "CATALOG_MISMATCH", retryable: false, message: "unrecoverable refusal" });
            });
            expect(await stateOf(cRef, "obm1-refusal")).toEqual(["completed", "unknown", "job_running"]);

            // (e) Changed start + completed/exited -> settled as exited.
            const cCompEx = await spawnCase("cex", "obm1-comp-exited");
            await runRestartLookup(cCompEx.origStartId, async (ref) => ({
                status: "completed",
                outcome: { jobTreeState: "exited", exitCode: 0, callId: ref.callId, ref },
            }));
            expect(await stateOf(cCompEx, "obm1-comp-exited")).toEqual(["completed", "exited"]);

            // (f) Changed start + unknown/exited -> settled as exited.
            const cUnkEx = await spawnCase("uex", "obm1-unk-exited");
            await runRestartLookup(cUnkEx.origStartId, async () => ({ status: "unknown", jobTreeState: "exited" }));
            expect(await stateOf(cUnkEx, "obm1-unk-exited")).toEqual(["completed", "exited"]);
        } finally {
            for (const sbxId of createdSandboxes) {
                await releaseSandboxSafe(baseProvider, catalog, sbxId);
            }
        }
    });

    it("9 & 10: two workers do NOT look up the same call twice in one interval (SKIP LOCKED), and Worker-only deployment pays 0 observer SQL statements", { timeout: TIMEOUT }, async () => {
        const workDir = join(home, "two-workers-910");
        mkdirSync(workDir, { recursive: true });
        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:tw": workDir },
            supportsBackground: true,
        });
        let lookupCount = 0;
        const countingProvider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async acquire(req) {
                const h = await baseProvider.acquire(req);
                return {
                    ...h,
                    sandbox: {
                        ...h.sandbox,
                        async lookup(ref, sig) {
                            lookupCount += 1;
                            return h.sandbox.lookup(ref, sig);
                        },
                    },
                };
            },
        };
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(baseProvider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
        const agentCat = makeAgentCatalog();

        const sessId = randomUUID();
        let sandboxId = null;

        try {
            // 10. Worker-only deployment (listLocalProviderIds returns []) executes 0 observer SQL queries!
            const probe = instrumentPool(catalog.pool);
            try {
                const workerOnlyProcessor = new ToolsSandboxCleanupProcessor({
                    catalog,
                    getProvider: () => undefined,
                    listLocalProviderIds: () => [],
                });
                probe.reset();
                await workerOnlyProcessor.observeRunningJobs();
                expect(probe.snapshot()).toEqual([]);
            } finally {
                probe.restore();
            }

            // 9. Two workers racing against the same due call only look it up ONCE in one interval!
            await catalog.createSession(sessId, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                resolvedToolsSandboxProfile: { providerId: baseProvider.id, profileId: "proc-runtime24", profileRevision: "r1" },
            });
            const bind = await catalog.requireSessionSandboxBinding(sessId);
            sandboxId = bind.sandboxId;
            const ws = {
                workspaceRef: `ws:tw:${sandboxId}`,
                revision: "wrev-tw",
                folders: [{ name: "work", sourceRef: "src:tw", checkoutRef: `chk:tw:${sandboxId}`, readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            };
            const disp = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId: "w-tw" });
            const jobTag = `jx1-tw-${randomUUID().slice(0, 8)}`;
            await disp.invoke({
                sessionId: sessId,
                role: "agent",
                callId: "tw-bg-1",
                turnId: "0.0",
                sourceCallId: "tw-s1",
                name: "spawn_tree",
                arguments: { mode: "leader_exit", jobTag, durationMs: 800 },
                executionClass: "write",
                catalog: agentCat,
                workspace: ws,
            });

            const fixedNow = new Date();
            const procA = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === baseProvider.id ? countingProvider : undefined),
                listLocalProviderIds: () => [baseProvider.id],
                observeIntervalMs: 10_000,
                now: () => fixedNow,
            });
            const procB = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === baseProvider.id ? countingProvider : undefined),
                listLocalProviderIds: () => [baseProvider.id],
                observeIntervalMs: 10_000,
                now: () => fixedNow,
            });

            await Promise.all([procA.observeRunningJobs(), procB.observeRunningJobs()]);
            expect(lookupCount).toBe(1);

            await waitForJobExit(baseProvider, jobTag);
        } finally {
            if (sandboxId) await releaseSandboxSafe(baseProvider, catalog, sandboxId);
        }
    });

    it("11 (E19): example repo provider releaseSandbox(preserved=true) logs owner-free info line and surfaces 'files kept' in list and inspect on the deleted sandbox", { timeout: TIMEOUT }, async () => {
        const { execFileSync } = await import("node:child_process");
        const { createRepoService, MARKER_FILE } = await import("../../examples/repo-workspaces/repo-service.mjs");
        const { createRepoWorkspaceProvider } = await import("../../examples/repo-workspaces/provider.mjs");

        const e19Dir = join(home, "e19-repo");
        const upstream = join(e19Dir, "upstream-app.git");
        const seed = join(e19Dir, "seed");
        const repoRoot = join(e19Dir, "git");
        mkdirSync(upstream, { recursive: true });
        mkdirSync(repoRoot, { recursive: true });
        writeFileSync(join(repoRoot, MARKER_FILE), "ok\n");
        execFileSync("git", ["init", "--bare", "-b", "main", upstream]);
        execFileSync("git", ["clone", upstream, seed]);
        execFileSync("git", ["-C", seed, "config", "user.email", "test@example.com"]);
        execFileSync("git", ["-C", seed, "config", "user.name", "Test"]);
        writeFileSync(join(seed, "README.md"), "init\n");
        execFileSync("git", ["-C", seed, "add", "."]);
        execFileSync("git", ["-C", seed, "commit", "-m", "init"]);
        execFileSync("git", ["-C", seed, "push", "origin", "HEAD:main"]);

        const svc = await createRepoService({
            root: repoRoot,
            rootName: "git",
            stateFile: join(e19Dir, "state.json"),
            port: 0,
            host: "127.0.0.1",
            refMintToken: "tok",
            hostToken: "host-tok",
            repos: { app: { remote: upstream } },
        });
        const baseUrl = await svc.listen(0);
        await svc.refresh();

        const workspaceProvider = createRepoWorkspaceProvider({
            roots: [{ name: "git", path: repoRoot }],
            serviceUrls: { git: baseUrl },
            hostToken: "host-tok",
        });
        const provider = new SupervisedProcessToolsSandboxProvider();
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);

        const mgmtService = new ToolsSandboxManagementService({
            store: new CatalogToolsSandboxManagementStore(catalog),
            providerRegistry: providers,
            workspaceProvider,
        });
        const caller = {
            ...ANA,
            isAdmin: false,
            adminScope: "unrestricted",
            roles: ["user"],
        };

        const infoLogs = [];
        const origInfo = console.info;
        console.info = (...args) => { infoLogs.push(args.map(String).join(" ")); };
        try {
            const created = await mgmtService.createToolsSandbox(caller, {
                name: `e19-dirty-${randomUUID().slice(0, 8)}`,
                profileId: "proc-runtime24",
                idempotencyKey: `e19-key-${randomUUID().slice(0, 8)}`,
                workspace: { root: "git", folder: "app" },
            });
            // Plant uncommitted dirty work in the retained checkout so repo-service preserves it on release.
            const dirtyPath = join(repoRoot, "sandboxes", created.sandboxId, "app", "uncommitted-work.txt");
            writeFileSync(dirtyPath, "do not lose\n");

            await mgmtService.deleteToolsSandbox(caller, {
                sandboxId: created.sandboxId,
                version: created.version,
            });

            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === provider.id ? provider : undefined),
                listLocalProviderIds: () => [provider.id],
                workspaceProvider,
            });
            await processor.drain();

            // 1. Exact owner-free info log line emitted once.
            const expectedLog = `sandbox ${created.sandboxId} files kept: uncommitted or unpushed work`;
            expect(infoLogs).toContain(expectedLog);
            expect(expectedLog.includes(ANA.subject)).toBe(false);
            expect(expectedLog.includes(ANA.provider)).toBe(false);

            // 2. Both list (includeDeleted) and inspect show 'files kept' on the deleted sandbox!
            const listed = await mgmtService.listToolsSandboxes(caller, { includeDeleted: true });
            const listedRow = listed.sandboxes.find((s) => s.sandboxId === created.sandboxId);
            expect(listedRow?.state).toBe("deleted");
            expect(listedRow?.filesPreserved).toBe(true);
            expect(listedRow?.filesStatus).toBe("files kept");

            const inspected = await mgmtService.getToolsSandbox(caller, created.sandboxId);
            expect(inspected.state).toBe("deleted");
            expect(inspected.filesPreserved).toBe(true);
            expect(inspected.filesStatus).toBe("files kept");
        } finally {
            console.info = origInfo;
            await svc.close();
        }
    });

    it("12 (OB-m3 & OB-m4): malformed acquired handle is rejected by validateToolsSandboxAcquired (do nothing), and hung provider aborts cleanly within observeCallTimeoutMs", { timeout: TIMEOUT }, async () => {
        const workDir = join(home, "ob-m3-m4");
        mkdirSync(workDir, { recursive: true });
        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:m34": workDir },
            supportsBackground: true,
        });
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(baseProvider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
        const agentCat = makeAgentCatalog();

        const sessId = randomUUID();
        let sandboxId = null;

        try {
            await catalog.createSession(sessId, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                resolvedToolsSandboxProfile: { providerId: baseProvider.id, profileId: "proc-runtime24", profileRevision: "r1" },
            });
            const bind = await catalog.requireSessionSandboxBinding(sessId);
            sandboxId = bind.sandboxId;
            const checkoutRef = `chk:m34:${sandboxId}`;
            const ws = {
                workspaceRef: `ws:m34:${sandboxId}`,
                revision: "wrev-m34",
                folders: [{ name: "work", sourceRef: "src:m34", checkoutRef, readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            };
            const disp = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId: "w-m34" });
            const jobTag = `jx1-m34-${randomUUID().slice(0, 8)}`;
            await disp.invoke({
                sessionId: sessId,
                role: "agent",
                callId: "m34-bg-1",
                turnId: "0.0",
                sourceCallId: "m34-s1",
                name: "spawn_tree",
                arguments: { mode: "leader_exit", jobTag, durationMs: 300 },
                executionClass: "write",
                catalog: agentCat,
                workspace: ws,
            });
            expect(await waitForJobExit(baseProvider, jobTag)).toBe(true);

            // OB-m3: Malformed acquired handle (invalid startId / missing sandbox methods) -> validateToolsSandboxAcquired rejects -> do nothing!
            const badHandleProvider = {
                id: baseProvider.id,
                listProfiles: () => baseProvider.listProfiles(),
                releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
                async acquire() {
                    return { kind: "managed", startId: "", sandbox: {}, workspaceRevision: null, catalogDigest: null };
                },
            };
            let clockMs = Date.now();
            const procBad = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === baseProvider.id ? badHandleProvider : undefined),
                listLocalProviderIds: () => [baseProvider.id],
                observeIntervalMs: 1_000,
                now: () => new Date(clockMs),
            });
            const resBad = await procBad.observeRunningJobs();
            expect(resBad.observed).toBe(0);
            expect((await writerLeases.list([checkoutRef])).length).toBe(1);

            // OB-m4: Hung provider never resolves acquire -> aborted cleanly within observeCallTimeoutMs (150ms)!
            let sawAbort = false;
            let abortedAfter;
            const hungProvider = {
                id: baseProvider.id,
                listProfiles: () => baseProvider.listProfiles(),
                releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
                acquire(req) {
                    const asked = Date.now();
                    return new Promise((_, reject) => {
                        req.signal.addEventListener("abort", () => {
                            sawAbort = true;
                            abortedAfter = Date.now() - asked;
                            reject(req.signal.reason ?? new Error("aborted"));
                        }, { once: true });
                    });
                },
            };
            clockMs += 2_000;
            const procHung = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === baseProvider.id ? hungProvider : undefined),
                listLocalProviderIds: () => [baseProvider.id],
                observeIntervalMs: 1_000,
                observeCallTimeoutMs: 150,
                now: () => new Date(clockMs),
            });
            const resHung = await procHung.observeRunningJobs();
            expect(sawAbort).toBe(true);
            expect(abortedAfter, "the limit of 150 ms, not the default of 5 s").toBeLessThan(3_000);
            expect(resHung.observed).toBe(0);
            expect((await writerLeases.list([checkoutRef])).length).toBe(1);
        } finally {
            if (sandboxId) await releaseSandboxSafe(baseProvider, catalog, sandboxId);
        }
    });

    it("13. cb-m1: live-turn catalog change raced by read-only observer reconcile recovers via one bounded forced-advance retry; genuine unsupported catalog still fails closed", { timeout: TIMEOUT }, async () => {
        const workDir = join(home, "cbm1-dir");
        mkdirSync(workDir, { recursive: true });
        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:cbm1": workDir },
            supportsBackground: true,
        });
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
        let sandboxId = null;
        try {
            const res = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: `cbm1-${randomUUID()}`,
                inputHash: computeToolsSandboxInputHash("create", { k: "cbm1" }),
                name: `cbm1-${randomUUID().slice(0, 8)}`,
                providerId: baseProvider.id,
                profileId: "proc-runtime24",
                profileRevision: "r1",
            });
            const box = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId,
                workspaceRef: `ws:cbm1:${res.sandbox.sandboxId}`,
                workspaceRevision: "wrev-1",
            });
            sandboxId = box.sandboxId;
            const sid = randomUUID();
            const checkoutRef = `chk:cbm1-${sandboxId}`;
            const workspace = {
                workspaceRef: box.workspaceRef,
                revision: "wrev-1",
                folders: [{ name: "work", sourceRef: "src:cbm1", checkoutRef, readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            };
            await catalog.createSession(sid, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId } });

            const catV1 = makeAgentCatalog();
            // Second valid catalog digest (e.g. model/skill added another supported tool):
            const toolsV2 = [
                ...catV1.tools,
                { name: "read_file", inputSchema: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" } } } },
            ];
            const catV2 = {
                ref: "proc-runtime24:r1:jx1-v2",
                digest: computeToolsSandboxCatalogDigest(toolsV2),
                tools: toolsV2,
            };

            // Wrap provider so on the SAME dispatcher (which already cached catV1 in _lastChannelMeta,
            // so Turn 2 sets catalogOrWsChanged = true -> initialForceAdvance = true!), the FIRST
            // invoke acquire with catV2 at E = 2 is raced by the observer's read-only reconcile acquire
            // at E = 2 (per contract REC-2, provider freezes catV1 at E = 2, so the turn's invoke
            // acquire at E = 2 with catV2 hits CATALOG_MISMATCH!).
            let racedOnce = false;
            const invokeEpochs = [];
            const racedProvider = {
                id: baseProvider.id,
                listProfiles: () => baseProvider.listProfiles(),
                releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
                async acquire(req) {
                    if (req.intent === "invoke" && req.catalog?.digest === catV2.digest) {
                        invokeEpochs.push(req.member.leaseEpoch);
                        if (!racedOnce) {
                            racedOnce = true;
                            const obsProc = new ToolsSandboxCleanupProcessor({
                                catalog,
                                getProvider: (id) => (id === baseProvider.id ? baseProvider : undefined),
                                listLocalProviderIds: () => [baseProvider.id],
                                observeIntervalMs: 1_000,
                            });
                            const obsRes = await obsProc.observeRunningJobs();
                            expect(obsRes.observed).toBe(1);
                        }
                    }
                    return baseProvider.acquire(req);
                },
            };
            const regRaced = new ToolsSandboxProviderRegistry();
            regRaced.register(racedProvider);
            const dispRaced = new ToolsSandboxDispatcher({
                providers: regRaced.asReadOnlyView(),
                authority,
                journal,
                writerLeases,
                ownerId: "w-cbm1",
            });

            // 1. Start a live background write job on epoch E = 1 with catV1 through dispRaced
            //    (populates _lastChannelMeta with catV1.digest).
            const bgTag = `cbm1-bg-${randomUUID().slice(0, 8)}`;
            const bgRes = await dispRaced.invoke({
                sessionId: sid, role: "agent", callId: "cbm1-bg", turnId: "t1", sourceCallId: "s1",
                name: "spawn_tree", arguments: { mode: "leader_exit", jobTag: bgTag, durationMs: 10_000 },
                executionClass: "write", catalog: catV1, workspace,
            });
            expect(bgRes.jobTreeState).toBe("running");

            // Make the call immediately due for observation.
            await catalog.pool.query(
                `UPDATE "${env.cmsSchema}".managed_tool_calls SET job_observed_at = NULL WHERE sandbox_id = $1 AND call_id = 'cbm1-bg'`,
                [sandboxId],
            );

            // 2. Live turn with catV2 on SAME dispatcher (initialForceAdvance = true):
            //    observer races at E = 2 and freezes catV1; turn MUST recover via ONE bounded forced-advance retry (E=2 -> E=3)!
            const resV2 = await dispRaced.invoke({
                sessionId: sid, role: "agent", callId: "cbm1-v2-echo", turnId: "t2", sourceCallId: "s2",
                name: "echo", arguments: { msg: "after-race" },
                executionClass: "read", catalog: catV2, workspace,
            });
            expect(resV2.exitCode).toBe(0);
            expect(racedOnce).toBe(true);
            expect(invokeEpochs.length).toBe(2);

            // 3. Genuine unsupported catalog STILL fails closed with CATALOG_MISMATCH after at most 1 retry!
            let badAttempts = 0;
            const badTools = [...catV1.tools, { name: "nonexistent_tool_cbm1", inputSchema: { type: "object" } }];
            const catBad = {
                ref: "proc-runtime24:r1:jx1-bad",
                digest: computeToolsSandboxCatalogDigest(badTools),
                tools: badTools,
            };
            const badProvider = {
                id: baseProvider.id,
                listProfiles: () => baseProvider.listProfiles(),
                releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
                async acquire(req) {
                    if (req.intent === "invoke" && req.catalog?.digest === catBad.digest) badAttempts += 1;
                    return baseProvider.acquire(req);
                },
            };
            const regBad = new ToolsSandboxProviderRegistry();
            regBad.register(badProvider);
            const dispBad = new ToolsSandboxDispatcher({
                providers: regBad.asReadOnlyView(),
                authority,
                journal,
                writerLeases,
                ownerId: "w-cbm1-bad",
            });
            await expect(dispBad.invoke({
                sessionId: sid, role: "agent", callId: "cbm1-bad", turnId: "t3", sourceCallId: "s3",
                name: "echo", arguments: { msg: "bad" },
                executionClass: "read", catalog: catBad, workspace,
            })).rejects.toMatchObject({ code: "CATALOG_MISMATCH" });
            expect(badAttempts).toBeLessThanOrEqual(2);
        } finally {
            if (sandboxId) await releaseSandboxSafe(baseProvider, catalog, sandboxId);
        }
    });

    it("14. cb-m2: ALLOCATION_LOST ignored without flag (reference provider on another worker); reported & fenced when allocationLossVisibleFromAnyWorker=true (the pod stops, its release frees the checkout, a late loss reports nothing)", { timeout: TIMEOUT }, async () => {
        const workDir = join(home, "cbm2-dir");
        mkdirSync(workDir, { recursive: true });
        const providerWorker1 = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:cbm2": workDir },
            supportsBackground: true,
        });
        const providerWorker2 = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:cbm2": workDir },
            supportsBackground: true,
        }); // Reference provider on another worker: lacks allocation AND omits allocationLossVisibleFromAnyWorker!
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
        let sandboxId = null;
        try {
            const res = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: `cbm2-${randomUUID()}`,
                inputHash: computeToolsSandboxInputHash("create", { k: "cbm2" }),
                name: `cbm2-${randomUUID().slice(0, 8)}`,
                providerId: providerWorker1.id,
                profileId: "proc-runtime24",
                profileRevision: "r1",
            });
            const box = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId,
                workspaceRef: `ws:cbm2:${res.sandbox.sandboxId}`,
                workspaceRevision: "wrev-1",
            });
            sandboxId = box.sandboxId;
            const sidA = randomUUID();
            const sidB = randomUUID();
            const checkoutRef = `chk:cbm2-${sandboxId}`;
            const workspace = {
                workspaceRef: box.workspaceRef,
                revision: "wrev-1",
                folders: [{ name: "work", sourceRef: "src:cbm2", checkoutRef, readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            };
            await catalog.createSession(sidA, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId } });
            await catalog.createSession(sidB, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId } });
            const bindA = await catalog.requireSessionSandboxBinding(sidA);

            const cat = makeAgentCatalog();
            const reg1 = new ToolsSandboxProviderRegistry();
            reg1.register(providerWorker1);
            const disp1 = new ToolsSandboxDispatcher({
                providers: reg1.asReadOnlyView(),
                authority,
                journal,
                writerLeases,
                ownerId: "w-cbm2-1",
                acquireStoppingMaxWaitMs: 200,
                acquireStoppingPollMs: 50,
            });

            // Member A starts a background write job holding checkoutRef on allocation A1.
            const bgTag = `cbm2-bg-${randomUUID().slice(0, 8)}`;
            const bgRes = await disp1.invoke({
                sessionId: sidA, role: "agent", callId: "cbm2-bg", turnId: "t1", sourceCallId: "s1",
                name: "spawn_tree", arguments: { mode: "leader_exit", jobTag: bgTag, durationMs: 10_000 },
                executionClass: "write", catalog: cat, workspace,
            });
            expect(bgRes.jobTreeState).toBe("running");
            const alloc1 = (await catalog.getToolsSandbox(sandboxId)).allocationId;
            expect(alloc1).toBeTruthy();

            // (a) Reference provider WITHOUT allocationLossVisibleFromAnyWorker on another worker:
            //     providerWorker2 throws ALLOCATION_LOST -> observer MUST report NOTHING!
            expect(providerWorker2.allocationLossVisibleFromAnyWorker).toBeUndefined();
            const procWorker2 = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === providerWorker2.id ? providerWorker2 : undefined),
                listLocalProviderIds: () => [providerWorker2.id],
                observeIntervalMs: 1_000,
            });
            const resNoFlag = await procWorker2.observeRunningJobs();
            expect(resNoFlag.lossReported).toBe(0);
            expect((await catalog.getToolsSandbox(sandboxId)).computeState).toBe("running");
            expect((await writerLeases.list([checkoutRef]))[0]?.state).toBe("job_running");

            // (b) Provider WITH allocationLossVisibleFromAnyWorker = true:
            //     idle holder's pod dies -> ALLOCATION_LOST reported within ONE sweep!
            await catalog.pool.query(
                `UPDATE "${env.cmsSchema}".managed_tool_calls SET job_observed_at = NULL WHERE sandbox_id = $1 AND call_id = 'cbm2-bg'`,
                [sandboxId],
            );
            const crossWorkerLostProvider = {
                id: providerWorker1.id,
                allocationLossVisibleFromAnyWorker: true,
                listProfiles: () => providerWorker1.listProfiles(),
                releaseSession: (req) => providerWorker1.releaseSession(req), stop: (req) => providerWorker1.stop(req), release: (req) => providerWorker1.release(req),
                async acquire() {
                    throw new ToolsSandboxProviderError({
                        code: "ALLOCATION_LOST",
                        retryable: false,
                        message: "Shared allocation pod vanished.",
                    });
                },
            };
            const procCross = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === providerWorker1.id ? crossWorkerLostProvider : undefined),
                listLocalProviderIds: () => [providerWorker1.id],
                observeIntervalMs: 1_000,
            });
            const resCross = await procCross.observeRunningJobs();
            expect(resCross.lossReported).toBe(1);

            // Lost is not gone: the pod stops, and the command keeps its row and its lock until the release is confirmed.
            const stateNow = async () => {
                const { status, jobTreeState } = await catalog.getManagedToolCall({ sandboxId, lifetimeId: bindA.lifetimeId, role: "agent", callId: "cbm2-bg" });
                return [(await catalog.getToolsSandbox(sandboxId)).computeState, status, jobTreeState, ...(await writerLeases.list([checkoutRef])).map((lease) => lease.state)];
            };
            expect(await stateNow()).toEqual(["stopping", "completed", "running", "job_running"]);

            // Peer member B cannot start a call while the pod stops, and may try again.
            await expect(disp1.invoke({
                sessionId: sidB, role: "agent", callId: "cbm2-peer-b", turnId: "t1", sourceCallId: "sb1",
                name: "echo", arguments: { msg: "peer-b" },
                executionClass: "read", catalog: cat, workspace,
            })).rejects.toMatchObject({ code: "SANDBOX_BUSY", retryable: true });

            // The release frees the checkout, and peer B writes. Nobody confirms anything.
            await procCross.drain();
            expect(await stateNow()).toEqual(["stopped", "completed", "exited"]);
            const peerWrite = await disp1.invoke({
                sessionId: sidB, role: "agent", callId: "cbm2-peer-b-write", turnId: "t2", sourceCallId: "sb2",
                name: "write_file", arguments: { sourceRef: "src:cbm2", relativePath: "after-loss.txt", content: "ok" },
                executionClass: "write", catalog: cat, workspace,
            });
            expect(peerWrite.exitCode).toBe(0);

            // (c) Late ALLOCATION_LOST for an allocation that is NO LONGER current reports NOTHING!
            const bg2Tag = `cbm2-bg2-${randomUUID().slice(0, 8)}`;
            const bg2 = await disp1.invoke({
                sessionId: sidA, role: "agent", callId: "cbm2-bg-a2", turnId: "t2", sourceCallId: "s2",
                name: "spawn_tree", arguments: { mode: "leader_exit", jobTag: bg2Tag, durationMs: 10_000 },
                executionClass: "write", catalog: cat, workspace,
            });
            expect(bg2.jobTreeState).toBe("running");
            const alloc2 = (await catalog.getToolsSandbox(sandboxId)).allocationId;
            expect(alloc2).not.toBe(alloc1);

            await catalog.pool.query(
                `UPDATE "${env.cmsSchema}".managed_tool_calls SET job_observed_at = NULL WHERE sandbox_id = $1 AND call_id = 'cbm2-bg-a2'`,
                [sandboxId],
            );
            const alloc3 = `alloc-newer-${randomUUID().slice(0, 8)}`;
            const lateLostProvider = {
                id: providerWorker1.id,
                allocationLossVisibleFromAnyWorker: true,
                listProfiles: () => providerWorker1.listProfiles(),
                releaseSession: (req) => providerWorker1.releaseSession(req), stop: (req) => providerWorker1.stop(req), release: (req) => providerWorker1.release(req),
                async acquire(req) {
                    expect(req.binding.allocationId).toBe(alloc2);
                    // Simulate sandbox already moved to alloc3 while acquire for alloc2 was in flight!
                    await catalog.pool.query(
                        `UPDATE "${env.cmsSchema}".tools_sandboxes SET allocation_id = $2 WHERE sandbox_id = $1`,
                        [sandboxId, alloc3],
                    );
                    throw new ToolsSandboxProviderError({
                        code: "ALLOCATION_LOST",
                        retryable: false,
                        message: "Late loss for superseded allocation A2.",
                    });
                },
            };
            const procLate = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === providerWorker1.id ? lateLostProvider : undefined),
                listLocalProviderIds: () => [providerWorker1.id],
                observeIntervalMs: 1_000,
            });
            const resLate = await procLate.observeRunningJobs();
            expect(resLate.lossReported).toBe(0);
            const sbAfterLate = await catalog.getToolsSandbox(sandboxId);
            expect(sbAfterLate.computeState).toBe("running");
            expect(sbAfterLate.allocationId).toBe(alloc3);
            expect((await writerLeases.list([checkoutRef]))[0]?.state).toBe("job_running");
        } finally {
            if (sandboxId) await releaseSandboxSafe(providerWorker1, catalog, sandboxId);
        }
    });
});
