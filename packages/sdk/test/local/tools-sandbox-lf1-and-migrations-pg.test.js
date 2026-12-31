/**
 * Real PostgreSQL 16 tests:
 *   - A finished background command that the sandbox does not know any more keeps status "completed", and its tree is "unknown".
 *     Its checkout stays locked until the release of the pod is confirmed. Nobody has to confirm anything.
 *   - A cancel that the sandbox accepts proves nothing: only its next answer says if the command still runs.
 *   - A person's stop ends all commands in the pod and names them. The lock of a save outside the pod stays.
 *   - D3-m1: idle sweep enforces >= 60 s floor in both cleanup processor & CMS sweep SQL.
 *   - D3-m2: migration 0117 creates `idx_managed_tool_calls_sandbox_updated_at`.
 *   - seam-m3: lookup `{ status: "unknown", jobTreeState: "running" }` closes an open write as cut, with
 *     `job_tree_state = 'running'`.
 *   - MG-M2: migration 0117 locks `sessions, tools_sandboxes, session_sandbox_bindings` in
 *     global order, runs safely twice, and causes zero `40P01` deadlocks under concurrent
 *     soft deletes and turn starts on real PostgreSQL 16.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, expect, it } from "vitest";
import crypto from "node:crypto";
import pg from "pg";

import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import {
    ToolsSandboxCleanupProcessor,
    ToolsSandboxDispatcher,
    ToolsSandboxManagementService,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    buildToolsSandboxCatalogRef,
    computeToolsSandboxCatalogDigest,
} from "../../dist/index.js";
import { createCmsCheckoutWriterLeaseStore, createCmsManagedToolCallJournalStore, createCmsToolsSandboxAuthorityStore } from "../../dist/tools-sandbox-journal.js";
import { InMemoryManagedToolCallJournalStore, InMemoryToolsSandboxWriterLeaseStore } from "../../dist/testing/index.js";
import { CALL_MAY_STILL_RUN } from "../../dist/tools-sandbox-call-end.js";
import { CatalogToolsSandboxManagementStore } from "../../dist/tools-sandbox-management.js";
import { migration_0117_tools_sandbox_compute_stop } from "../../dist/migrations/tools-sandbox-compute-stop-0117.js";
import { CMS_MIGRATIONS } from "../../dist/cms-migrations.js";
import { runMigrations } from "../../dist/pg-migrator.js";

const TIMEOUT = 60_000;
const getEnv = useSuiteEnv(import.meta.url);

const OWNER = { provider: "aad", subject: "user-lf1" };
const OWNER_ID = "aad:user-lf1";
const OWNER_PRINCIPAL = { provider: "aad", subject: "user-lf1", isAdmin: false };

const AGENT_TOOLS = [
    { name: "bash", parameters: { type: "object" } },
    { name: "view", parameters: { type: "object" } },
];
const AGENT_CATALOG = {
    ref: buildToolsSandboxCatalogRef("proc-runtime24", "r1", "agent"),
    digest: computeToolsSandboxCatalogDigest(AGENT_TOOLS),
    tools: AGENT_TOOLS,
};

function makeWorkspace(checkoutRef) {
    return {
        workspaceRef: `ws:lf1:${checkoutRef}`,
        revision: `wrev-${checkoutRef}`,
        folders: [{
            name: "work",
            sourceRef: `src:${checkoutRef}`,
            checkoutRef,
            readOnly: false,
            required: true,
        }],
        workingDirectory: { folder: "work", relativePath: "" },
    };
}

function makeProvider({ invokeHandler, lookupHandler, cancelHandler, startIdFn, idleTimeoutSeconds = 300 } = {}) {
    let acqSeq = 0;
    return {
        id: "fake-lf1",
        async listProfiles() {
            return [{
                profileId: "proc-runtime24",
                revision: "r1",
                label: "Fake LF1",
                accessSummary: "isolated",
                modes: ["shared", "dedicated"],
                available: true,
                programs: ["bash", "view"],
                supportsBackground: true,
                idleTimeoutSeconds,
            }];
        },
        async acquire(req) {
            acqSeq += 1;
            const startId = startIdFn ? startIdFn(acqSeq, req) : `start-lf1-${acqSeq}`;
            return {
                kind: "managed",
                startId,
                workspaceRevision: req.workspace?.revision ?? null,
                catalogDigest: req.catalog?.digest ?? null,
                sandbox: {
                    async invoke(call, sig) {
                        if (invokeHandler) return invokeHandler(call, req, startId, sig);
                        return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
                    },
                    async lookup(ref, sig) {
                        if (lookupHandler) return lookupHandler(ref, req, startId, sig);
                        return { status: "completed", outcome: { callId: ref.callId, ref, result: {}, exitCode: 0, jobTreeState: "exited" } };
                    },
                    async cancel(ref, sig) {
                        if (cancelHandler) return cancelHandler(ref, req, startId, sig);
                    },
                    async readOutput() { return new Uint8Array(); },
                },
            };
        },
        async releaseSession() {}, async stop() {}, async release() {},
    };
}

async function seedShared(catalog, { memberCount = 2 } = {}) {
    const id = `lf1-${crypto.randomUUID().slice(0, 8)}`;
    const checkoutRef = `chk-${id}`;
    const workspace = makeWorkspace(checkoutRef);
    const reserved = await catalog.reserveSharedToolsSandbox({
        requestKey: `idem-${id}`,
        owner: OWNER,
        name: `sb-${id}`,
        inputHash: `ih-${id}`,
        providerId: "fake-lf1",
        profileId: "proc-runtime24",
        profileRevision: "r1",
    });
    const sandbox = await catalog.completeSharedToolsSandboxRetention({
        sandboxId: reserved.sandbox.sandboxId,
        workspaceRef: workspace.workspaceRef,
        workspaceRevision: workspace.revision,
    });
    const sessions = [];
    for (let i = 0; i < memberCount; i += 1) {
        const sid = `sess-${id}-${i}`;
        await catalog.createSession(sid, {
            owner: OWNER,
            toolsSandbox: { kind: "shared", sandboxId: sandbox.sandboxId },
        });
        const bind = await catalog.requireSessionSandboxBinding(sid);
        sessions.push({ sessionId: sid, lifetimeId: bind.lifetimeId });
    }
    return { sandbox, workspace, checkoutRef, sessions };
}

describe("commands that the sandbox does not know any more, idle floor and migration 0117 (Real PG16)", () => {
    it("a background command that the sandbox does not know any more keeps its checkout locked until the pod is released; then another member writes, and nobody confirms anything", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const { sandbox, workspace, checkoutRef, sessions } = await seedShared(catalog, { memberCount: 2 });
            const [sA, sB] = sessions;

            let currentStartId = "start-boot-1";
            let lookupBehavior = "unknown_unobservable";
            const prov = makeProvider({
                startIdFn: () => currentStartId,
                async invokeHandler(call) {
                    if (call.callId === "c-lf1-auto" || call.callId === "c-lf1-cancel") {
                        return { callId: call.callId, ref: call.ref, result: { shellId: call.callId }, exitCode: 0, jobTreeState: "running" };
                    }
                    return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
                },
                async lookupHandler(ref) {
                    if (lookupBehavior === "unknown_running") {
                        return { status: "unknown", jobTreeState: "running" };
                    }
                    if (lookupBehavior === "unknown_unobservable") {
                        return { status: "unknown", jobTreeState: "unknown" };
                    }
                    if (lookupBehavior === "start_changed_then_unknown") {
                        lookupBehavior = "unknown_unobservable";
                        throw new ToolsSandboxProviderError({ code: "START_CHANGED", retryable: false, message: "executor restarted" });
                    }
                    return { status: "completed", outcome: { callId: ref.callId, ref, result: {}, exitCode: 0, jobTreeState: "exited" } };
                },
                async cancelHandler() {
                    return { cancelled: true };
                },
            });
            const rowOf = async (session, callId) => {
                const { status, jobTreeState } = await catalog.getManagedToolCall({ sandboxId: sandbox.sandboxId, lifetimeId: session.lifetimeId, role: "agent", callId });
                return `${status}, ${jobTreeState}`;
            };
            const locks = async () => (await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).map((lease) => `${lease.sessionId} ${lease.leaseState}`);
            const reg = new ToolsSandboxProviderRegistry();
            reg.register(prov);
            const authority = createCmsToolsSandboxAuthorityStore(catalog);
            const journal = createCmsManagedToolCallJournalStore(catalog);
            const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
            const disp = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority,
                journal,
                writerLeases,
                ownerId: "w-lf1",
                stopPollMaxMs: 120,
                lookupPollIntervalMs: 30,
            });
            const mgmt = new ToolsSandboxManagementService({
                store: new CatalogToolsSandboxManagementStore(catalog),
                providers: reg.asReadOnlyView(),
            });

            // 1. Member A runs background write c-lf1-auto on start-boot-1 -> completed/running, checkout lease job_running.
            await disp.invoke({
                sessionId: sA.sessionId, role: "agent", callId: "c-lf1-auto", turnId: "t1", sourceCallId: "s1",
                name: "bash", arguments: { command: "bg-auto" }, executionClass: "write", catalog: AGENT_CATALOG, workspace,
            });

            // 2. The same start gives no answer about it, then says that it runs. Its result stays, and so does the lock.
            const sweep = async (admittedToolNames) => await disp.reconcileRunningJobs({
                sessionId: sA.sessionId, role: "agent", catalog: AGENT_CATALOG, workspace, ...(admittedToolNames ? { admittedToolNames } : {}),
            });
            expect(await sweep()).toEqual({ releasedCallIds: [], stillRunningCallIds: [] });
            expect([await rowOf(sA, "c-lf1-auto"), await locks()]).toEqual(["completed, unknown", [`${sA.sessionId} job_running`]]);
            lookupBehavior = "unknown_running";
            expect(await sweep()).toEqual({ releasedCallIds: [], stillRunningCallIds: ["c-lf1-auto"] });
            expect([await rowOf(sA, "c-lf1-auto"), await locks()]).toEqual(["completed, running", [`${sA.sessionId} job_running`]]);

            // 3. The program in the pod started again, and the tool of the command was taken from the session (seam-m7): the cancel
            //    and the look hit START_CHANGED, take a fresh channel, and the new start does not know the command.
            currentStartId = "start-boot-2";
            lookupBehavior = "start_changed_then_unknown";
            expect(await sweep(new Set(["view"]))).toEqual({ releasedCallIds: [], stillRunningCallIds: [] });
            expect([await rowOf(sA, "c-lf1-auto"), await locks()]).toEqual(["completed, unknown", [`${sA.sessionId} job_running`]]);

            // 4. Another member stays locked out, because the command may still write.
            const writeOfB = async (callId, turnId) => await disp.invoke({
                sessionId: sB.sessionId, role: "agent", callId, turnId, sourceCallId: `s-${callId}`,
                name: "bash", arguments: { command: "echo ok" }, executionClass: "write", catalog: AGENT_CATALOG, workspace,
            });
            await expect(writeOfB("c-b-too-early", "t1")).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });

            // 5. While a command of another member runs, the idle stop leaves the pod alone.
            const sbBeforeObs = await catalog.getToolsSandbox(sandbox.sandboxId);
            await catalog.pool.query(
                `INSERT INTO "${env.cmsSchema}".managed_tool_calls
                    (sandbox_id, lifetime_id, role, call_id, session_id, turn_id, source_call_id,
                     tool_name, execution_class, arguments_canonical, input_hash, pinned_context,
                     pinned_context_digest, original_allocation_id, original_start_id,
                     original_lease_epoch, status, job_tree_state)
                 VALUES ($1,$2,'agent','c-b-obs-run',$3,'t1','s-b','bash','write','{}','ih','{}','pd',$4,'start-boot-2',1,'completed','running')`,
                [sandbox.sandboxId, sB.lifetimeId, sB.sessionId, sbBeforeObs.allocationId],
            );
            await catalog.pool.query(
                `UPDATE "${env.cmsSchema}".tools_sandboxes SET last_activity_at = now() - interval '2 hours', updated_at = now() - interval '2 hours' WHERE sandbox_id = $1`,
                [sandbox.sandboxId],
            );
            await catalog.pool.query(
                `UPDATE "${env.cmsSchema}".managed_tool_calls SET updated_at = now() - interval '2 hours' WHERE sandbox_id = $1`,
                [sandbox.sandboxId],
            );
            const idleRes = await catalog.sweepStoppableToolsSandboxes({
                providerIds: ["fake-lf1"],
                profileIdleTimeouts: [{ providerId: "fake-lf1", profileId: "proc-runtime24", idleTimeoutSeconds: 60 }],
            });
            expect(idleRes.stoppedSandboxIds, "the idle stop must not end a command that runs").not.toContain(sandbox.sandboxId);

            // 6. A person's stop is not refused, and names both commands.
            const sbReadyStop = await catalog.getToolsSandbox(sandbox.sandboxId);
            const stopRes = await mgmt.stopToolsSandboxCompute(OWNER_PRINCIPAL, {
                sandboxId: sandbox.sandboxId, version: sbReadyStop.version,
            });
            expect(stopRes.state).toBe("stopping");
            expect(stopRes.endedCalls).toEqual([{ callId: "c-lf1-auto", sessionId: sA.sessionId, toolName: "bash" }, { callId: "c-b-obs-run", sessionId: sB.sessionId, toolName: "bash" }]);
            expect(stopRes.warning).toMatch(/This stop ends 2 commands that still run in 2 sessions: bash \[c-lf1-auto\], bash \[c-b-obs-run\]/);
            expect(stopRes.warning).toMatch(/process/i);

            // 7. The order to stop proves nothing yet, so the lock stays until the release is confirmed. Then it ends.
            expect([await rowOf(sA, "c-lf1-auto"), await locks()]).toEqual(["completed, unknown", [`${sA.sessionId} job_running`]]);
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === "fake-lf1" ? prov : null),
                listLocalProviderIds: () => ["fake-lf1"],
            });
            await processor.drain();
            expect((await catalog.getToolsSandbox(sandbox.sandboxId)).computeState).toBe("stopped");
            expect([await rowOf(sA, "c-lf1-auto"), await rowOf(sB, "c-b-obs-run"), await locks()]).toEqual(["completed, exited", "completed, exited", []]);

            // 8. Member B writes in the new pod.
            currentStartId = "start-boot-3";
            lookupBehavior = "exited";
            expect((await writeOfB("c-b-after-lf1", "t2")).jobTreeState).toBe("exited");

            // 9. Provider cancel returning { cancelled: true } + lookup returning { unknown, running }
            //      MUST NEVER record exited or release the checkout lease!
            await disp.invoke({
                sessionId: sB.sessionId, role: "agent", callId: "c-lf1-cancel", turnId: "t3", sourceCallId: "sb3",
                name: "bash", arguments: { command: "bg-cancel" }, executionClass: "write", catalog: AGENT_CATALOG, workspace,
            });
            lookupBehavior = "unknown_running";
            const cancelRunningRes = await disp.cancelCall({
                sessionId: sB.sessionId, role: "agent", callId: "c-lf1-cancel", catalog: AGENT_CATALOG, workspace,
            });
            expect(cancelRunningRes.jobTreeState, "cancel() returning truthy with lookup {unknown,running} must NEVER record exited").toBe("running");
            const callStillRunning = await catalog.getManagedToolCall({
                sandboxId: sandbox.sandboxId, lifetimeId: sB.lifetimeId, role: "agent", callId: "c-lf1-cancel",
            });
            expect(callStillRunning.status).toBe("completed");
            expect(callStillRunning.jobTreeState).toBe("running");
            expect((await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] }))[0]?.leaseState).toBe("job_running");

            // 10. After a cancel the same start does not know the command any more: its result stays, and its lock too.
            lookupBehavior = "unknown_unobservable";
            expect(await disp.cancelCall({ sessionId: sB.sessionId, role: "agent", callId: "c-lf1-cancel", catalog: AGENT_CATALOG, workspace }))
                .toEqual({ callId: "c-lf1-cancel", found: true, jobTreeState: "unknown" });
            expect([await rowOf(sB, "c-lf1-cancel"), await locks()]).toEqual(["completed, unknown", [`${sB.sessionId} job_running`]]);

            // 11. The stores in memory keep the same rule: the lock stays with an unknown tree, and ends with the command.
            const jMem = new InMemoryManagedToolCallJournalStore();
            const lMem = new InMemoryToolsSandboxWriterLeaseStore();
            lMem.attachJournal(jMem);
            await jMem.recordPendingAndReserve({
                sandboxId: "sb-mem-lf1", lifetimeId: "l-mem", role: "agent", callId: "c-mem-1",
                sessionId: "s-mem", turnId: "t1", sourceCallId: "s1", toolName: "bash", executionClass: "write",
                inputHash: "ih", argumentsCanonical: "{}", pinnedContext: { checkoutRefs: ["chk-mem"] },
                pinnedContextDigest: "pd", allocationId: "alloc-m1", startId: "st-1", leaseEpoch: 1,
                checkoutRefs: ["chk-mem"], holderId: "w-mem",
            });
            await jMem.completeCall({
                sandboxId: "sb-mem-lf1", lifetimeId: "l-mem", role: "agent", callId: "c-mem-1",
                status: "completed", jobTreeState: "running", outcome: { ok: true }, executionClass: "write",
            });
            const memKey = { sandboxId: "sb-mem-lf1", lifetimeId: "l-mem", role: "agent", callId: "c-mem-1" };
            const settleMem = async (tree) => {
                const row = await jMem.updateJobTreeState(memKey, tree);
                await lMem.settleMemberLeases({ sandboxId: "sb-mem-lf1", sessionId: "s-mem", lifetimeId: "l-mem", role: "agent" });
                return [row.status, row.jobTreeState, (await lMem.list(["chk-mem"])).map((lease) => lease.state)];
            };
            expect(await settleMem("unknown")).toEqual(["completed", "unknown", ["job_running"]]);
            expect(await settleMem("exited")).toEqual(["completed", "exited", []]);
        } finally {
            await catalog.close();
        }
    });

    it("D3-m1 + D3-m2 + seam-m3 (PG16): idle sweep enforces >= 60 s floor in processor & SQL; migration 0117 creates updated_at DESC index; a write that the sandbox lost but that still runs closes as cut, and keeps its lock", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            // D3-m2: verify index exists on managed_tool_calls (sandbox_id, updated_at DESC).
            const { rows: idxRows } = await catalog.pool.query(
                `SELECT indexname, indexdef FROM pg_indexes
                  WHERE schemaname = $1 AND tablename = 'managed_tool_calls'
                    AND indexname = 'idx_managed_tool_calls_sandbox_updated_at'`,
                [env.cmsSchema],
            );
            expect(idxRows.length, "D3-m2: migration 0117 must create idx_managed_tool_calls_sandbox_updated_at").toBe(1);

            // D3-m1: raw provider advertising idleTimeoutSeconds: 30 MUST be skipped by BOTH sweepIdleSandboxes and direct CMS sweep!
            const { sandbox, workspace, sessions } = await seedShared(catalog, { memberCount: 1 });
            const [sA] = sessions;
            const prov30 = makeProvider({
                idleTimeoutSeconds: 30,
                async lookupHandler() {
                    // seam-m3: provider returns { status: "unknown", jobTreeState: "running" }!
                    return { status: "unknown", jobTreeState: "running" };
                },
            });
            const reg = new ToolsSandboxProviderRegistry();
            reg.register(prov30);
            const disp = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "w-d3",
            });
            await disp.invoke({
                sessionId: sA.sessionId, role: "agent", callId: "c-d3-ok", turnId: "t1", sourceCallId: "s1",
                name: "view", arguments: {}, executionClass: "read", catalog: AGENT_CATALOG, workspace,
            });
            // Age sandbox & calls by 45 seconds (> 30 s, < 60 s).
            await catalog.pool.query(
                `UPDATE "${env.cmsSchema}".tools_sandboxes SET last_activity_at = now() - interval '45 seconds', updated_at = now() - interval '45 seconds' WHERE sandbox_id = $1`,
                [sandbox.sandboxId],
            );
            await catalog.pool.query(
                `UPDATE "${env.cmsSchema}".managed_tool_calls SET updated_at = now() - interval '45 seconds' WHERE sandbox_id = $1`,
                [sandbox.sandboxId],
            );

            // Direct CMS sweep with idleTimeoutSeconds: 30 MUST skip!
            const directSweep = await catalog.sweepStoppableToolsSandboxes({
                providerIds: ["fake-lf1"],
                profileIdleTimeouts: [{ providerId: "fake-lf1", profileId: "proc-runtime24", idleTimeoutSeconds: 30 }],
            });
            expect(directSweep.stoppedSandboxIds, "D3-m1: CMS sweep SQL must enforce idle_timeout_seconds >= 60").not.toContain(sandbox.sandboxId);

            // Cleanup processor reading raw provider.listProfiles() (30 s) MUST also skip!
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === "fake-lf1" ? prov30 : null),
                listLocalProviderIds: () => ["fake-lf1"],
            });
            const procSweep = await processor.sweepIdleSandboxes();
            expect(procSweep.stoppedSandboxIds, "D3-m1: sweepIdleSandboxes must skip raw profile entries with idleTimeoutSeconds < 60").not.toContain(sandbox.sandboxId);

            // seam-m3: the sandbox has no result for an open write, and says that it still runs. The turn goes on.
            const sbCur = await catalog.getToolsSandbox(sandbox.sandboxId);
            const bindA = await catalog.requireSessionSandboxBinding(sA.sessionId);
            await catalog.recordManagedToolCallAndReserveWriters({
                sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-seam-m3",
                sessionId: sA.sessionId, turnId: "t2", sourceCallId: "sm3", toolName: "bash", executionClass: "write",
                inputHash: "ih-m3", argumentsCanonical: JSON.stringify({ command: "sleep 10" }),
                pinnedContext: { catalogDigest: AGENT_CATALOG.digest, effectiveGrantsHash: null, workingDirectory: workspace.workingDirectory, workspaceRevision: workspace.revision, checkoutRefs: [workspace.folders[0].checkoutRef] },
                pinnedContextDigest: "pd-m3", allocationId: sbCur.allocationId, startId: bindA.agentStartId,
                leaseEpoch: bindA.agentLeaseEpoch, checkoutRefs: [workspace.folders[0].checkoutRef], holderId: "w-d3",
            });
            const recM3 = await disp.reconcileOutstandingCalls({
                sessionId: sA.sessionId, role: "agent", catalog: AGENT_CATALOG, workspace,
            });
            expect(recM3).toMatchObject({ blocked: false, resolved: [{ callId: "c-seam-m3", status: "failed", wasCut: true }], runningCalls: [{ callId: "c-seam-m3" }] });
            expect(await catalog.getManagedToolCall({ sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-seam-m3" }))
                .toMatchObject({ status: "failed", jobTreeState: "running", outcome: { error: CALL_MAY_STILL_RUN } });
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [workspace.folders[0].checkoutRef] })).toMatchObject([{ leaseState: "job_running" }]);
        } finally {
            await catalog.close();
        }
    });

    it("MG-M2 (PG16): migration 0117 locks sessions -> tools_sandboxes -> session_sandbox_bindings in global order, is rerun-safe, and causes zero 40P01 deadlocks under concurrent soft deletes and turn starts", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const sql0117 = migration_0117_tools_sandbox_compute_stop("test_schema");
        expect(sql0117, "MG-M2/OB5-m1: 0117 must explicitly LOCK TABLE sessions, tools_sandboxes, session_sandbox_bindings, managed_tool_calls in global order").toMatch(
            /LOCK\s+TABLE\s+"test_schema"\.sessions\s*,\s*"test_schema"\.tools_sandboxes\s*,\s*"test_schema"\.session_sandbox_bindings\s*,\s*"test_schema"\.managed_tool_calls\s+IN\s+ACCESS\s+EXCLUSIVE\s+MODE/i,
        );

        const freshSchema = `ps_test_mgm2_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
        const pool = new pg.Pool({ connectionString: env.store, max: 6 });
        try {
            await pool.query(`CREATE SCHEMA "${freshSchema}"`);
            const allMigrations = CMS_MIGRATIONS(freshSchema);
            const pre0117 = allMigrations.filter((m) => m.version < "0117");
            await runMigrations(pool, freshSchema, pre0117, "cms");

            // Seed 30 sessions + bindings so concurrent soft deletes & turn starts actively contend with 0117!
            const sids = [];
            for (let i = 0; i < 30; i += 1) {
                const sid = `mgm2-s-${i}`;
                sids.push(sid);
                await pool.query(
                    `INSERT INTO "${freshSchema}".sessions (session_id, state, model) VALUES ($1, 'idle', 'gpt-test')`,
                    [sid],
                );
            }

            const deadlocks = [];
            let stopTraffic = false;
            const trafficPromise = (async () => {
                const c = await pool.connect();
                let idx = 0;
                try {
                    while (!stopTraffic && idx < sids.length) {
                        const sid = sids[idx];
                        idx += 1;
                        try {
                            await c.query("BEGIN");
                            // Soft-delete locks sessions first -> trigger locks session_sandbox_bindings!
                            await c.query(
                                `UPDATE "${freshSchema}".sessions SET deleted_at = now() WHERE session_id = $1`,
                                [sid],
                            );
                            await c.query("COMMIT");
                        } catch (err) {
                            await c.query("ROLLBACK").catch(() => {});
                            if (err?.code === "40P01") deadlocks.push(err);
                        }
                    }
                } finally {
                    c.release();
                }
            })();

            const turnPromise = (async () => {
                const c = await pool.connect();
                try {
                    for (let i = 0; i < 20 && !stopTraffic; i += 1) {
                        try {
                            await c.query(
                                `SELECT * FROM "${freshSchema}".cms_turn_start_v2($1, 1, 'w-mgm2', 'running', 'test')`,
                                [sids[sids.length - 1]],
                            );
                        } catch (err) {
                            if (err?.code === "40P01") deadlocks.push(err);
                        }
                    }
                } finally {
                    c.release();
                }
            })();

            const mig0117 = allMigrations.find((m) => m.version === "0117");
            expect(mig0117).toBeTruthy();

            // Apply 0117 concurrently with live soft-deletes & turn starts!
            await runMigrations(pool, freshSchema, [mig0117], "cms");
            // Re-run 0117 SQL a second time directly in one transaction to prove rerun idempotency!
            const c2 = await pool.connect();
            try {
                await c2.query("BEGIN");
                await c2.query(migration_0117_tools_sandbox_compute_stop(freshSchema));
                await c2.query("COMMIT");
            } catch (err) {
                await c2.query("ROLLBACK").catch(() => {});
                if (err?.code === "40P01") deadlocks.push(err);
                throw err;
            } finally {
                c2.release();
            }

            stopTraffic = true;
            await Promise.all([trafficPromise, turnPromise]);
            expect(deadlocks, "MG-M2: zero 40P01 deadlocks permitted while applying 0117 under live soft deletes & turn starts").toEqual([]);
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS "${freshSchema}" CASCADE`).catch(() => {});
            await pool.end();
        }
    });

    it("LF1-C1 + LF1-C2 + LF1-C3 (PG16): a cancel changes nothing when no fresh channel comes; a start that always answers START_CHANGED leaves the tree unknown; a stop leaves the lock of a save outside the pod alone", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const { sandbox, workspace, checkoutRef, sessions } = await seedShared(catalog, { memberCount: 1 });
            const [sA] = sessions;
            let acqCalls = 0;
            let failFreshAcquire = false;
            let currentStartId = "st-c1-1";
            let lookupThrowsStartChanged = false;
            const prov = makeProvider({
                startIdFn: () => {
                    acqCalls += 1;
                    if (failFreshAcquire) {
                        throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "fresh acquire blip" });
                    }
                    return currentStartId;
                },
                async invokeHandler(call) {
                    return { callId: call.callId, ref: call.ref, result: { shellId: call.callId }, exitCode: 0, jobTreeState: "running" };
                },
                async lookupHandler() {
                    if (lookupThrowsStartChanged) {
                        throw new ToolsSandboxProviderError({ code: "START_CHANGED", retryable: false, message: "still start changed" });
                    }
                    return { status: "unknown", jobTreeState: "unknown" };
                },
                async cancelHandler() { return { cancelled: true }; },
            });
            const reg = new ToolsSandboxProviderRegistry();
            reg.register(prov);
            const disp = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "w-lf1c",
                stopPollMaxMs: 60,
                lookupPollIntervalMs: 20,
            });
            const mgmt = new ToolsSandboxManagementService({
                store: new CatalogToolsSandboxManagementStore(catalog),
                providerRegistry: reg.asReadOnlyView(),
            });

            // LF1-C1: Start completed/running write on cached handle -> cancelCall gets {unknown,unknown} on CACHED handle,
            // then fresh re-acquire throws PROVIDER_UNAVAILABLE -> the stale answer must change nothing.
            await disp.invoke({
                sessionId: sA.sessionId, role: "agent", callId: "c-lf1-c1", turnId: "t1", sourceCallId: "s1",
                name: "bash", arguments: { command: "bg" }, executionClass: "write", catalog: AGENT_CATALOG, workspace,
            });
            failFreshAcquire = true;
            await disp.cancelCall({
                sessionId: sA.sessionId, role: "agent", callId: "c-lf1-c1", catalog: AGENT_CATALOG, workspace,
            });
            failFreshAcquire = false;
            const afterC1 = await catalog.getManagedToolCall({
                sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-lf1-c1",
            });
            expect([afterC1.status, afterC1.jobTreeState], "LF1-C1: without a fresh channel nothing changes").toEqual(["completed", "running"]);

            // LF1-C3: Custom provider throws START_CHANGED even on fresh handle S2 != S1 -> nobody can say what became of the command.
            disp.drainChannel(sA.sessionId, sA.lifetimeId, "agent");
            currentStartId = "st-c1-2";
            lookupThrowsStartChanged = true;
            await disp.reconcileRunningJobs({
                sessionId: sA.sessionId, role: "agent", catalog: AGENT_CATALOG, workspace,
            });
            lookupThrowsStartChanged = false;
            const afterC3 = await catalog.getManagedToolCall({
                sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-lf1-c1",
            });
            expect([afterC3.status, afterC3.jobTreeState]).toEqual(["completed", "unknown"]);

            // Its end frees the checkout for LF1-C2.
            await catalog.updateManagedToolCallJobTreeState(
                { sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-lf1-c1" },
                "exited",
            );
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);

            // LF1-C2: a save of the portal, which writes outside the pod and has no row in managed_tool_calls.
            // A person's stop goes through. It does not touch the local writer, whose lock stays.
            const sbC2 = await catalog.getToolsSandbox(sandbox.sandboxId);
            await catalog.reserveCheckoutWriterLeases({
                checkoutRefs: [checkoutRef],
                sandboxId: sandbox.sandboxId,
                sessionId: sA.sessionId,
                lifetimeId: sA.lifetimeId,
                role: "control",
                holderId: "portal-local-dead",
                callId: "portal:save-1",
                allocationId: null,
                startId: null,
                leaseEpoch: 1,
            });
            expect(await mgmt.stopToolsSandboxCompute(OWNER_PRINCIPAL, { sandboxId: sandbox.sandboxId, version: sbC2.version })).toMatchObject({ state: "stopping", endedCalls: [] });
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toMatchObject([{ callId: "portal:save-1", leaseState: "active" }]);
        } finally {
            await catalog.close();
        }
    });
});
