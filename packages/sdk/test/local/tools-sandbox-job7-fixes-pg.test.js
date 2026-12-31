/**
 * Job 7 RED -> GREEN Real PostgreSQL 16 test suite:
 *   - D6-M1 / ST2-M2: profile_snapshot stored at create (Dedicated & Shared); missing snapshot
 *     fails CLOSED when candidate revision differs and old revision is unlisted; checks old
 *     revision if still listed; st2m2 drops sandboxId from repin event; st2m3 refusal text
 *     names Dedicated session & Shared sandbox; D6-m2 expectedProfileRevision fence in mint;
 *     D6-m3 non-retryable acquire refusal returns freshly minted 'starting' sandbox to 'stopped';
 *     D6-m4/st2m1 catalog ref rebuilt cleanly with buildToolsSandboxCatalogRef.
 *   - ST2-M1: provider with custom getExecutorCapabilities(binding) strictly keyed on
 *     binding.profileRevision gets current revision when allocationId is null (compatible ->
 *     returns tools; incompatible or unverifiable -> throws non-retryable PROFILE_UNAVAILABLE).
 *   - D5-M1 + D5-M2 + D6-m1 + D6-m5:
 *     * D5-M1: a cancel that the sandbox could not confirm, or that did not reach the start of the call, proves no end: the
 *       tree stays "running" or "unknown", and the checkout stays locked.
 *     * D5-M2: "not started" from another start of the program is never "exited", for a cancel and at the start of a turn.
 *     * D6-m5: STALE_EPOCH changes nothing in reconcileRunningJobs.
 *     * D6-m1: updateManagedToolCallJobTreeState('exited') updates both call updated_at and
 *       sandbox last_activity_at (end of background job counts as activity).
 */
import "../helpers/tools-sandbox-on.js";
import { describe, expect, it } from "vitest";
import crypto from "node:crypto";

