/**
 * Job 5 RED -> GREEN Real PostgreSQL 16 test suite:
 *   - FI-1 (major): a control write that did not start before its portal died is closed by the next portal git status and
 *     never sent. The status succeeds, and a later agent write to that checkout works.
 *   - FI-m4 (minor): multi-row releaseCheckoutWriterLeasesForCall and the release of a lost pod lock
 *     checkout_writer_leases in lexical checkout_ref COLLATE "C" ASC order (zero 40P01 deadlock).
 *   - LF-2 proof (PG16): the pending READ of a Shared member fails at ALLOCATION_LOST, and
 *     detachToolsSandboxSession succeeds cleanly.
 *   - LF-4 (minor): listToolsSandboxMembers activeCallCount uses canonical predicate (a cut write that ended, and a failed
 *     read with job 'unknown', count as 0).
 *   - LF-5 (minor): provider result with non-exited/non-running jobTreeState stores 'running', and
 *     formatManagedToolResultForModel exposes callId/jobTreeState whenever jobTreeState !== 'exited'.
 *   - LF-6 (minor): reconcileRunningJobs drains & re-acquires once on START_CHANGED and keeps call
 *     in stillRunningCallIds without aborting turn start on transient lookup errors.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";

import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import {
    ToolsSandboxCleanupProcessor,
    ToolsSandboxDispatcher,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    buildToolsSandboxCatalogRef,
    canonicalizeJsonRfc8785,
    computeToolsSandboxCatalogDigest,
    computeToolsSandboxInputHash,
    formatManagedToolResultForModel,
} from "../../dist/index.js";
import { createToolsSandboxControlChannel } from "../../dist/tools-sandbox-control.js";
import {
    computePinnedContextDigest,
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "../../dist/tools-sandbox-journal.js";
import { CALL_GAVE_NO_RESULT } from "../../dist/tools-sandbox-call-end.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 90_000;

const OWNER = { provider: "dev", subject: "alice", displayName: "Alice" };
const AGENT_TOOLS = [
    { name: "view", parameters: { type: "object", properties: { path: { type: "string" } } } },
    { name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } },
];
const AGENT_CATALOG = {
    ref: buildToolsSandboxCatalogRef("proc-runtime24", "r1", "v2"),
    digest: computeToolsSandboxCatalogDigest(AGENT_TOOLS),
    tools: AGENT_TOOLS,
};
const CONTROL_TOOLS = [
    { name: "workspace_git", parameters: { type: "object" } },
    { name: "canvas_command", parameters: { type: "object" } },
];
const CONTROL_CATALOG = {
    ref: buildToolsSandboxCatalogRef("proc-runtime24", "r1", "control"),
    digest: computeToolsSandboxCatalogDigest(CONTROL_TOOLS),
    tools: CONTROL_TOOLS,
};

function hashInput(val) {
    return crypto.createHash("sha256").update(canonicalizeJsonRfc8785(val ?? null), "utf8").digest("hex");
}

function makeWorkspace(checkoutRefs) {
    const refs = Array.isArray(checkoutRefs) ? checkoutRefs : [checkoutRefs];
    return {
        workspaceRef: `ws:fi:${refs[0]}`,
        revision: `wrev-${refs[0]}`,
        folders: refs.map((ref, idx) => ({
            name: idx === 0 ? "work" : `extra${idx}`,
            sourceRef: `src:${ref}`,
            checkoutRef: ref,
            readOnly: false,
            required: true,
        })),
        workingDirectory: { folder: "work", relativePath: "" },
    };
}

function makeProvider({ invokeHandler, lookupHandler, startIdFn } = {}) {
    let acqSeq = 0;
    return {
        id: "fake-fi",
        async listProfiles() {
            return [{
                profileId: "proc-runtime24",
                revision: "r1",
                label: "Fake FI",
                accessSummary: "isolated",
                modes: ["shared", "dedicated"],
                available: true,
                programs: ["bash", "view", "workspace_git"],
                supportsBackground: true,
            }];
        },
        async acquire(req) {
            acqSeq += 1;
            const startId = startIdFn ? startIdFn(acqSeq, req) : `start-fi-${acqSeq}`;
            return {
                kind: "managed",
                startId,
                workspaceRevision: req.workspace?.revision ?? null,
                catalogDigest: req.catalog?.digest ?? null,
                sandbox: {
                    async invoke(call, sig) {
                        if (invokeHandler) return invokeHandler(call, req, startId, sig);
                        return { callId: call.callId, ref: call.ref, result: { stdout: "ok", exitCode: 0 }, exitCode: 0, jobTreeState: "exited" };
                    },
                    async lookup(ref, sig) {
                        if (lookupHandler) return lookupHandler(ref, req, startId, sig);
                        return { status: "completed", outcome: { callId: ref.callId, ref, result: {}, exitCode: 0, jobTreeState: "exited" } };
                    },
                    async cancel() { return { accepted: true }; },
                    async readOutput() { return { data: "", eof: true }; },
                },
            };
        },
        async releaseSession() {}, async stop() {}, async release() {},
    };
}

async function seedShared(catalog, { memberCount = 2, checkoutRefs = [`chk-fi-${crypto.randomUUID().slice(0, 6)}`] } = {}) {
    const ws = makeWorkspace(checkoutRefs);
    const id = `fi-${crypto.randomUUID().slice(0, 8)}`;
    const reserved = await catalog.reserveSharedToolsSandbox({
        requestKey: `idem-${id}`,
        owner: OWNER,
        name: `sb-${id}`,
        inputHash: `ih-${id}`,
        providerId: "fake-fi",
        profileId: "proc-runtime24",
        profileRevision: "r1",
    });
    const sb = await catalog.completeSharedToolsSandboxRetention({
        sandboxId: reserved.sandbox.sandboxId,
        workspaceRef: ws.workspaceRef,
        workspaceRevision: ws.revision,
    });
    const sessions = [];
    for (let i = 0; i < memberCount; i++) {
        const sid = crypto.randomUUID();
        await catalog.createSession(sid, {
            model: "fixture-scripted:fixture-model",
            owner: OWNER,
            toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId },
        });
        const binding = await catalog.requireSessionSandboxBinding(sid);
        sessions.push({ sessionId: sid, lifetimeId: binding.lifetimeId, binding });
    }
    return { sandbox: sb, workspace: ws, sessions, checkoutRef: checkoutRefs[0], checkoutRefs };
}

describe("Job 5: Final-Integrated Lock Fixes (FI-1, FI-m1, FI-m4) + LF-2, LF-4, LF-5, LF-6 (Real PG16)", () => {
    it("FI-1 (PG16): a control write that did not start before its portal died never runs; the next portal git status closes it, and an agent write then works", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const { sandbox, workspace, sessions, checkoutRef } = await seedShared(catalog, { memberCount: 1 });
            const [sA] = sessions;
            const invoked = [];
            const prov = makeProvider({
                startIdFn: () => "start-fi-stable",
                async invokeHandler(call) {
                    invoked.push(call.callId);
                    return {
                        callId: call.callId,
                        ref: call.ref,
                        result: { stdout: `ran:${call.name}`, exitCode: 0 },
                        exitCode: 0,
                        jobTreeState: "exited",
                    };
                },
                // The write never reached the provider before portal 1 crashed.
                lookupHandler: async () => ({ status: "notStarted" }),
            });
            const reg = new ToolsSandboxProviderRegistry();
            reg.register(prov);
            const authority = createCmsToolsSandboxAuthorityStore(catalog);
            const journal = createCmsManagedToolCallJournalStore(catalog);
            const leases = createCmsCheckoutWriterLeaseStore(catalog);

            // Portal 1 acquires control channel, records a pending control write + holds active lease on checkoutRef, then crashes before invoke!
            const p1Acq = await catalog.beginToolsSandboxAcquire({
                sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "control", ownerId: "portal-1",
            });
            await catalog.completeToolsSandboxAcquire({
                sandboxId: sandbox.sandboxId, sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "control",
                leaseEpoch: p1Acq.member.leaseEpoch, allocationId: p1Acq.binding.allocationId,
                startId: "start-fi-stable", workspaceRevision: workspace.revision,
            });
            const commitArgs = { directory: { folder: "work", relativePath: "" }, args: ["commit", "-m", "portal"] };
            const commitPinned = {
                catalogDigest: CONTROL_CATALOG.digest,
                effectiveGrantsHash: null,
                workingDirectory: workspace.workingDirectory,
                workspaceRevision: workspace.revision,
                checkoutRefs: [checkoutRef],
            };
            await catalog.recordManagedToolCallAndReserveWriters({
                sandboxId: sandbox.sandboxId,
                lifetimeId: sA.lifetimeId,
                role: "control",
                callId: "ctrl-commit-1",
                sessionId: sA.sessionId,
                turnId: null,
                sourceCallId: "ctrl-src-1",
                toolName: "workspace_git",
                executionClass: "write",
                argumentsCanonical: canonicalizeJsonRfc8785(commitArgs),
                inputHash: computeToolsSandboxInputHash("workspace_git", commitArgs),
                pinnedContext: commitPinned,
                pinnedContextDigest: computePinnedContextDigest(commitPinned),
                allocationId: p1Acq.binding.allocationId,
                startId: "start-fi-stable",
                leaseEpoch: p1Acq.member.leaseEpoch,
                checkoutRefs: [checkoutRef],
                holderId: "portal-1",
            });
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toHaveLength(1);

            // Portal 2 starts fresh and runs a read-only `git status`. The person did not order the commit again, so it is
            // only closed.
            const portal2Disp = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority,
                journal,
                writerLeases: leases,
                ownerId: "portal-2",
            });
            const ctrlChannel = createToolsSandboxControlChannel({
                dispatcher: portal2Disp,
                providers: reg.asReadOnlyView(),
                authority,
                journal,
                writerLeases: leases,
                ownerId: "portal-2",
            });
            const status = () => ctrlChannel.runCommand({
                sessionId: sA.sessionId,
                operationId: "op-git-status-after-restart",
                toolName: "workspace_git",
                gitWhat: "status",
                executionClass: "read",
                targetFolder: "work",
                arguments: { directory: { folder: "work", relativePath: "" }, args: ["status", "--short"] },
                catalog: CONTROL_CATALOG,
                workspace,
            });
            // A command of another portal counts until its own time limit, also when that portal is gone.
            const asked = Date.now();
            await expect(status()).rejects.toMatchObject({ code: "WORKSPACE_BUSY", retryable: true, message: expect.stringMatching(/at the latest in (8[0-5]|7\d) seconds/) });
            expect(Date.now() - asked, "the answer comes at once, without a second question").toBeLessThan(5_000);
            await catalog.pool.query(`UPDATE "${env.cmsSchema}".managed_tool_calls SET created_at = now() - interval '86 seconds' WHERE call_id = 'ctrl-commit-1'`);
            expect((await status()).exitCode).toBe(0);
            expect(invoked).not.toContain("ctrl-commit-1");
            const closed = await catalog.getManagedToolCall({ sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "control", callId: "ctrl-commit-1" });
            expect([closed.status, closed.jobTreeState]).toEqual(["failed", "exited"]);
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);

            // Subsequent agent write to the SAME checkout MUST now succeed cleanly!
            const agentDisp = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority,
                journal,
                writerLeases: leases,
                ownerId: "worker-agent",
            });
            const agentWrite = await agentDisp.invoke({
                sessionId: sA.sessionId, role: "agent", callId: "c-agent-after-ctrl", turnId: "t1", sourceCallId: "s1",
                name: "bash", arguments: { command: "echo ok" }, executionClass: "write", catalog: AGENT_CATALOG, workspace,
            });
            expect(agentWrite.exitCode).toBe(0);
        } finally {
            await catalog.close();
        }
    });

    it("a portal that waits for the row of the session while another portal starts a command does not end that command", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const [holder, observer] = [0, 1].map(() => new pg.Client({ connectionString: env.store }));
        await Promise.all([holder.connect(), observer.connect()]);
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ps-two-portals-"));
        fs.writeFileSync(path.join(folder, "total.txt"), "29\n");
        try {
            const { sandbox, workspace, sessions: [{ sessionId, lifetimeId }] } = await seedShared(catalog, { memberCount: 1 });
            let finish;
            const ends = new Promise((resolve) => { finish = resolve; });
            const provider = makeProvider({
                startIdFn: () => "start-two-portals",
                invokeHandler: async (call) => {
                    if (call.arguments.args[0] === "checkout") await ends;
                    return { callId: call.callId, ref: call.ref, result: { stdout: call.arguments.args[0], exitCode: 0 }, exitCode: 0, jobTreeState: "exited" };
                },
            });
            const providers = new ToolsSandboxProviderRegistry();
            providers.register(provider);
            const portal = (ownerId) => createToolsSandboxControlChannel({
                providers: providers.asReadOnlyView(), ownerId,
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
            });
            const git = (channel, what, operationId) => channel.runCommand({
                sessionId, operationId, toolName: "workspace_git", gitWhat: what, executionClass: what === "status" ? "read" : "write", targetFolder: "work",
                arguments: { directory: { folder: "work", relativePath: "" }, args: [what], timeoutSeconds: what === "status" ? 15 : 60 }, catalog: CONTROL_CATALOG, workspace,
            });
            const waiting = async (count) => vi.waitFor(async () => {
                const { rows } = await observer.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1", [`%"${env.cmsSchema}".tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE%`]);
                expect(rows).toHaveLength(count);
            }, { timeout: 15_000 });
            const [first, second] = [portal("portal-1"), portal("portal-2")];
            await git(first, "status", "op-1");

            // The first portal has the channel and starts a checkout. The second one saw no open command, and waits behind it for the row.
            await holder.query("BEGIN");
            await holder.query(`SELECT 1 FROM "${env.cmsSchema}".tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`, [sandbox.sandboxId]);
            const checkout = git(first, "checkout", "op-2");
            await waiting(1);
            const status = git(second, "status", "op-3").catch((error) => error);
            await waiting(2);
            await holder.query("COMMIT");
            expect(await status).toMatchObject({ code: "WORKSPACE_BUSY", retryable: true, message: expect.stringMatching(/Another portal process .* at the latest in 8\d seconds/) });
            expect((await catalog.requireSessionSandboxBinding(sessionId)).controlOwnerId).toBe("portal-1");

            // Restart sandbox and the question after open calls get the same answer. What needs no channel does not see it.
            await expect(second.startSandbox({ sessionId, catalog: CONTROL_CATALOG, workspace })).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
            await expect(second.reconcileControlCalls({ sessionId, catalog: CONTROL_CATALOG, workspace })).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
            const list = await second.runPortalFileCall({
                sessionId, surface: "portal", op: "list", folderName: "work", workspace, filesConfig: { roots: { work: folder }, requireMarker: false },
                request: { op: "list", base: folder, rootPath: folder, path: "" },
            });
            expect(list.entries.map((entry) => entry.name)).toEqual(["total.txt"]);

            finish();
            expect(await checkout).toMatchObject({ exitCode: 0, stdout: "checkout" });
            expect(await git(second, "status", "op-4")).toMatchObject({ exitCode: 0, stdout: "status" });
            expect((await catalog.requireSessionSandboxBinding(sessionId)).controlOwnerId).toBe("portal-2");
            const { rows } = await observer.query(`SELECT status FROM "${env.cmsSchema}".managed_tool_calls WHERE lifetime_id = $1 ORDER BY created_at`, [lifetimeId]);
            expect(rows.map((row) => row.status)).toEqual(["completed", "completed", "completed"]);
        } finally {
            await holder.query("ROLLBACK").catch(() => {});
            await Promise.all([holder.end(), observer.end()]);
            await catalog.close();
            fs.rmSync(folder, { recursive: true, force: true });
        }
    });

    it("FI-m4 (PG16): a multi-row release and the release of a lost pod end without 40P01", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const { sandbox, workspace, sessions, checkoutRefs } = await seedShared(catalog, {
                memberCount: 1,
                checkoutRefs: [`chk-fi-a-${crypto.randomUUID().slice(0, 4)}`, `chk-fi-z-${crypto.randomUUID().slice(0, 4)}`],
            });
            const [sA] = sessions;
            const prov = makeProvider({ startIdFn: () => "start-fim" });

            // 1. A control call that holds both checkouts.
            const acq1 = await catalog.beginToolsSandboxAcquire({
                sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "control", ownerId: "p-1",
            });
            await catalog.completeToolsSandboxAcquire({
                sandboxId: sandbox.sandboxId, sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "control",
                leaseEpoch: acq1.member.leaseEpoch, allocationId: acq1.binding.allocationId,
                startId: "start-fim", workspaceRevision: workspace.revision,
            });
            await catalog.recordManagedToolCallAndReserveWriters({
                sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "control", callId: "c-fim2",
                sessionId: sA.sessionId, turnId: null, sourceCallId: "s-fim2", toolName: "workspace_git",
                executionClass: "write", argumentsCanonical: "{}", inputHash: hashInput({}),
                pinnedContext: { catalogDigest: CONTROL_CATALOG.digest, effectiveGrantsHash: null, workingDirectory: null, workspaceRevision: workspace.revision, checkoutRefs },
                pinnedContextDigest: computePinnedContextDigest({ catalogDigest: CONTROL_CATALOG.digest, effectiveGrantsHash: null, workingDirectory: null, workspaceRevision: workspace.revision, checkoutRefs }),
                allocationId: acq1.binding.allocationId, startId: "start-fim", leaseEpoch: acq1.member.leaseEpoch,
                checkoutRefs, holderId: "p-1",
            });

            // 2. Lost is not gone, so the report leaves the locks alone.
            await catalog.reportToolsSandboxAllocationLost({ sandboxId: sandbox.sandboxId, allocationId: acq1.binding.allocationId, errorCode: "ALLOCATION_LOST" });
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs })).toHaveLength(2);

            // 3. FI-m4: Concurrent multi-row adapter release vs the release of the pod on 2 checkouts -> zero 40P01!
            const [relResult, lossResult] = await Promise.allSettled([
                catalog.releaseCheckoutWriterLeasesForCall({
                    checkoutRefs: [checkoutRefs[1], checkoutRefs[0]], // deliberately reversed input order
                    sandboxId: sandbox.sandboxId,
                    sessionId: sA.sessionId,
                    lifetimeId: sA.lifetimeId,
                    role: "control",
                    holderId: "p-1",
                    callId: "c-fim2",
                    proof: "call_exited",
                }),
                new ToolsSandboxCleanupProcessor({ catalog, getProvider: () => prov, listLocalProviderIds: () => [prov.id] }).drain(),
            ]);
            expect(relResult.status, `FI-m4: multi-row release failed: ${relResult.reason}`).toBe("fulfilled");
            expect(lossResult.status, `FI-m4: release of the pod failed: ${lossResult.reason}`).toBe("fulfilled");
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs })).toEqual([]);
            expect(await catalog.getManagedToolCall({ sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "control", callId: "c-fim2" })).toMatchObject({ status: "failed", jobTreeState: "exited" });
        } finally {
            await catalog.close();
        }
    });

    it("LF-2 proof + LF-4 + LF-5 + LF-6 (PG16): pending READ at loss fails & detach succeeds; listToolsSandboxMembers uses canonical predicate; unknown result jobTreeState normalizes to running & exposes callId; reconcileRunningJobs recovers START_CHANGED once & tolerates transient lookup errors", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            // 1. LF-5 (formatter unit check): non-'exited' jobTreeState MUST include callId & jobTreeState!
            const fmtUnknown = JSON.parse(formatManagedToolResultForModel({
                callId: "c-lf5",
                ref: { callId: "c-lf5", turnId: null, sourceCallId: "s", inputHash: "h", member: { sessionId: "s", lifetimeId: "l", role: "agent", leaseEpoch: 1 }, allocationId: "a", startId: "st" },
                result: { ok: true },
                exitCode: 0,
                jobTreeState: "unknown",
            }).textResultForLlm);
            expect(fmtUnknown.callId, "LF-5: formatManagedToolResultForModel must expose callId when jobTreeState !== 'exited'").toBe("c-lf5");
            expect(fmtUnknown.jobTreeState).toBe("unknown");

            // 2. LF-5 (storage normalization) + LF-6 (reconcileRunningJobs START_CHANGED + transient error) + LF-4 (activeCallCount)
            {
                const { sandbox, workspace, sessions, checkoutRef } = await seedShared(catalog, { memberCount: 2 });
                const [sA, sB] = sessions;
                let lookupMode = "start_changed_then_exited";
                let lookupCalls = 0;
                const prov = makeProvider({
                    async invokeHandler(call) {
                        if (call.callId === "c-lf5-store") {
                            // Provider answers non-standard 'unknown' on invoke result -> LF-5 must store 'running'!
                            return { callId: call.callId, ref: call.ref, result: { shellId: "sh-1" }, exitCode: 0, jobTreeState: "unknown" };
                        }
                        if (call.callId === "c-lf6-transient") {
                            return { callId: call.callId, ref: call.ref, result: { shellId: "sh-2" }, exitCode: 0, jobTreeState: "running" };
                        }
                        return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
                    },
                    async lookupHandler(ref) {
                        lookupCalls += 1;
                        if (lookupMode === "start_changed_then_exited") {
                            if (lookupCalls === 1) {
                                throw new ToolsSandboxProviderError({ code: "START_CHANGED", retryable: false, message: "executor restarted" });
                            }
                            return { status: "completed", outcome: { callId: ref.callId, ref, result: {}, exitCode: 0, jobTreeState: "exited" } };
                        }
                        if (lookupMode === "transient_error") {
                            throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "transient blip" });
                        }
                        return { status: "completed", outcome: { callId: ref.callId, ref, result: {}, exitCode: 0, jobTreeState: "exited" } };
                    },
                });
                const reg = new ToolsSandboxProviderRegistry();
                reg.register(prov);
                const disp = new ToolsSandboxDispatcher({
                    providers: reg.asReadOnlyView(),
                    authority: createCmsToolsSandboxAuthorityStore(catalog),
                    journal: createCmsManagedToolCallJournalStore(catalog),
                    writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                    ownerId: "w-lf",
                });

                await disp.invoke({
                    sessionId: sA.sessionId, role: "agent", callId: "c-lf5-store", turnId: "t1", sourceCallId: "s1",
                    name: "bash", arguments: { command: "bg" }, executionClass: "write", catalog: AGENT_CATALOG, workspace,
                });
                const storedLf5 = await catalog.getManagedToolCall({
                    sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-lf5-store",
                });
                expect(storedLf5?.jobTreeState, "LF-5: non-exited/non-running invoke jobTreeState must be stored as 'running'").toBe("running");

                // LF-6 Case A: START_CHANGED on stale cached handle -> drains, re-acquires once, sees exited, releases lease!
                const rLf6A = await disp.reconcileRunningJobs({
                    sessionId: sA.sessionId, role: "agent", catalog: AGENT_CATALOG, workspace,
                });
                expect(rLf6A.releasedCallIds, "LF-6: START_CHANGED must drain, re-acquire once, and confirm exit").toEqual(["c-lf5-store"]);
                expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);

                // LF-6 Case B: transient PROVIDER_UNAVAILABLE -> keeps call in stillRunningCallIds, never aborts turn start!
                await disp.invoke({
                    sessionId: sA.sessionId, role: "agent", callId: "c-lf6-transient", turnId: "t2", sourceCallId: "s2",
                    name: "bash", arguments: { command: "bg2" }, executionClass: "write", catalog: AGENT_CATALOG, workspace,
                });
                lookupMode = "transient_error";
                const rLf6B = await disp.reconcileRunningJobs({
                    sessionId: sA.sessionId, role: "agent", catalog: AGENT_CATALOG, workspace,
                });
                expect(rLf6B.stillRunningCallIds, "LF-6: transient lookup error must keep call in stillRunningCallIds without throwing").toEqual(["c-lf6-transient"]);

                // Cleanly exit c-lf6-transient, then test LF-4: a cut write that ended + failed read with job 'unknown' -> activeCallCount === 0!
                await catalog.updateManagedToolCallJobTreeState(
                    { sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-lf6-transient" },
                    "exited",
                );
                const sbCur = await catalog.getToolsSandbox(sandbox.sandboxId);
                await catalog.pool.query(
                    `INSERT INTO "${env.cmsSchema}".managed_tool_calls
                        (sandbox_id, lifetime_id, role, call_id, session_id, turn_id, source_call_id,
                         tool_name, execution_class, arguments_canonical, input_hash, pinned_context,
                         pinned_context_digest, original_allocation_id, original_start_id,
                         original_lease_epoch, status, job_tree_state)
                     VALUES
                        ($1,$2,'agent','c-cut-ended',$3,'t3','s3','bash','write','{}',$4,'{}'::jsonb,$5,$6,'st',1,'failed','exited'),
                        ($1,$2,'agent','c-failed-read',$3,'t3','s4','view','read','{}',$4,'{}'::jsonb,$5,$6,'st',1,'failed','unknown')`,
                    [
                        sandbox.sandboxId, sA.lifetimeId, sA.sessionId, hashInput({}),
                        computePinnedContextDigest({ catalogDigest: AGENT_CATALOG.digest, effectiveGrantsHash: null, workingDirectory: null, workspaceRevision: null, checkoutRefs: [] }),
                        sbCur.allocationId,
                    ],
                );
                const members = await catalog.listToolsSandboxMembers(sandbox.sandboxId);
                const memA = members.find((m) => m.sessionId === sA.sessionId);
                expect(
                    memA?.activeCallCount,
                    "LF-4: a cut write that ended and a failed read with job='unknown' must NOT count as active calls",
                ).toBe(0);

                // 3. LF-2 proof: Shared member B has pending READ at ALLOCATION_LOST -> failed -> detach B succeeds!
                const provLoss = makeProvider({
                    async invokeHandler() {
                        throw new ToolsSandboxProviderError({ code: "ALLOCATION_LOST", retryable: false, message: "pod died mid-read" });
                    },
                });
                const regLoss = new ToolsSandboxProviderRegistry();
                regLoss.register(provLoss);
                const dispLoss = new ToolsSandboxDispatcher({
                    providers: regLoss.asReadOnlyView(),
                    authority: createCmsToolsSandboxAuthorityStore(catalog),
                    journal: createCmsManagedToolCallJournalStore(catalog),
                    writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                    ownerId: "w-lf2",
                });
                await expect(dispLoss.invoke({
                    sessionId: sB.sessionId, role: "agent", callId: "c-lf2-read", turnId: "t1", sourceCallId: "sb1",
                    name: "view", arguments: { path: "README.md" }, executionClass: "read", catalog: AGENT_CATALOG,
                })).rejects.toMatchObject({ code: "ALLOCATION_LOST" });
                const readAfterLoss = await catalog.getManagedToolCall({
                    sandboxId: sandbox.sandboxId, lifetimeId: sB.lifetimeId, role: "agent", callId: "c-lf2-read",
                });
                expect(readAfterLoss).toMatchObject({ status: "failed", outcome: { error: CALL_GAVE_NO_RESULT } });
                const sbLost = await catalog.getToolsSandbox(sandbox.sandboxId);
                const detached = await catalog.detachToolsSandboxSession({
                    sandboxId: sandbox.sandboxId,
                    sessionId: sB.sessionId,
                    ownerId: sbLost.ownerId,
                    expectedVersion: sbLost.version,
                });
                expect(detached.binding.membershipState, "LF-2: detach must succeed after pending read fails on loss").toBe("detaching");
            }
        } finally {
            await catalog.close();
        }
    });
});