import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import {
    ToolsSandboxCleanupProcessor,
    ToolsSandboxDispatcher,
    ToolsSandboxManagementService,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    buildToolsSandboxCatalogRef,
    buildToolsSandboxProfileSnapshot,
    computeToolsSandboxCatalogDigest,
} from "../../dist/index.js";
import {
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "../../dist/tools-sandbox-journal.js";
import { CALL_MAY_STILL_RUN } from "../../dist/tools-sandbox-call-end.js";
import { createToolsSandboxControlChannel } from "../../dist/tools-sandbox-control.js";
import { CatalogToolsSandboxManagementStore } from "../../dist/tools-sandbox-management.js";
import { resolveToolsSandboxExecutorCapabilities } from "../../dist/worker.js";

const TIMEOUT = 60_000;
const getEnv = useSuiteEnv(import.meta.url);

const OWNER = { provider: "aad", subject: "user-job7" };
const OWNER_PRINCIPAL = { provider: "aad", subject: "user-job7", isAdmin: false };

const AGENT_TOOLS = [
    { name: "bash", parameters: { type: "object" } },
    { name: "view", parameters: { type: "object" } },
];

function makeWorkspace(checkoutRef) {
    return {
        workspaceRef: `ws:j7:${checkoutRef}`,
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

function makeFakeWorkspaceProvider() {
    return {
        id: "fake-ws",
        async defaultFolders() {
            return { workingFolder: { root: "home", folder: "work" } };
        },
        async retainForSandbox(req) {
            const ws = makeWorkspace(`chk-${req.sandboxId}`);
            return {
                ok: true,
                workspaceRef: ws.workspaceRef,
                workspace: ws,
            };
        },
        async releaseSandbox() { return { ok: true }; },
        async describeForSandbox(req) {
            return { ok: true, workspace: makeWorkspace(`chk:${req.sandboxId}`) };
        },
    };
}

describe("Job 7: D6-M1/ST2-M2, ST2-M1, D5-M1, D5-M2, D6-m1..m5, st2m1..m3 (Real PG16)", () => {
    it("D6-M1/ST2-M2 + D6-m2 + D6-m3 + D6-m4/st2m1 + st2m2 + st2m3 (PG16): snapshot stored at creation; missing snapshot fails closed; repin event drops sandboxId; mint fences revision; a refused start gets a release and ends stopped; catalog ref rebuilt cleanly", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            let listedProfiles = [{
                profileId: "py3",
                revision: "3",
                label: "Python 3",
                accessSummary: "kata-strict",
                modes: ["shared", "dedicated"],
                available: true,
                programs: ["bash", "view"],
                supportsBackground: true,
                idleTimeoutSeconds: 300,
            }];
            let failAcquireWithCode = null;
            const seenCatalogRefs = [];
            let startSeq = 0;

            const provider = {
                id: "fake-j7",
                async listProfiles() {
                    return listedProfiles.map((p) => ({ ...p }));
                },
                async getExecutorCapabilities(binding) {
                    const p = listedProfiles.find((x) => x.profileId === binding.profileId && x.revision === binding.profileRevision);
                    if (!p) return { tools: [], mcpServers: [], supportsScripts: false };
                    return { tools: ["bash", "list_bash", "read_bash", "stop_bash"], builtInToolsDigest: "c".repeat(64), mcpServers: [], supportsScripts: true };
                },
                async acquire(req) {
                    if (failAcquireWithCode) {
                        const code = failAcquireWithCode;
                        failAcquireWithCode = null;
                        throw new ToolsSandboxProviderError({ code, retryable: false, message: `simulated ${code}` });
                    }
                    seenCatalogRefs.push(req.catalog?.ref ?? null);
                    startSeq += 1;
                    return {
                        kind: "managed",
                        startId: `st-j7-${startSeq}`,
                        workspaceRevision: req.workspace?.revision ?? null,
                        catalogDigest: req.catalog?.digest ?? null,
                        sandbox: {
                            async invoke(call) {
                                return { callId: call.callId, ref: call.ref, result: { ok: true, rev: req.binding.profileRevision }, exitCode: 0, jobTreeState: "exited" };
                            },
                            async lookup(ref) {
                                return { status: "completed", outcome: { callId: ref.callId, ref, result: {}, exitCode: 0, jobTreeState: "exited" } };
                            },
                            async cancel() {},
                            async readOutput() { return new Uint8Array(); },
                        },
                    };
                },
                async releaseSession() {}, async stop() {}, async release() {},
            };

            const reg = new ToolsSandboxProviderRegistry();
            reg.register(provider);
            const disp = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "w-j7",
            });
            const mgmt = new ToolsSandboxManagementService({
                store: new CatalogToolsSandboxManagementStore(catalog),
                providerRegistry: reg.asReadOnlyView(),
                workspaceProvider: makeFakeWorkspaceProvider(),
            });
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === "fake-j7" ? provider : null),
                listLocalProviderIds: () => ["fake-j7"],
            });

            // 1. D6-M1 / ST2-M2: Shared create stores profile_snapshot IMMEDIATELY at creation (before any tool call)!
            const id = `j7-${crypto.randomUUID().slice(0, 8)}`;
            const createdShared = await mgmt.createToolsSandbox(OWNER_PRINCIPAL, {
                name: `sb-${id}`,
                profileId: "py3",
                idempotencyKey: `idem-sh-${id}`,
                workspace: { root: "home", folder: "work" },
            });
            const sbShared = await catalog.getToolsSandbox(createdShared.sandboxId);
            expect(sbShared.profileSnapshot, "D6-M1: Shared create must store profile_snapshot at creation").toBeTruthy();
            expect(sbShared.profileSnapshot.revision).toBe("3");
            expect(sbShared.profileSnapshot.accessSummary).toBe("kata-strict");
            expect(sbShared.profileSnapshot.supportsScripts).toBe(true);

            // 2. D6-M1 / ST2-M2: Legacy / NULL-snapshot sandbox MUST fail CLOSED when candidate revision differs & old revision is unlisted!
            const legacySid = `sess-leg-${id}`;
            await catalog.createSession(legacySid, {
                owner: OWNER,
                toolsSandbox: { kind: "shared", sandboxId: createdShared.sandboxId },
            });
            await catalog.pool.query(
                `UPDATE "${env.cmsSchema}".tools_sandboxes SET profile_snapshot = NULL WHERE sandbox_id = $1`,
                [createdShared.sandboxId],
            );
            // Upgrade provider to revision "4" (removing "3"), weaker isolation -> NULL snapshot MUST fail CLOSED!
            listedProfiles = [{ ...listedProfiles[0], revision: "4", accessSummary: "runc-weak" }];
            const ws = makeWorkspace(`chk-${id}`);
            const py3Cat = {
                ref: buildToolsSandboxCatalogRef("py3", "3", "0.8.26"),
                digest: computeToolsSandboxCatalogDigest(AGENT_TOOLS),
                tools: AGENT_TOOLS,
            };
            await expect(disp.invoke({
                sessionId: legacySid, role: "agent", callId: "c-legacy-closed", turnId: "t1", sourceCallId: "s1",
                name: "view", arguments: {}, executionClass: "read", catalog: py3Cat, workspace: ws,
            })).rejects.toSatisfy((e) =>
                e?.code === "PROFILE_UNAVAILABLE"
                && e?.retryable === false
                && /cannot verify/i.test(String(e?.message ?? ""))
                && /new session/i.test(String(e?.message ?? ""))
                && /new named sandbox/i.test(String(e?.message ?? "")),
            );
            expect((await catalog.getToolsSandbox(createdShared.sandboxId)).computeState).toBe("stopped");

            // 3. D6-m4 / st2m1 + st2m2: Restore valid snapshot for "3", make "4" compatible -> repin succeeds,
            //    catalog.ref becomes "py3:4:0.8.26" (NOT "py4:3:0.8.26"!), and repin event omits sandboxId & ownerId!
            listedProfiles = [{ ...listedProfiles[0], revision: "4", accessSummary: "kata-strict" }];
            const snap3 = buildToolsSandboxProfileSnapshot(
                { ...listedProfiles[0], revision: "3", accessSummary: "kata-strict" },
                { tools: ["bash", "list_bash", "read_bash", "stop_bash"], supportsScripts: true },
            );
            await catalog.pool.query(
                `UPDATE "${env.cmsSchema}".tools_sandboxes SET profile_snapshot = $2::jsonb WHERE sandbox_id = $1`,
                [createdShared.sandboxId, JSON.stringify(snap3)],
            );
            const r4 = await disp.invoke({
                sessionId: legacySid, role: "agent", callId: "c-repin-4", turnId: "t2", sourceCallId: "s2",
                name: "view", arguments: {}, executionClass: "read", catalog: py3Cat, workspace: ws,
            });
            expect(r4.result.rev).toBe("4");
            expect(seenCatalogRefs.at(-1), "D6-m4/st2m1: catalog.ref must rebuild cleanly as py3:4:... (never py4:3:...)").toBe(
                buildToolsSandboxCatalogRef("py3", "4", "0.8.26"),
            );
            const evs = (await catalog.getSessionEvents(legacySid)).filter((e) => e.eventType === "tools_sandbox.profile_repinned");
            expect(evs).toHaveLength(1);
            expect(evs[0].data.sandboxId, "st2m2: profile_repinned event must NOT expose sandboxId").toBeUndefined();
            expect(JSON.stringify(evs[0].data)).not.toContain(createdShared.sandboxId);
            expect(JSON.stringify(evs[0].data)).not.toContain("user-job7");

            // 4. D6-m2: beginToolsSandboxAcquire fences expectedProfileRevision when minting!
            const sbStop = await catalog.getToolsSandbox(createdShared.sandboxId);
            await mgmt.stopToolsSandboxCompute(OWNER_PRINCIPAL, { sandboxId: createdShared.sandboxId, version: sbStop.version });
            await processor.drain();
            const bindLeg = await catalog.requireSessionSandboxBinding(legacySid);
            await expect(catalog.beginToolsSandboxAcquire({
                sessionId: legacySid, lifetimeId: bindLeg.lifetimeId, role: "agent", ownerId: "w-j7",
                expectedProfileRevision: "3", // stale — sandbox is already on "4"!
                repinProfileRevision: "4",
            })).rejects.toMatchObject({ code: "SANDBOX_BUSY", retryable: true });

            // 5. D6-m3: An allocation whose start the provider refuses for good is given up like a lost pod:
            // stopping, a release, stopped.
            failAcquireWithCode = "PROFILE_UNAVAILABLE";
            await expect(disp.invoke({
                sessionId: legacySid, role: "agent", callId: "c-mint-refused", turnId: "t3", sourceCallId: "s3",
                name: "view", arguments: {}, executionClass: "read",
                catalog: { ref: buildToolsSandboxCatalogRef("py3", "4", "0.8.26"), digest: py3Cat.digest, tools: AGENT_TOOLS },
                workspace: ws,
            })).rejects.toMatchObject({ code: "PROFILE_UNAVAILABLE", retryable: false });
            expect((await catalog.getToolsSandbox(createdShared.sandboxId)).computeState, "D6-m3: the provider gets a release first").toBe("stopping");
            await processor.drain();
            const sbAfterRefusedMint = await catalog.getToolsSandbox(createdShared.sandboxId);
            expect(sbAfterRefusedMint.computeState, "D6-m3: after the release the sandbox is stopped").toBe("stopped");
            expect(sbAfterRefusedMint.allocationId, "D6-m3: allocationId must be cleared back to NULL").toBeNull();
        } finally {
            await catalog.close();
        }
    });

    it("ST2-M1 (PG16): provider with custom getExecutorCapabilities(binding) keyed on profileRevision gets current revision when allocationId is null, refuses incompatible/unverifiable open with non-retryable PROFILE_UNAVAILABLE", { timeout: TIMEOUT }, async () => {
        expect(typeof resolveToolsSandboxExecutorCapabilities, "ST2-M1: exported resolveToolsSandboxExecutorCapabilities helper must exist").toBe("function");
        let listed = [{
            profileId: "aks-dev",
            revision: "r2",
            label: "AKS Dev",
            accessSummary: "kata-strict",
            modes: ["dedicated", "shared"],
            available: true,
            programs: ["bash", "view"],
            supportsBackground: true,
            idleTimeoutSeconds: 300,
        }];
        let capsR2 = { tools: ["bash", "list_bash", "read_bash", "stop_bash"], builtInToolsDigest: "d".repeat(64), mcpServers: [], supportsScripts: true };
        const provider = {
            id: "aks-fake",
            async listProfiles() { return listed.map((p) => ({ ...p })); },
            async getExecutorCapabilities(binding) {
                // Strictly keyed on binding.profileRevision (like real AKS provider): returns empty for retired r1!
                if (binding.profileId === "aks-dev" && binding.profileRevision === "r2") return capsR2;
                return { tools: [], mcpServers: [], supportsScripts: false };
            },
            async acquire() { throw new Error("unused"); },
            async releaseSession() {}, async stop() {}, async release() {},
        };
        const snapR1 = buildToolsSandboxProfileSnapshot(
            { ...listed[0], revision: "r1" },
            { tools: ["bash", "list_bash", "read_bash", "stop_bash"], supportsScripts: true },
        );

        // 1. Stopped sandbox (allocationId: null) on retired r1 with compatible snapshot -> resolves r2 tools!
        const okCaps = await resolveToolsSandboxExecutorCapabilities(provider, {
            providerId: "aks-fake", profileId: "aks-dev", profileRevision: "r1",
            allocationId: null, lifetime: "dedicated", profileSnapshot: snapR1,
        });
        expect(okCaps.tools, "ST2-M1: stopped sandbox on retired r1 must resolve current r2 capabilities").toEqual(["bash", "list_bash", "read_bash", "stop_bash"]);
        expect(okCaps.supportsScripts).toBe(true);

        // 2. Other script support -> resolves it. Other isolation -> refuses open with non-retryable PROFILE_UNAVAILABLE!
        const stoppedOnR1 = {
            providerId: "aks-fake", profileId: "aks-dev", profileRevision: "r1",
            allocationId: null, lifetime: "dedicated", profileSnapshot: snapR1,
        };
        capsR2 = { tools: ["bash", "list_bash", "read_bash", "stop_bash"], builtInToolsDigest: "d".repeat(64), mcpServers: [], supportsScripts: false };
        expect((await resolveToolsSandboxExecutorCapabilities(provider, stoppedOnR1)).supportsScripts).toBe(false);
        listed = [{ ...listed[0], accessSummary: "runc-weak" }];
        await expect(resolveToolsSandboxExecutorCapabilities(provider, stoppedOnR1)).rejects.toSatisfy((e) =>
            e?.code === "PROFILE_UNAVAILABLE" && e?.retryable === false && /cannot take over.*isolation changed/i.test(String(e?.message ?? "")),
        );
        listed = [{ ...listed[0], accessSummary: "kata-strict" }];

        // 3. Missing snapshot on retired r1 -> refuses open with non-retryable PROFILE_UNAVAILABLE ('cannot verify')!
        capsR2 = { tools: ["bash", "list_bash", "read_bash", "stop_bash"], builtInToolsDigest: "d".repeat(64), mcpServers: [], supportsScripts: true };
        await expect(resolveToolsSandboxExecutorCapabilities(provider, {
            providerId: "aks-fake", profileId: "aks-dev", profileRevision: "r1",
            allocationId: null, lifetime: "dedicated", profileSnapshot: null,
        })).rejects.toSatisfy((e) =>
            e?.code === "PROFILE_UNAVAILABLE" && e?.retryable === false && /cannot verify/i.test(String(e?.message ?? "")),
        );
    });

    it("D5-M1 + D5-M2 + D6-m1 + D6-m5 (PG16): an unconfirmed cancel and \"not started\" from another start prove no end, so the lock stays; STALE_EPOCH changes nothing; the end of a job counts as activity", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            let currentStartId = "st-d5-1";
            let cancelBehavior = "ok";
            let lookupBehavior = "running";
            const provider = {
                id: "fake-d5",
                async listProfiles() {
                    return [{
                        profileId: "prof-d5",
                        revision: "r1",
                        label: "D5",
                        accessSummary: "isolated",
                        modes: ["shared", "dedicated"],
                        available: true,
                        programs: ["bash", "view"],
                        supportsBackground: true,
                        idleTimeoutSeconds: 300,
                    }];
                },
                async acquire(req) {
                    return {
                        kind: "managed",
                        startId: currentStartId,
                        workspaceRevision: req.workspace?.revision ?? null,
                        catalogDigest: req.catalog?.digest ?? null,
                        sandbox: {
                            async invoke(call) {
                                return { callId: call.callId, ref: call.ref, result: { shellId: call.callId }, exitCode: 0, jobTreeState: "running" };
                            },
                            async lookup() {
                                if (lookupBehavior === "running") return { status: "unknown", jobTreeState: "running" };
                                if (lookupBehavior === "notStarted") return { status: "notStarted" };
                                if (lookupBehavior === "stale_epoch") {
                                    throw new ToolsSandboxProviderError({ code: "STALE_EPOCH", retryable: false, message: "stale epoch" });
                                }
                                return { status: "unknown", jobTreeState: "exited" };
                            },
                            async cancel() {
                                if (cancelBehavior === "release_unconfirmed") {
                                    throw new ToolsSandboxProviderError({ code: "RELEASE_UNCONFIRMED", retryable: true, message: "process stuck on NFS" });
                                }
                                if (cancelBehavior === "start_changed") {
                                    throw new ToolsSandboxProviderError({ code: "START_CHANGED", retryable: false, message: "channel recreated" });
                                }
                            },
                            async readOutput() { return new Uint8Array(); },
                        },
                    };
                },
                async releaseSession() {}, async stop() {}, async release() {},
            };
            const reg = new ToolsSandboxProviderRegistry();
            reg.register(provider);
            const disp = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "w-d5",
                stopPollMaxMs: 60,
                lookupPollIntervalMs: 20,
            });
            const cat = {
                ref: buildToolsSandboxCatalogRef("prof-d5", "r1", "agent"),
                digest: computeToolsSandboxCatalogDigest(AGENT_TOOLS),
                tools: AGENT_TOOLS,
            };

            async function seed(tag) {
                const id = `d5-${tag}-${crypto.randomUUID().slice(0, 6)}`;
                const checkoutRef = `chk-${id}`;
                const ws = makeWorkspace(checkoutRef);
                const res = await catalog.reserveSharedToolsSandbox({
                    requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                    providerId: "fake-d5", profileId: "prof-d5", profileRevision: "r1",
                });
                const sb = await catalog.completeSharedToolsSandboxRetention({
                    sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
                });
                const sid = `sess-${id}`;
                await catalog.createSession(sid, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
                const bind = await catalog.requireSessionSandboxBinding(sid);
                return { sb, sid, lifetimeId: bind.lifetimeId, ws, checkoutRef };
            }

            /** What the row says, and the lock of its checkout. */
            const stateOf = async (m, callId) => {
                const { status, jobTreeState } = await catalog.getManagedToolCall({ sandboxId: m.sb.sandboxId, lifetimeId: m.lifetimeId, role: "agent", callId });
                return [status, jobTreeState, ...(await catalog.listCheckoutWriterLeases({ checkoutRefs: [m.checkoutRef] })).map((lease) => lease.leaseState)];
            };

            // 1. D5-M1 Case A: the cancel fails with RELEASE_UNCONFIRMED, and the command still runs.
            const mA = await seed("relunconf");
            currentStartId = "st-d5-1";
            await disp.invoke({
                sessionId: mA.sid, role: "agent", callId: "c-d5-a", turnId: "t1", sourceCallId: "s1",
                name: "bash", arguments: { command: "stuck" }, executionClass: "write", catalog: cat, workspace: mA.ws,
            });
            cancelBehavior = "release_unconfirmed";
            lookupBehavior = "running";
            await disp.cancelCall({ sessionId: mA.sid, role: "agent", callId: "c-d5-a", catalog: cat, workspace: mA.ws });
            expect(await stateOf(mA, "c-d5-a")).toEqual(["completed", "running", "job_running"]);

            // 2. D5-M1 Case B: prior-start job survived channel recreation (startId changed), and the look says that it still runs.
            const mB = await seed("oldstart");
            currentStartId = "st-d5-1";
            await disp.invoke({
                sessionId: mB.sid, role: "agent", callId: "c-d5-b", turnId: "t1", sourceCallId: "s1",
                name: "bash", arguments: { command: "orphan" }, executionClass: "write", catalog: cat, workspace: mB.ws,
            });
            disp.drainChannel(mB.sid, mB.lifetimeId, "agent");
            currentStartId = "st-d5-2";
            cancelBehavior = "ok";
            lookupBehavior = "running";
            await disp.cancelCall({ sessionId: mB.sid, role: "agent", callId: "c-d5-b", catalog: cat, workspace: mB.ws });
            expect(await stateOf(mB, "c-d5-b")).toEqual(["completed", "running", "job_running"]);

            // 3. D5-M2 Site 1 (cancelCall poll): start-changed ref + lookup notStarted is no proof of an end.
            const mC = await seed("cns");
            currentStartId = "st-d5-1";
            await disp.invoke({
                sessionId: mC.sid, role: "agent", callId: "c-d5-c", turnId: "t1", sourceCallId: "s1",
                name: "bash", arguments: { command: "bg" }, executionClass: "write", catalog: cat, workspace: mC.ws,
            });
            disp.drainChannel(mC.sid, mC.lifetimeId, "agent");
            currentStartId = "st-d5-2";
            lookupBehavior = "notStarted";
            const cRes = await disp.cancelCall({ sessionId: mC.sid, role: "agent", callId: "c-d5-c", catalog: cat, workspace: mC.ws });
            expect(cRes.jobTreeState).toBe("unknown");
            expect(await stateOf(mC, "c-d5-c")).toEqual(["completed", "unknown", "job_running"]);

            // 4. D5-M2 Site 2: the start of the next turn asks again, and gets the same answer. The turn goes on, and the lock stays.
            expect(await disp.reconcileOutstandingCalls({ sessionId: mC.sid, role: "agent", turnId: "t2", catalog: cat, workspace: mC.ws })).toEqual({ blocked: false, resolved: [], runningCalls: [] });
            expect(await stateOf(mC, "c-d5-c")).toEqual(["completed", "unknown", "job_running"]);

            // 5. D6-m5: STALE_EPOCH on changed start in reconcileRunningJobs changes nothing (the call stays in stillRunningCallIds).
            const mD = await seed("stale");
            currentStartId = "st-d5-1";
            await disp.invoke({
                sessionId: mD.sid, role: "agent", callId: "c-d5-d", turnId: "t1", sourceCallId: "s1",
                name: "bash", arguments: { command: "bg" }, executionClass: "write", catalog: cat, workspace: mD.ws,
            });
            disp.drainChannel(mD.sid, mD.lifetimeId, "agent");
            currentStartId = "st-d5-2";
            lookupBehavior = "stale_epoch";
            const resD = await disp.reconcileRunningJobs({ sessionId: mD.sid, role: "agent", catalog: cat, workspace: mD.ws });
            expect(resD.stillRunningCallIds).toEqual(["c-d5-d"]);
            expect(await stateOf(mD, "c-d5-d")).toEqual(["completed", "running", "job_running"]);

            // 6. D6-m1: updateManagedToolCallJobTreeState('exited') refreshes tools_sandboxes.last_activity_at too!
            await catalog.pool.query(
                `UPDATE "${env.cmsSchema}".tools_sandboxes SET last_activity_at = now() - interval '120 seconds' WHERE sandbox_id = $1`,
                [mD.sb.sandboxId],
            );
            const beforeExitAct = (await catalog.getToolsSandbox(mD.sb.sandboxId)).lastActivityAt.getTime();
            await catalog.updateManagedToolCallJobTreeState(
                { sandboxId: mD.sb.sandboxId, lifetimeId: mD.lifetimeId, role: "agent", callId: "c-d5-d" },
                "exited",
            );
            const afterExitAct = (await catalog.getToolsSandbox(mD.sb.sandboxId)).lastActivityAt.getTime();
            expect(afterExitAct, "D6-m1: observing background job exit must refresh last_activity_at").toBeGreaterThan(beforeExitAct);
        } finally {
            await catalog.close();
        }
    });

    it("OBM1-B3 + OBM1-B4 (PG16): \"not started\" from another start closes an open write as cut, of the agent and of the portal, but does not free its checkout", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            let currentStartId = "st-ob-b-1";
            let lookupBehavior = "notStarted";
            const provider = {
                id: "fake-obmb",
                async listProfiles() {
                    return [{
                        profileId: "prof-d5",
                        revision: "r1",
                        label: "OBM1-B",
                        accessSummary: "isolated",
                        modes: ["shared", "dedicated"],
                        available: true,
                        programs: ["bash", "view"],
                        supportsBackground: true,
                        idleTimeoutSeconds: 300,
                    }];
                },
                async acquire(req) {
                    return {
                        kind: "managed",
                        startId: currentStartId,
                        workspaceRevision: req.workspace?.revision ?? null,
                        catalogDigest: req.catalog?.digest ?? null,
                        sandbox: {
                            async invoke() { throw new Error("unused"); },
                            async lookup() {
                                if (lookupBehavior === "non_transient_refusal") {
                                    throw new ToolsSandboxProviderError({ code: "CATALOG_MISMATCH", retryable: false, message: "refused" });
                                }
                                return { status: "notStarted" };
                            },
                            async cancel() {},
                            async readOutput() { return new Uint8Array(); },
                        },
                    };
                },
                async releaseSession() {}, async stop() {}, async release() {},
            };
            const reg = new ToolsSandboxProviderRegistry();
            reg.register(provider);
            const authority = createCmsToolsSandboxAuthorityStore(catalog);
            const journal = createCmsManagedToolCallJournalStore(catalog);
            const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
            const disp = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority,
                journal,
                writerLeases,
                ownerId: "w-obmb",
                stopPollMaxMs: 60,
                lookupPollIntervalMs: 20,
            });
            const controlChannel = createToolsSandboxControlChannel({
                providers: reg.asReadOnlyView(),
                authority,
                journal,
                writerLeases,
                ownerId: "portal-obmb",
            });
            const cat = {
                ref: buildToolsSandboxCatalogRef("prof-d5", "r1", "agent"),
                digest: computeToolsSandboxCatalogDigest(AGENT_TOOLS),
                tools: AGENT_TOOLS,
            };

            const id = `obmb-${crypto.randomUUID().slice(0, 6)}`;
            const checkoutRef = `chk-${id}`;
            const ws = makeWorkspace(checkoutRef);
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                providerId: "fake-obmb", profileId: "prof-d5", profileRevision: "r1",
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
            });
            const sid = `sess-${id}`;
            await catalog.createSession(sid, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            const bind = await catalog.requireSessionSandboxBinding(sid);
            // Mint running allocation A1 on start st-ob-b-1.
            const acq = await catalog.beginToolsSandboxAcquire({
                sessionId: sid, lifetimeId: bind.lifetimeId, role: "agent", ownerId: "w-obmb",
            });
            await catalog.completeToolsSandboxAcquire({
                sandboxId: sb.sandboxId, sessionId: sid, lifetimeId: bind.lifetimeId,
                role: "agent", leaseEpoch: acq.member.leaseEpoch, allocationId: acq.binding.allocationId,
                startId: "st-ob-b-1", workspaceRevision: ws.revision, intent: "invoke",
            });

            // 1. OBM1-B4 (pending write, uncancelled AND cancelRequested): call recorded on st-ob-b-1,
            //    executor restarts to st-ob-b-2 and lookup returns notStarted: nobody knows how much of it ran, or if something of it still writes.
            for (const withCancel of [false, true]) {
                const cid = withCancel ? "c-obm1-b4-cancelled" : "c-obm1-b4-pending";
                const refC = `${checkoutRef}-${withCancel ? "c" : "p"}`;
                const wsC = makeWorkspace(refC);
                await catalog.recordManagedToolCallAndReserveWriters({
                    sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: cid,
                    sessionId: sid, turnId: "t1", sourceCallId: `s-${cid}`, toolName: "bash", executionClass: "write",
                    inputHash: "ih", argumentsCanonical: "{}", pinnedContext: { checkoutRefs: [refC] },
                    pinnedContextDigest: "pd", allocationId: acq.binding.allocationId, startId: "st-ob-b-1",
                    leaseEpoch: acq.member.leaseEpoch, checkoutRefs: [refC], holderId: "w-obmb",
                });
                if (withCancel) {
                    await catalog.markManagedToolCallCancelRequested({
                        sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: cid,
                    });
                }
                currentStartId = "st-ob-b-2";
                lookupBehavior = "notStarted";
                const rec = await disp.reconcileOutstandingCalls({
                    sessionId: sid, role: "agent", catalog: cat, workspace: wsC,
                });
                expect(rec).toMatchObject({ blocked: false, resolved: [{ callId: cid, status: withCancel ? "cancelled" : "failed", wasCut: true }], runningCalls: [{ callId: cid }] });
                expect(await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: cid }))
                    .toMatchObject({ status: withCancel ? "cancelled" : "failed", jobTreeState: "unknown", outcome: { error: CALL_MAY_STILL_RUN } });
                expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [refC] }), `OBM1-B4 (cancel=${withCancel}): the checkout must stay locked`).toMatchObject([{ leaseState: "job_running" }]);
                // The end of its processes frees it.
                await catalog.updateManagedToolCallJobTreeState({ sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: cid }, "exited");
                expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [refC] })).toEqual([]);
            }

            // 2. OBM1-B3: the same for a write of the portal in the sandbox.
            const ctrlAcq = await catalog.beginToolsSandboxAcquire({
                sessionId: sid, lifetimeId: bind.lifetimeId, role: "control", ownerId: "portal-obmb",
            });
            await catalog.completeToolsSandboxAcquire({
                sandboxId: sb.sandboxId, sessionId: sid, lifetimeId: bind.lifetimeId,
                role: "control", leaseEpoch: ctrlAcq.member.leaseEpoch, allocationId: ctrlAcq.binding.allocationId,
                startId: "st-ob-b-1", workspaceRevision: ws.revision, intent: "invoke",
            });
            await catalog.recordManagedToolCallAndReserveWriters({
                sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "control", callId: "c-obm1-b3-ctrl",
                sessionId: sid, turnId: null, sourceCallId: "s-b3", toolName: "workspace_git", executionClass: "write",
                inputHash: "ih", argumentsCanonical: "{}", pinnedContext: { checkoutRefs: [checkoutRef] },
                pinnedContextDigest: "pd", allocationId: ctrlAcq.binding.allocationId, startId: "st-ob-b-1",
                leaseEpoch: ctrlAcq.member.leaseEpoch, checkoutRefs: [checkoutRef], holderId: "portal-obmb",
            });
            currentStartId = "st-ob-b-2";
            lookupBehavior = "notStarted";
            expect(await controlChannel.reconcileControlCalls({
                sessionId: sid,
                catalog: { ref: buildToolsSandboxCatalogRef("prof-d5", "r1", "control"), digest: cat.digest, tools: AGENT_TOOLS },
                workspace: ws,
            })).toMatchObject({ blocked: false, resolved: [{ callId: "c-obm1-b3-ctrl", status: "failed", wasCut: true }] });
            expect(await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "control", callId: "c-obm1-b3-ctrl" }))
                .toMatchObject({ status: "failed", jobTreeState: "unknown" });
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toMatchObject([{ leaseState: "job_running" }]);
        } finally {
            await catalog.close();
        }
    });
});
