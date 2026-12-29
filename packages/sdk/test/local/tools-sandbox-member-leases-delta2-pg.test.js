/**
 * Delta 2 RED -> GREEN Real PostgreSQL 16 + In-Memory test suite
 * (member leases review, block `delta2`):
 *   - NB1: a save outside the pod whose process did not report lost its checkout to another writer: it writes no file, and never
 *     touches the lock of the other one, before its rename and after it.
 *   - NM1 (major): cancelCall lookup error keeps stored job_tree_state (never overwrites
 *     'exited' or sets 'unknown'); completed/unknown calls ARE polled at stop_bash & turn start.
 *   - NM2 (major): portal advances control_lease_epoch to 2+ -> read_artifact(toFile) into
 *     checkout succeeds without STALE_EPOCH.
 *   - NM3 (major): in-memory store computes liveness synchronously inside the store over ALL
 *     journal rows (including completed/unknown -> job_running), matching SQL atomically.
 *   - nm4: inserting a new member checkout row while a refs-[] running job is live derives
 *     initial lease_state = 'job_running' immediately.
 *   - nm5: the same for a save of the portal.
 *   - nm6: stop_bash polls only the targeted stopped job (does not wait 3s for unrelated
 *     running jobs).
 *   - nm8: a READ call that ends in its own turn uses 1 SQL statement (no tx, no sandbox lock).
 *   - nm9: read_artifact(toFile) success-path release retries on transient DB failure.
 *   - Two-connection PG16 concurrency tests:
 *       (a) completion vs same-member reuse admission
 *       (b) the end of a cut write vs sibling completion
 *       (c) job_running -> active derived state transition
 */
import "../helpers/tools-sandbox-on.js";
import { describe, expect, it } from "vitest";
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
} from "../../dist/index.js";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { createToolsSandboxControlChannel } from "../../dist/tools-sandbox-control.js";
import { computePinnedContextDigest, createCmsCheckoutWriterLeaseStore, createCmsManagedToolCallJournalStore, createCmsToolsSandboxAuthorityStore } from "../../dist/tools-sandbox-journal.js";
import { InMemoryManagedToolCallJournalStore, InMemoryToolsSandboxWriterLeaseStore, createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";
import { CALL_WAS_CUT } from "../../dist/tools-sandbox-call-end.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 90_000;

const CATALOG_TOOLS = [
    { name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } },
    { name: "stop_bash", parameters: { type: "object", properties: { shellId: { type: "string" } } } },
];
const CATALOG = {
    ref: buildToolsSandboxCatalogRef("proc-runtime24", "r1", "v2"),
    digest: computeToolsSandboxCatalogDigest(CATALOG_TOOLS),
};

function hashInput(val) {
    return crypto.createHash("sha256").update(canonicalizeJsonRfc8785(val ?? null), "utf8").digest("hex");
}

function makeWorkspace(checkoutRef) {
    return {
        workspaceRef: `ws:shared:${checkoutRef}`,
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

async function seedShared(catalog, {
    sandboxId = `d2-${crypto.randomUUID().slice(0, 8)}`,
    owner = { provider: "dev", subject: "alice", displayName: "Alice" },
    checkoutRef = `chk-d2-${crypto.randomUUID().slice(0, 6)}`,
    memberCount = 2,
} = {}) {
    const ws = makeWorkspace(checkoutRef);
    const reserved = await catalog.reserveSharedToolsSandbox({
        requestKey: `idem-${sandboxId}`,
        owner,
        name: `sb-${sandboxId}`,
        inputHash: `ih-${sandboxId}`,
        providerId: "fake-d2",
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
            owner,
            toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId },
        });
        const binding = await catalog.requireSessionSandboxBinding(sid);
        sessions.push({ sessionId: sid, lifetimeId: binding.lifetimeId, binding });
    }
    return { sandbox: sb, workspace: ws, sessions, owner, checkoutRef };
}

function makeProvider({ invokeHandler, lookupHandler, cancelHandler } = {}) {
    return {
        id: "fake-d2",
        async listProfiles() {
            return [{
                profileId: "proc-runtime24",
                revision: "r1",
                label: "Fake D2",
                accessSummary: "isolated",
                modes: ["shared", "dedicated"],
                available: true,
                programs: ["bash"],
                supportsBackground: true,
            }];
        },
        async acquire(req) {
            return {
                kind: "managed",
                startId: "start-d2-1",
                workspaceRevision: req.workspace?.revision ?? null,
                catalogDigest: req.intent === "reconcile" ? null : req.catalog.digest,
                sandbox: {
                    async invoke(call, signal) {
                        if (invokeHandler) return invokeHandler(call, signal);
                        return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
                    },
                    async lookup(ref, signal) {
                        if (lookupHandler) return lookupHandler(ref, signal);
                        return { status: "unknown", jobTreeState: "exited" };
                    },
                    async cancel(ref, signal) {
                        if (cancelHandler) return cancelHandler(ref, signal);
                    },
                    async readOutput() { return new Uint8Array(); },
                },
            };
        },
        async releaseSession() {}, async stop() {}, async release() {},
    };
}

/** The holder stands still until its lock is too old, and a save of the other session takes the checkout. */
async function takeOver(catalog, { sandbox, session, checkoutRef }) {
    const s = `"${catalog.sql.schema}"`;
    await catalog.pool.query(`UPDATE ${s}.checkout_writer_leases SET updated_at = now() - interval '1 hour' WHERE checkout_ref = $1`, [checkoutRef]);
    await catalog.reserveCheckoutWriterLeases({
        checkoutRefs: [checkoutRef], sandboxId: sandbox.sandboxId, sessionId: session.sessionId, lifetimeId: session.lifetimeId,
        role: "control", holderId: "portal-other|save-other", callId: "save-other", leaseEpoch: 1,
    });
}
const locksOf = async (catalog, checkoutRef) => (await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).map((lease) => `${lease.callId} ${lease.leaseState}`);

describe("Member-Scoped Checkout Writer Leases — Delta 2 (NB1, NM1-NM3, nm4-nm9, 2-conn PG16)", () => {
    it("NB1 (PG16): an artifact write that lost its checkout to another writer writes no file, and leaves the lock of the other one alone", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ps-nb1-pg-"));
        const repoDir = path.join(rootPath, "repo");
        fs.mkdirSync(repoDir, { recursive: true });
        try {
            const { sandbox, workspace, sessions, checkoutRef } = await seedShared(catalog);
            const [sA, sB] = sessions;
            const realLeases = createCmsCheckoutWriterLeaseStore(catalog);
            const authority = createCmsToolsSandboxAuthorityStore(catalog);
            const journal = createCmsManagedToolCallJournalStore(catalog);
            const workerInstanceId = "worker-nb1-live";

            const tools = createArtifactTools({
                blobStore: {
                    async downloadArtifact() {
                        const body = Buffer.from("big-payload-nb1\n", "utf8");
                        return {
                            filename: "big.bin",
                            contentType: "application/octet-stream",
                            sizeBytes: body.length,
                            sha256: crypto.createHash("sha256").update(body).digest("hex"),
                            body,
                        };
                    },
                },
            });
            const readTool = tools.find((t) => t.name === "read_artifact");

            // Case 1: the other writer takes the checkout before the rename.
            const target1 = path.join(repoDir, "big1.bin");
            const out1 = JSON.parse(await readTool.handler(
                { sessionId: sA.sessionId, filename: "big.bin", toFile: target1 },
                {
                    durableSessionId: sA.sessionId,
                    toolCallId: "tc-nb1-fence",
                    toolsSandboxArtifacts: {
                        bindingKind: "shared",
                        folderRoots: { work: repoDir },
                        workspace,
                        writerLeases: {
                            ...realLeases,
                            async transition(req) {
                                await takeOver(catalog, { sandbox, session: sB, checkoutRef });
                                return realLeases.transition(req);
                            },
                        },
                        journal,
                        authority,
                        holder: {
                            sandboxId: sandbox.sandboxId,
                            sessionId: sA.sessionId,
                            lifetimeId: sA.lifetimeId,
                            role: "control",
                            ownerId: workerInstanceId,
                        },
                    },
                },
            ));
            expect(out1.error).toBe("WORKSPACE_BUSY");
            expect(fs.existsSync(target1)).toBe(false);

            expect(await locksOf(catalog, checkoutRef)).toEqual(["save-other active"]);

            // Case 2: the other writer takes it after the rename, right before the release.
            await catalog.pool.query(`DELETE FROM "${env.cmsSchema}".checkout_writer_leases WHERE checkout_ref = $1`, [checkoutRef]);
            const spyLeases2 = {
                ...realLeases,
                async release(req) {
                    if ((await locksOf(catalog, checkoutRef))[0] !== "save-other active") await takeOver(catalog, { sandbox, session: sB, checkoutRef });
                    return realLeases.release(req);
                },
            };
            const target2 = path.join(repoDir, "big2.bin");
            const out2 = JSON.parse(await readTool.handler(
                { sessionId: sA.sessionId, filename: "big.bin", toFile: target2 },
                {
                    durableSessionId: sA.sessionId,
                    toolCallId: "tc-nb1-postfence",
                    toolsSandboxArtifacts: {
                        bindingKind: "shared",
                        folderRoots: { work: repoDir },
                        workspace,
                        writerLeases: spyLeases2,
                        journal,
                        authority,
                        holder: {
                            sandboxId: sandbox.sandboxId,
                            sessionId: sA.sessionId,
                            lifetimeId: sA.lifetimeId,
                            role: "control",
                            ownerId: workerInstanceId,
                        },
                    },
                },
            ));
            expect(out2.success).toBe(true);
            expect(await locksOf(catalog, checkoutRef)).toEqual(["save-other active"]);
        } finally {
            fs.rmSync(rootPath, { recursive: true, force: true });
            await catalog.close?.();
        }
    });

    it("NM1 (PG16): cancelCall lookup error preserves stored job_tree_state (never overwrites 'exited' or sets 'unknown'), and completed/unknown calls ARE polled & settled", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const { sandbox, workspace, sessions, checkoutRef } = await seedShared(catalog);
            const [sA] = sessions;
            let lookupThrows = true;
            let jobExited = false;

            const provider = makeProvider({
                async invokeHandler(call) {
                    if (call.callId === "c-nm1-bg") {
                        return { callId: call.callId, ref: call.ref, result: { shellId: "nm1-srv" }, exitCode: 0, jobTreeState: "running" };
                    }
                    return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
                },
                async lookupHandler(ref) {
                    if (lookupThrows) {
                        throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "lookup down" });
                    }
                    return {
                        status: "completed",
                        outcome: { callId: ref.callId, ref, result: { shellId: "nm1-srv" }, exitCode: 0, jobTreeState: jobExited ? "exited" : "running" },
                    };
                },
            });
            const reg = new ToolsSandboxProviderRegistry();
            reg.register(provider);
            const disp = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "worker-nm1",
                stopPollMaxMs: 250,
            });

            // 1. Start running background call c-nm1-bg -> completed/running.
            await disp.invoke({
                sessionId: sA.sessionId, role: "agent", callId: "c-nm1-bg", turnId: "t1", sourceCallId: "s1",
                name: "bash", arguments: { command: "srv &", mode: "async" }, executionClass: "write", catalog: CATALOG, workspace,
            });

            // 2. cancelCall when lookup throws -> MUST NOT overwrite job_tree_state to 'unknown'!
            await disp.cancelCall({
                sessionId: sA.sessionId, role: "agent", callId: "c-nm1-bg", catalog: CATALOG, workspace,
            });
            const afterFailLookup = await catalog.getManagedToolCall({
                sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-nm1-bg",
            });
            expect(afterFailLookup.jobTreeState, "NM1: lookup error during cancelCall must leave job_tree_state unchanged ('running')").toBe("running");

            // 3. Even if a row IS completed/unknown (e.g. from provider returning unknown), reconcileRunningJobs MUST poll it and release on exit!
            await catalog.updateManagedToolCallJobTreeState(
                { sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-nm1-bg" },
                "unknown",
            );
            const asUnknown = await catalog.getManagedToolCall({
                sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-nm1-bg",
            });
            expect(asUnknown.jobTreeState).toBe("unknown");

            lookupThrows = false;
            jobExited = true;
            const pollRes = await disp.reconcileRunningJobs({
                sessionId: sA.sessionId, role: "agent", catalog: CATALOG, workspace,
            });
            expect(pollRes.releasedCallIds, "NM1: completed/unknown must be polled and settled").toContain("c-nm1-bg");
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);

            // 4. Once job_tree_state === 'exited', it MUST NEVER be overwritten back to 'unknown' or 'running'!
            await catalog.updateManagedToolCallJobTreeState(
                { sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-nm1-bg" },
                "unknown",
            );
            const stillExited = await catalog.getManagedToolCall({
                sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-nm1-bg",
            });
            expect(stillExited.jobTreeState, "NM1: 'exited' must NEVER be overwritten").toBe("exited");
        } finally {
            await catalog.close?.();
        }
    });

    it("NM2 (PG16): after portal restarts advance control_lease_epoch to 2+, read_artifact(toFile) into a checkout succeeds without STALE_EPOCH", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ps-nm2-pg-"));
        const repoDir = path.join(rootPath, "repo");
        fs.mkdirSync(repoDir, { recursive: true });
        try {
            const { sandbox, workspace, sessions, checkoutRef } = await seedShared(catalog);
            const [sA] = sessions;

            // Advance control_lease_epoch to 1 (Portal 1) then 2 (Portal 2 restart)!
            await catalog.beginToolsSandboxAcquire({
                sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "control", ownerId: "portal-1",
            });
            const intent2 = await catalog.beginToolsSandboxAcquire({
                sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "control", ownerId: "portal-2",
            });
            expect(intent2.member.leaseEpoch).toBe(2);

            const tools = createArtifactTools({
                blobStore: {
                    async downloadArtifact() {
                        const body = Buffer.from("nm2-ok\n", "utf8");
                        return { filename: "f.txt", contentType: "text/plain", sizeBytes: body.length, sha256: crypto.createHash("sha256").update(body).digest("hex"), body };
                    },
                },
            });
            const readTool = tools.find((t) => t.name === "read_artifact");
            const out = JSON.parse(await readTool.handler(
                { sessionId: sA.sessionId, filename: "f.txt", toFile: path.join(repoDir, "nm2.txt") },
                {
                    durableSessionId: sA.sessionId,
                    toolCallId: "tc-nm2",
                    toolsSandboxArtifacts: {
                        bindingKind: "shared",
                        folderRoots: { work: repoDir },
                        workspace,
                        writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                        journal: createCmsManagedToolCallJournalStore(catalog),
                        authority: createCmsToolsSandboxAuthorityStore(catalog),
                        holder: {
                            sandboxId: sandbox.sandboxId,
                            sessionId: sA.sessionId,
                            lifetimeId: sA.lifetimeId,
                            role: "control",
                            ownerId: "worker-nm2",
                            // Intentionally NO leaseEpoch (real SessionManager shape)
                        },
                    },
                },
            ));
            expect(out.success, `NM2: read_artifact(toFile) failed with control_lease_epoch=2: ${JSON.stringify(out)}`).toBe(true);
            expect(fs.readFileSync(path.join(repoDir, "nm2.txt"), "utf8")).toBe("nm2-ok\n");
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);
        } finally {
            fs.rmSync(rootPath, { recursive: true, force: true });
            await catalog.close?.();
        }
    });

    it("NM3 + m-a (in-memory): synchronous store-side liveness handles completed/unknown -> job_running AND recordPendingAndReserve is one synchronous step (real interleaved reuse race)", async () => {
        const journal = new InMemoryManagedToolCallJournalStore();
        const leases = new InMemoryToolsSandboxWriterLeaseStore({ journal });
        const ws = makeWorkspace("chk-nm3");

        await leases.reserve({
            checkoutRefs: ["chk-nm3"],
            holder: { sandboxId: "sb-nm3", sessionId: "sA", lifetimeId: "lA", role: "agent", callId: "c1", leaseEpoch: 1 },
            allowSameMemberReuse: true,
        });
        await journal.recordPending({
            sandboxId: "sb-nm3", lifetimeId: "lA", role: "agent", callId: "c1", sessionId: "sA",
            turnId: "t1", sourceCallId: "sc1", toolName: "bash", executionClass: "write",
            inputHash: "h1", argumentsCanonical: "{}", pinnedContext: { catalogDigest: CATALOG.digest, workspaceRevision: ws.revision, checkoutRefs: ["chk-nm3"], effectiveGrantsHash: null },
            pinnedContextDigest: "d1", allocationId: "a1", startId: "st1", leaseEpoch: 1,
        });
        await journal.completeCall({
            sandboxId: "sb-nm3", lifetimeId: "lA", role: "agent", callId: "c1",
            status: "completed", jobTreeState: "unknown", outcome: { exitCode: 0 },
        });

        // NM3: settleMemberLeases WITHOUT passing liveWriteCalls MUST read the journal synchronously inside the store
        // and see completed/unknown as LIVE -> state becomes 'job_running' (matching SQL)!
        await leases.settleMemberLeases({
            checkoutRefs: ["chk-nm3"],
            sandboxId: "sb-nm3",
            sessionId: "sA",
            lifetimeId: "lA",
            role: "agent",
        });
        const rows = await leases.list(["chk-nm3"]);
        expect(rows.length, "NM3: completed/unknown must keep checkout row held in-memory just like SQL").toBe(1);
        expect(rows[0].state).toBe("job_running");

        // m-a: REAL interleaving race in ToolsSandboxDispatcher.invoke:
        // cA holds chk-ma as pending. cB starts invoke(); right as cB's reservation completes
        // (microtask), cA completes exited and settles. If reserve and recordPending are two
        // separate awaits, cA's settle runs in the gap, sees 0 live calls, and DELETES chk-ma
        // while cB is running! With one synchronous recordPendingAndReserve, cB is already in
        // the journal before any microtask can run, so chk-ma stays held for cB.
        const { authority: authMa, journal: jMa, writerLeases: lMa } = createInMemoryToolsSandboxStores();
        const wsMa = makeWorkspace("chk-ma");
        authMa.registerSharedSandbox({
            sandboxId: "sb-ma", ownerId: "dev:alice", providerId: "fake-d2",
            profileId: "proc-runtime24", profileRevision: "r1",
            workspaceRef: wsMa.workspaceRef, workspaceRevision: wsMa.revision,
        });
        authMa.bindSession({ sessionId: "sA", lifetimeId: "lA", kind: "shared", sandboxId: "sb-ma" });

        let releaseCA;
        const gateCA = new Promise((r) => { releaseCA = r; });
        let leaseDuringCBInvoke = null;
        const provMa = makeProvider({
            async invokeHandler(call) {
                if (call.callId === "cA-ma") {
                    await gateCA;
                    return { callId: call.callId, ref: call.ref, result: { ok: "A" }, exitCode: 0, jobTreeState: "exited" };
                }
                // Let any queued microtask settle finish before inspecting lease while cB executes!
                await Promise.resolve();
                await Promise.resolve();
                leaseDuringCBInvoke = await lMa.list(["chk-ma"]);
                return { callId: call.callId, ref: call.ref, result: { ok: "B" }, exitCode: 0, jobTreeState: "exited" };
            },
        });
        const regMa = new ToolsSandboxProviderRegistry();
        regMa.register(provMa);
        const dispMa = new ToolsSandboxDispatcher({
            providers: regMa.asReadOnlyView(),
            authority: authMa,
            journal: jMa,
            writerLeases: lMa,
            ownerId: "w-ma",
        });

        // Start cA (acquires channel + reserves chk-ma + blocks in invoke).
        const pCA = dispMa.invoke({
            sessionId: "sA", role: "agent", callId: "cA-ma", turnId: "t1", sourceCallId: "s1",
            name: "bash", arguments: { command: "echo A" }, executionClass: "write", catalog: CATALOG, workspace: wsMa,
        });
        for (let i = 0; i < 40 && (await lMa.list(["chk-ma"])).length === 0; i++) {
            await new Promise((r) => setTimeout(r, 10));
        }
        expect((await lMa.list(["chk-ma"])).length).toBe(1);

        // Interleave sibling cA completion + settle in the exact gap right after reserve
        // returns (before recordPending runs in the buggy 2-await path) AND right after
        // recordPendingAndReserve returns (in the fixed 1-step path).
        const runInterleavedSiblingSettle = async () => {
            releaseCA();
            await jMa.completeCall({
                sandboxId: "sb-ma", lifetimeId: "lA", role: "agent", callId: "cA-ma",
                status: "completed", jobTreeState: "exited", outcome: { exitCode: 0 },
            });
            await lMa.settleMemberLeases({
                checkoutRefs: ["chk-ma"], sandboxId: "sb-ma", sessionId: "sA", lifetimeId: "lA", role: "agent",
            });
        };

        const origReserve = lMa.reserve.bind(lMa);
        let interleaved = false;
        lMa.reserve = async (req) => {
            const res = await origReserve(req);
            if (!interleaved && req.holder.callId === "cB-ma") {
                interleaved = true;
                await runInterleavedSiblingSettle();
            }
            return res;
        };

        const origRecordAndReserve = jMa.recordPendingAndReserve?.bind(jMa);
        if (origRecordAndReserve) {
            jMa.recordPendingAndReserve = async (input) => {
                const res = await origRecordAndReserve(input);
                if (!interleaved && input.callId === "cB-ma") {
                    interleaved = true;
                    await runInterleavedSiblingSettle();
                }
                return res;
            };
        }

        const pCB = dispMa.invoke({
            sessionId: "sA", role: "agent", callId: "cB-ma", turnId: "t1", sourceCallId: "s2",
            name: "bash", arguments: { command: "echo B" }, executionClass: "write", catalog: CATALOG, workspace: wsMa,
        });
        await Promise.allSettled([pCA, pCB]);
        expect(interleaved, "m-a: interleave hook must have fired").toBe(true);
        expect(
            leaseDuringCBInvoke?.length,
            "m-a: sibling cA settle in the microtask right after reserve must NOT delete chk-ma before cB is journaled",
        ).toBe(1);
        expect(await lMa.list(["chk-ma"])).toEqual([]);
    });

    it("m-b (PG16): stop_bash matches exact shellId field (never substring in command)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            // m-b: c-unrelated has shellId='other-job' and command='echo s1 && sleep 60' (contains substring 's1'!).
            // c-target has shellId='s1'. stop_bash({ shellId: 's1' }) must poll ONLY c-target (0 lookups on c-unrelated, fast exit).
            const { workspace, sessions } = await seedShared(catalog);
            const [sA] = sessions;
            const lookupCounts = new Map();
            let targetStopped = false;
            const prov = makeProvider({
                async invokeHandler(call) {
                    if (call.callId === "c-unrelated-mb") {
                        return { callId: call.callId, ref: call.ref, result: { shellId: "other-job" }, exitCode: 0, jobTreeState: "running" };
                    }
                    if (call.callId === "c-target-mb") {
                        return { callId: call.callId, ref: call.ref, result: { shellId: "s1" }, exitCode: 0, jobTreeState: "running" };
                    }
                    if (call.name === "stop_bash") {
                        targetStopped = true;
                        return { callId: call.callId, ref: call.ref, result: { stopped: true }, exitCode: 0, jobTreeState: "exited" };
                    }
                    return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
                },
                async lookupHandler(ref) {
                    lookupCounts.set(ref.callId, (lookupCounts.get(ref.callId) ?? 0) + 1);
                    const exited = ref.callId === "c-target-mb" && targetStopped;
                    return {
                        status: "completed",
                        outcome: { callId: ref.callId, ref, result: {}, exitCode: 0, jobTreeState: exited ? "exited" : "running" },
                    };
                },
            });
            const reg = new ToolsSandboxProviderRegistry();
            reg.register(prov);
            const disp = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "w-mb",
                lookupPollIntervalMs: 50,
                stopPollMaxMs: 20_000,
            });

            await disp.invoke({
                sessionId: sA.sessionId, role: "agent", callId: "c-unrelated-mb", turnId: "t1", sourceCallId: "s1",
                name: "bash", arguments: { command: "echo s1 && sleep 60", mode: "async", shellId: "other-job" },
                executionClass: "write", catalog: CATALOG, workspace,
            });
            await disp.invoke({
                sessionId: sA.sessionId, role: "agent", callId: "c-target-mb", turnId: "t1", sourceCallId: "s2",
                name: "bash", arguments: { command: "sleep 60", mode: "async", shellId: "s1" },
                executionClass: "write", catalog: CATALOG, workspace,
            });

            const t0 = Date.now();
            await disp.invoke({
                sessionId: sA.sessionId, role: "agent", callId: "c-stop-mb", turnId: "t2", sourceCallId: "s3",
                name: "stop_bash", arguments: { shellId: "s1" },
                executionClass: "write", catalog: CATALOG, workspace,
            });
            const elapsed = Date.now() - t0;
            expect(lookupCounts.get("c-target-mb") ?? 0, "m-b: target job must be looked up").toBeGreaterThanOrEqual(1);
            expect(
                lookupCounts.get("c-unrelated-mb") ?? 0,
                "m-b: unrelated job whose command contains substring 's1' must NOT be polled",
            ).toBe(0);
            expect(elapsed, `m-b: stop_bash waited ${elapsed}ms instead of returning immediately`).toBeLessThan(5_000);
        } finally {
            await catalog.close?.();
        }
    });

    it("m-c (PG16): agent reserve refuses missing/null leaseEpoch while control role skips epoch fence", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            // m-c: Epoch fence skip is ONLY for role='control'. role='agent' without numeric leaseEpoch is REFUSED (INVALID_INPUT).
            const { sandbox, sessions, checkoutRef } = await seedShared(catalog);
            const [sA] = sessions;
            await catalog.beginToolsSandboxAcquire({
                sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "agent", ownerId: "w-mc-1",
            });
            await catalog.beginToolsSandboxAcquire({
                sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "agent", ownerId: "w-mc-2",
            });
            await expect(catalog.reserveCheckoutWriterLeases({
                checkoutRefs: [checkoutRef],
                sandboxId: sandbox.sandboxId,
                sessionId: sA.sessionId,
                lifetimeId: sA.lifetimeId,
                role: "agent",
                holderId: "w-mc-2",
                callId: "c-agent-no-epoch",
                leaseEpoch: null,
            })).rejects.toMatchObject({ code: "INVALID_INPUT" });

            await expect(catalog.reserveCheckoutWriterLeases({
                checkoutRefs: [checkoutRef],
                sandboxId: sandbox.sandboxId,
                sessionId: sA.sessionId,
                lifetimeId: sA.lifetimeId,
                role: "agent",
                holderId: "w-mc-2",
                callId: "c-agent-undef-epoch",
            })).rejects.toMatchObject({ code: "INVALID_INPUT" });

            // Control role without leaseEpoch STILL succeeds even after control_lease_epoch advances to 2.
            await catalog.beginToolsSandboxAcquire({
                sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "control", ownerId: "p-mc-1",
            });
            await catalog.beginToolsSandboxAcquire({
                sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "control", ownerId: "p-mc-2",
            });
            const ctrlLeases = await catalog.reserveCheckoutWriterLeases({
                checkoutRefs: [checkoutRef],
                sandboxId: sandbox.sandboxId,
                sessionId: sA.sessionId,
                lifetimeId: sA.lifetimeId,
                role: "control",
                holderId: "p-mc-2|art:ok:1:abcd",
                callId: "art:ok",
                leaseEpoch: null,
            });
            expect(ctrlLeases.length).toBe(1);
        } finally {
            await catalog.close?.();
        }
    });

    it("nm4 + nm5 + nm6 + nm8 + nm9 (PG16): derived initial state, a portal save that lost its checkout, targeted stop_bash poll + parallel abort, 1-stmt read completion, and success-path release retry", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ps-minors-pg-"));
        const repoDir = path.join(rootPath, "repo");
        fs.mkdirSync(repoDir, { recursive: true });
        fs.writeFileSync(path.join(rootPath, ".pilotswarm-export"), "ok\n", "utf8");
        try {
            // 1. nm8: a READ call that ends in its own turn uses 1 SQL statement (no BEGIN/COMMIT, no sandbox lock).
            {
                const { sandbox, workspace, sessions } = await seedShared(catalog);
                const [sA] = sessions;
                const intent = await catalog.beginToolsSandboxAcquire({
                    sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "agent", ownerId: "w-nm8",
                });
                const ctx = { catalogDigest: CATALOG.digest, workspaceRevision: workspace.revision, checkoutRefs: [], effectiveGrantsHash: null };
                await catalog.recordManagedToolCallAndReserveWriters({
                    sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-read-1",
                    sessionId: sA.sessionId, turnId: "t1", sourceCallId: "sr1", toolName: "view", executionClass: "read",
                    inputHash: hashInput({ path: "a" }), argumentsCanonical: canonicalizeJsonRfc8785({ path: "a" }),
                    pinnedContext: ctx, pinnedContextDigest: computePinnedContextDigest(ctx),
                    allocationId: intent.binding.allocationId, startId: "st-1", leaseEpoch: intent.member.leaseEpoch,
                    checkoutRefs: [], holderId: "w-nm8",
                });
                let readCompleteStmts = 0;
                const origProtoQuery = pg.Client.prototype.query;
                pg.Client.prototype.query = function (...qargs) {
                    readCompleteStmts += 1;
                    return origProtoQuery.apply(this, qargs);
                };
                try {
                    await catalog.completeManagedToolCall({
                        sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent",
                        callId: "c-read-1", status: "completed", jobTreeState: "exited",
                        outcome: { ok: true }, executionClass: "read", toldByCaller: true,
                    });
                } finally {
                    pg.Client.prototype.query = origProtoQuery;
                }
                expect(readCompleteStmts, "nm8: READ call completion must issue exactly 1 SQL statement (no tx / no sandbox lock)").toBe(1);
            }

            // 2. nm4: inserting a new checkout row while member has a live refs-[] running job derives 'job_running' immediately!
            {
                const { sandbox, sessions, checkoutRef } = await seedShared(catalog);
                const [sA] = sessions;
                const intent = await catalog.beginToolsSandboxAcquire({
                    sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "agent", ownerId: "w-nm4",
                });
                const ctxPlain = { catalogDigest: CATALOG.digest, workspaceRevision: "wrev-plain", checkoutRefs: [], effectiveGrantsHash: null };
                await catalog.recordManagedToolCallAndReserveWriters({
                    sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-plain-job",
                    sessionId: sA.sessionId, turnId: "t1", sourceCallId: "sp1", toolName: "bash", executionClass: "write",
                    inputHash: hashInput({ cmd: "srv &" }), argumentsCanonical: canonicalizeJsonRfc8785({ cmd: "srv &" }),
                    pinnedContext: ctxPlain, pinnedContextDigest: computePinnedContextDigest(ctxPlain),
                    allocationId: intent.binding.allocationId, startId: "st-1", leaseEpoch: intent.member.leaseEpoch,
                    checkoutRefs: [], holderId: "w-nm4",
                });
                await catalog.completeManagedToolCall({
                    sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent",
                    callId: "c-plain-job", status: "completed", jobTreeState: "running", outcome: { ok: true },
                });
                const rows = await catalog.reserveCheckoutWriterLeases({
                    checkoutRefs: [checkoutRef], sandboxId: sandbox.sandboxId, sessionId: sA.sessionId,
                    lifetimeId: sA.lifetimeId, role: "agent", holderId: "w-nm4", callId: "c-on-chk",
                    leaseEpoch: intent.member.leaseEpoch, allowSameMemberReuse: true,
                });
                expect(rows[0].leaseState, "nm4: new row with live refs-[] running job must be inserted as 'job_running'").toBe("job_running");
            }

            // 3. nm6: stop_bash stopping srv-1 while srv-2 stays running finishes promptly (< 5,000 ms, NOT 20,000 ms)!
            {
                const { workspace, sessions } = await seedShared(catalog);
                const [sA] = sessions;
                const alive = new Set(["srv-1", "srv-2"]);
                const provider = makeProvider({
                    async invokeHandler(call) {
                        if (call.callId === "c-srv-1") return { callId: call.callId, ref: call.ref, result: { shellId: "srv-1" }, exitCode: 0, jobTreeState: "running" };
                        if (call.callId === "c-srv-2") return { callId: call.callId, ref: call.ref, result: { shellId: "srv-2" }, exitCode: 0, jobTreeState: "running" };
                        if (call.name === "stop_bash") {
                            alive.delete(String(call.arguments?.shellId ?? ""));
                            return { callId: call.callId, ref: call.ref, result: { stopped: true }, exitCode: 0, jobTreeState: "exited" };
                        }
                        return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
                    },
                    async lookupHandler(ref) {
                        const sid = ref.callId === "c-srv-1" ? "srv-1" : "srv-2";
                        return {
                            status: "completed",
                            outcome: { callId: ref.callId, ref, result: { shellId: sid }, exitCode: 0, jobTreeState: alive.has(sid) ? "running" : "exited" },
                        };
                    },
                });
                const reg = new ToolsSandboxProviderRegistry();
                reg.register(provider);
                const disp = new ToolsSandboxDispatcher({
                    providers: reg.asReadOnlyView(),
                    authority: createCmsToolsSandboxAuthorityStore(catalog),
                    journal: createCmsManagedToolCallJournalStore(catalog),
                    writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                    ownerId: "w-nm6",
                    lookupPollIntervalMs: 50,
                    stopPollMaxMs: 20_000,
                });
                await disp.invoke({ sessionId: sA.sessionId, role: "agent", callId: "c-srv-1", turnId: "t1", sourceCallId: "s1", name: "bash", arguments: { command: "s1", shellId: "srv-1", mode: "async" }, executionClass: "write", catalog: CATALOG, workspace });
                await disp.invoke({ sessionId: sA.sessionId, role: "agent", callId: "c-srv-2", turnId: "t1", sourceCallId: "s2", name: "bash", arguments: { command: "s2", shellId: "srv-2", mode: "async" }, executionClass: "write", catalog: CATALOG, workspace });

                const t0 = Date.now();
                await disp.invoke({ sessionId: sA.sessionId, role: "agent", callId: "c-stop-s1", turnId: "t2", sourceCallId: "s3", name: "stop_bash", arguments: { shellId: "srv-1" }, executionClass: "write", catalog: CATALOG, workspace });
                const elapsed = Date.now() - t0;
                expect(elapsed, `nm6: stop_bash of srv-1 waited ${elapsed}ms for unrelated srv-2`).toBeLessThan(5_000);
            }

            // 4. nm5: a save of the portal that lost its checkout to another writer writes no file, and leaves that lock alone.
            {
                const { sandbox, workspace, sessions, checkoutRef } = await seedShared(catalog);
                const [sA, sB] = sessions;
                const realLeases = createCmsCheckoutWriterLeaseStore(catalog);
                const channel = createToolsSandboxControlChannel({
                    providers: new ToolsSandboxProviderRegistry().asReadOnlyView(),
                    authority: createCmsToolsSandboxAuthorityStore(catalog),
                    journal: createCmsManagedToolCallJournalStore(catalog),
                    writerLeases: {
                        ...realLeases,
                        async transition(req) {
                            await takeOver(catalog, { sandbox, session: sB, checkoutRef });
                            return realLeases.transition(req);
                        },
                    },
                    ownerId: "portal-nm5",
                });
                await expect(channel.runPortalFileCall({
                    sessionId: sA.sessionId,
                    surface: "portal",
                    op: "write",
                    folderName: "work",
                    workspace,
                    filesConfig: { roots: { work: rootPath }, requireMarker: true },
                    request: { op: "write", base: repoDir, rootPath, path: "nm5.txt", contentBase64: Buffer.from("x").toString("base64") },
                })).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
                expect(fs.existsSync(path.join(repoDir, "nm5.txt"))).toBe(false);
                expect(await locksOf(catalog, checkoutRef)).toEqual(["save-other active"]);
            }

            // 5. nm9: read_artifact(toFile) success-path release retries on transient DB blip!
            {
                const { sandbox, workspace, sessions, checkoutRef } = await seedShared(catalog);
                const [sA] = sessions;
                const realLeases = createCmsCheckoutWriterLeaseStore(catalog);
                let relCalls = 0;
                const flakySuccessLeases = {
                    ...realLeases,
                    async release(req) {
                        relCalls += 1;
                        if (relCalls <= 2) throw new Error("transient DB blip after rename");
                        return realLeases.release(req);
                    },
                };
                const tools = createArtifactTools({
                    blobStore: {
                        async downloadArtifact() {
                            const body = Buffer.from("nm9-ok\n", "utf8");
                            return { filename: "nm9.txt", contentType: "text/plain", sizeBytes: body.length, sha256: crypto.createHash("sha256").update(body).digest("hex"), body };
                        },
                    },
                });
                const readTool = tools.find((t) => t.name === "read_artifact");
                const out = JSON.parse(await readTool.handler(
                    { sessionId: sA.sessionId, filename: "nm9.txt", toFile: path.join(repoDir, "nm9.txt") },
                    {
                        durableSessionId: sA.sessionId,
                        toolCallId: "tc-nm9",
                        toolsSandboxArtifacts: {
                            bindingKind: "shared",
                            folderRoots: { work: repoDir },
                            workspace,
                            writerLeases: flakySuccessLeases,
                            journal: createCmsManagedToolCallJournalStore(catalog),
                            authority: createCmsToolsSandboxAuthorityStore(catalog),
                            holder: { sandboxId: sandbox.sandboxId, sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "control", ownerId: "w-nm9" },
                        },
                    },
                ));
                expect(out.success).toBe(true);
                expect(relCalls, "nm9: success-path release must retry on transient DB failure").toBeGreaterThanOrEqual(3);
                expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);
            }
        } finally {
            fs.rmSync(rootPath, { recursive: true, force: true });
            await catalog.close?.();
        }
    });

    it("m-f: Barrier-forced two-connection PG16 concurrency — (a) completion vs reuse, (b) the end of a cut write vs sibling completion, (c) job_running -> active (fails if sandbox lock removed)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const cat1 = await createCatalog(env);
        const cat2 = await createCatalog(env);
        const s = `"${env.cmsSchema}"`;

        /**
         * Hold `tools_sandboxes FOR UPDATE` on an independent connection (`holder`),
         * start `ops` concurrently, prove EVERY op is genuinely blocked on the sandbox
         * lock for 250ms (would finish in ~3ms and FAIL if the sandbox lock were removed),
         * then COMMIT `holder` so all blocked ops contend simultaneously.
         */
        async function runBehindSandboxLockBarrier(sandboxId, ops) {
            const holder = await cat1.pool.connect();
            try {
                await holder.query("BEGIN");
                await holder.query(
                    `SELECT sandbox_id FROM ${s}.tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`,
                    [sandboxId],
                );
                const states = ops.map((op) => ({ name: op.name, settled: false, promise: null }));
                for (let i = 0; i < ops.length; i++) {
                    states[i].promise = ops[i].run().finally(() => {
                        states[i].settled = true;
                    });
                }
                await new Promise((r) => setTimeout(r, 250));
                const prematurelySettled = states.filter((st) => st.settled).map((st) => st.name);
                expect(
                    prematurelySettled,
                    `m-f: operations bypassed tools_sandboxes FOR UPDATE lock: ${JSON.stringify(prematurelySettled)}`,
                ).toEqual([]);

                // Release barrier so all waiting connections race simultaneously on the sandbox lock!
                await holder.query("COMMIT");
                return await Promise.all(states.map((st) => st.promise));
            } catch (err) {
                await holder.query("ROLLBACK").catch(() => {});
                throw err;
            } finally {
                holder.release();
            }
        }

        try {
            // (a) Completion vs same-member reuse admission behind forced sandbox-lock barrier (3 rounds)
            {
                const { sandbox, workspace, sessions, checkoutRef } = await seedShared(cat1);
                const [sA] = sessions;
                const intent = await cat1.beginToolsSandboxAcquire({
                    sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "agent", ownerId: "w-2c-a",
                });
                const ctx = { catalogDigest: CATALOG.digest, workspaceRevision: workspace.revision, checkoutRefs: [checkoutRef], effectiveGrantsHash: null };
                for (let round = 0; round < 3; round++) {
                    const cOld = `c-old-${round}`;
                    const cNew = `c-new-${round}`;
                    await cat1.recordManagedToolCallAndReserveWriters({
                        sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: cOld,
                        sessionId: sA.sessionId, turnId: `t${round}`, sourceCallId: cOld, toolName: "bash", executionClass: "write",
                        inputHash: hashInput({ cOld }), argumentsCanonical: canonicalizeJsonRfc8785({ cOld }),
                        pinnedContext: ctx, pinnedContextDigest: computePinnedContextDigest(ctx),
                        allocationId: intent.binding.allocationId, startId: "st-a", leaseEpoch: intent.member.leaseEpoch,
                        checkoutRefs: [checkoutRef], holderId: "w-2c-a",
                    });
                    // Both completion (cat1) AND reuse admission (cat2) block on tools_sandboxes FOR UPDATE, then race simultaneously!
                    await runBehindSandboxLockBarrier(sandbox.sandboxId, [
                        {
                            name: "completeManagedToolCall",
                            run: () => cat1.completeManagedToolCall({
                                sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent",
                                callId: cOld, status: "completed", jobTreeState: "exited", outcome: { ok: true },
                            }),
                        },
                        {
                            name: "recordManagedToolCallAndReserveWriters",
                            run: () => cat2.recordManagedToolCallAndReserveWriters({
                                sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: cNew,
                                sessionId: sA.sessionId, turnId: `t${round}`, sourceCallId: cNew, toolName: "bash", executionClass: "write",
                                inputHash: hashInput({ cNew }), argumentsCanonical: canonicalizeJsonRfc8785({ cNew }),
                                pinnedContext: ctx, pinnedContextDigest: computePinnedContextDigest(ctx),
                                allocationId: intent.binding.allocationId, startId: "st-a", leaseEpoch: intent.member.leaseEpoch,
                                checkoutRefs: [checkoutRef], holderId: "w-2c-a",
                            }),
                        },
                    ]);
                    // cNew is STILL pending -> checkout row MUST exist and be 'active' (never deleted out from under cNew!).
                    const midRows = await cat1.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] });
                    expect(midRows.length, `round ${round}: completion raced reuse and dropped cNew's lease!`).toBe(1);
                    expect(midRows[0].leaseState).toBe("active");

                    await cat2.completeManagedToolCall({
                        sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent",
                        callId: cNew, status: "completed", jobTreeState: "exited", outcome: { ok: true },
                    });
                    expect(await cat1.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);
                }
            }

            // (b) The end of a cut write vs sibling completion behind forced sandbox-lock barrier (3 rounds)
            {
                const { sandbox, workspace, sessions, checkoutRef } = await seedShared(cat1);
                const [sA] = sessions;
                const intent = await cat1.beginToolsSandboxAcquire({
                    sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "agent", ownerId: "w-2c-b",
                });
                const ctx = { catalogDigest: CATALOG.digest, workspaceRevision: workspace.revision, checkoutRefs: [checkoutRef], effectiveGrantsHash: null };
                for (let round = 0; round < 3; round++) {
                    const cCut = `c-cut-${round}`;
                    const cSib = `c-sib-${round}`;
                    await cat1.recordManagedToolCallAndReserveWriters({
                        sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: cCut,
                        sessionId: sA.sessionId, turnId: `tb${round}`, sourceCallId: cCut, toolName: "bash", executionClass: "write",
                        inputHash: hashInput({ cCut }), argumentsCanonical: canonicalizeJsonRfc8785({ cCut }),
                        pinnedContext: ctx, pinnedContextDigest: computePinnedContextDigest(ctx),
                        allocationId: intent.binding.allocationId, startId: "st-b", leaseEpoch: intent.member.leaseEpoch,
                        checkoutRefs: [checkoutRef], holderId: "w-2c-b",
                    });
                    await cat1.recordManagedToolCallAndReserveWriters({
                        sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: cSib,
                        sessionId: sA.sessionId, turnId: `tb${round}`, sourceCallId: cSib, toolName: "bash", executionClass: "write",
                        inputHash: hashInput({ cSib }), argumentsCanonical: canonicalizeJsonRfc8785({ cSib }),
                        pinnedContext: ctx, pinnedContextDigest: computePinnedContextDigest(ctx),
                        allocationId: intent.binding.allocationId, startId: "st-b", leaseEpoch: intent.member.leaseEpoch,
                        checkoutRefs: [checkoutRef], holderId: "w-2c-b",
                    });
                    // Both the end of the cut write (cat1) AND sibling completion (cat2) block on tools_sandboxes FOR UPDATE, then race simultaneously!
                    await runBehindSandboxLockBarrier(sandbox.sandboxId, [
                        {
                            name: "completeManagedToolCall(cut)",
                            run: () => cat1.completeManagedToolCall({
                                sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent",
                                callId: cCut, status: "failed", jobTreeState: "exited", outcome: { error: CALL_WAS_CUT },
                            }),
                        },
                        {
                            name: "completeManagedToolCall(sibling)",
                            run: () => cat2.completeManagedToolCall({
                                sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent",
                                callId: cSib, status: "completed", jobTreeState: "exited", outcome: { ok: true },
                            }),
                        },
                    ]);
                    // Nothing of cCut and cSib runs any more -> row MUST be gone!
                    expect(await cat1.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);
                }
            }

            // (c) job_running -> active derived transition behind forced sandbox-lock barrier (two connections racing exit vs reuse)
            {
                const { sandbox, workspace, sessions, checkoutRef } = await seedShared(cat1);
                const [sA] = sessions;
                const intent = await cat1.beginToolsSandboxAcquire({
                    sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "agent", ownerId: "w-2c-c",
                });
                const ctx = { catalogDigest: CATALOG.digest, workspaceRevision: workspace.revision, checkoutRefs: [checkoutRef], effectiveGrantsHash: null };
                await cat1.recordManagedToolCallAndReserveWriters({
                    sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-bg-jra",
                    sessionId: sA.sessionId, turnId: "t1", sourceCallId: "s1", toolName: "bash", executionClass: "write",
                    inputHash: hashInput({ bg: 1 }), argumentsCanonical: canonicalizeJsonRfc8785({ bg: 1 }),
                    pinnedContext: ctx, pinnedContextDigest: computePinnedContextDigest(ctx),
                    allocationId: intent.binding.allocationId, startId: "st-c", leaseEpoch: intent.member.leaseEpoch,
                    checkoutRefs: [checkoutRef], holderId: "w-2c-c",
                });
                await cat1.completeManagedToolCall({
                    sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent",
                    callId: "c-bg-jra", status: "completed", jobTreeState: "running", outcome: { ok: true },
                });
                expect((await cat1.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] }))[0]?.leaseState).toBe("job_running");

                // Race c-bg-jra job-tree exit (cat1) against c-act-jra reuse admission (cat2) behind sandbox-lock barrier!
                await runBehindSandboxLockBarrier(sandbox.sandboxId, [
                    {
                        name: "updateManagedToolCallJobTreeState(exited)",
                        run: () => cat1.updateManagedToolCallJobTreeState(
                            { sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-bg-jra" },
                            "exited",
                        ),
                    },
                    {
                        name: "recordManagedToolCallAndReserveWriters(sibling)",
                        run: () => cat2.recordManagedToolCallAndReserveWriters({
                            sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-act-jra",
                            sessionId: sA.sessionId, turnId: "t2", sourceCallId: "s2", toolName: "bash", executionClass: "write",
                            inputHash: hashInput({ act: 1 }), argumentsCanonical: canonicalizeJsonRfc8785({ act: 1 }),
                            pinnedContext: ctx, pinnedContextDigest: computePinnedContextDigest(ctx),
                            allocationId: intent.binding.allocationId, startId: "st-c", leaseEpoch: intent.member.leaseEpoch,
                            checkoutRefs: [checkoutRef], holderId: "w-2c-c",
                        }),
                    },
                ]);
                // Regardless of serialization order (exit then fresh insert, OR reuse then exit settling job_running->active),
                // c-act-jra is pending and c-bg-jra exited -> row MUST exist with state 'active'!
                const mid = await cat1.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] });
                expect(mid.length).toBe(1);
                expect(mid[0].leaseState, "derived transition job_running -> active must hold while sibling write is pending").toBe("active");

                // Now c-act-jra completes exited -> row deleted!
                await cat2.completeManagedToolCall({
                    sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent",
                    callId: "c-act-jra", status: "completed", jobTreeState: "exited", outcome: { ok: true },
                });
                expect(await cat1.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);
            }
        } finally {
            await cat1.close?.();
            await cat2.close?.();
        }
    });

    it("CS2-M1 (PG16 + in-memory): completed write with job_tree_state='unknown' keeps checkout C locked after ALLOCATION_LOST, until its end is proven; then member B writes", { timeout: TIMEOUT }, async () => {
        // 1. Real PostgreSQL 16 proof
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const { sandbox, workspace, sessions, checkoutRef } = await seedShared(catalog, { memberCount: 2 });
            const [sA, sB] = sessions;
            const prov = makeProvider({
                async invokeHandler(call) {
                    if (call.callId === "c-bg-unknown-cs2m1") {
                        // Provider returns completed with jobTreeState='unknown' (e.g. indeterminate daemon exit).
                        return { callId: call.callId, ref: call.ref, result: { shellId: "sh-u1" }, exitCode: 0, jobTreeState: "unknown" };
                    }
                    return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
                },
            });
            const reg = new ToolsSandboxProviderRegistry();
            reg.register(prov);
            const disp = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "w-cs2m1",
            });

            // Member A runs background write on checkout C -> completes, then a cancel/stop lookup leaves job_tree_state = 'unknown', holding C in 'job_running'.
            await disp.invoke({
                sessionId: sA.sessionId, role: "agent", callId: "c-bg-unknown-cs2m1", turnId: "t1", sourceCallId: "s1",
                name: "bash", arguments: { command: "nohup sleep 60 &" }, executionClass: "write", catalog: CATALOG, workspace,
            });
            await catalog.updateManagedToolCallJobTreeState(
                { sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-bg-unknown-cs2m1" },
                "unknown",
            );
            const beforeLossLease = await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] });
            expect(beforeLossLease.length).toBe(1);
            expect(beforeLossLease[0].leaseState).toBe("job_running");
            const sbLive = await catalog.getToolsSandbox(sandbox.sandboxId);
            const alloc1 = sbLive.allocationId;
            expect(alloc1).toBeTruthy();

            // Allocation A1 is confirmed lost!
            await catalog.reportToolsSandboxAllocationLost({
                sandboxId: sandbox.sandboxId,
                allocationId: alloc1,
                errorCode: "ALLOCATION_LOST",
            });

            // Lost is not gone: the pod stops, and the row and its lock stay until the release is confirmed.
            const stateNow = async () => {
                const { status, jobTreeState } = await catalog.getManagedToolCall({ sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-bg-unknown-cs2m1" });
                return [(await catalog.getToolsSandbox(sandbox.sandboxId)).computeState, status, jobTreeState, ...await locksOf(catalog, checkoutRef)];
            };
            expect(await stateNow()).toEqual(["stopping", "completed", "unknown", "c-bg-unknown-cs2m1 job_running"]);
            await new ToolsSandboxCleanupProcessor({ catalog, getProvider: () => prov, listLocalProviderIds: () => [prov.id] }).drain();
            expect(await stateNow()).toEqual(["stopped", "completed", "exited"]);
            expect(await catalog.listRunningManagedJobCalls({ sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent" })).toEqual([]);

            // Member B writes in the new pod.
            expect((await disp.invoke({
                sessionId: sB.sessionId, role: "agent", callId: "c-b-after-loss", turnId: "t2", sourceCallId: "s2",
                name: "bash", arguments: { command: "echo b" }, executionClass: "write", catalog: CATALOG, workspace,
            })).exitCode).toBe(0);
        } finally {
            await catalog.close?.();
        }

        // 2. In-memory store parity proof
        {
            const { authority: authMem, journal: jMem, writerLeases: lMem } = createInMemoryToolsSandboxStores();
            const wsMem = makeWorkspace("chk-cs2m1-mem");
            authMem.registerSharedSandbox({
                sandboxId: "sb-cs2m1-mem", ownerId: "dev:alice", providerId: "fake-d2",
                profileId: "proc-runtime24", profileRevision: "r1",
                workspaceRef: wsMem.workspaceRef, workspaceRevision: wsMem.revision,
            });
            authMem.bindSession({ sessionId: "sA", lifetimeId: "lA", kind: "shared", sandboxId: "sb-cs2m1-mem" });
            authMem.bindSession({ sessionId: "sB", lifetimeId: "lB", kind: "shared", sandboxId: "sb-cs2m1-mem" });

            const provMem = makeProvider({
                async invokeHandler(call) {
                    if (call.callId === "c-bg-unknown-mem") {
                        return { callId: call.callId, ref: call.ref, result: {}, exitCode: 0, jobTreeState: "unknown" };
                    }
                    return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
                },
            });
            const regMem = new ToolsSandboxProviderRegistry();
            regMem.register(provMem);
            const dispMem = new ToolsSandboxDispatcher({
                providers: regMem.asReadOnlyView(),
                authority: authMem,
                journal: jMem,
                writerLeases: lMem,
                ownerId: "w-cs2m1-mem",
            });

            await dispMem.invoke({
                sessionId: "sA", role: "agent", callId: "c-bg-unknown-mem", turnId: "t1", sourceCallId: "s1",
                name: "bash", arguments: { command: "bg" }, executionClass: "write", catalog: CATALOG, workspace: wsMem,
            });
            await jMem.updateJobTreeState(
                { sandboxId: "sb-cs2m1-mem", lifetimeId: "lA", role: "agent", callId: "c-bg-unknown-mem" },
                "unknown",
            );
            const sbMem = await authMem.getToolsSandbox("sb-cs2m1-mem");
            await authMem.reportToolsSandboxAllocationLost({
                sandboxId: "sb-cs2m1-mem",
                allocationId: sbMem.allocationId,
                errorCode: "ALLOCATION_LOST",
            });

            const recMem = await jMem.getCall({
                sandboxId: "sb-cs2m1-mem", lifetimeId: "lA", role: "agent", callId: "c-bg-unknown-mem",
            });
            expect([recMem.status, recMem.jobTreeState, (await lMem.list(["chk-cs2m1-mem"]))[0]?.state]).toEqual(["completed", "unknown", "job_running"]);

            // Its proven end frees the checkout.
            await jMem.updateJobTreeState({ sandboxId: "sb-cs2m1-mem", lifetimeId: "lA", role: "agent", callId: "c-bg-unknown-mem" }, "exited");
            await lMem.settleMemberLeases({ checkoutRefs: null, sandboxId: "sb-cs2m1-mem", sessionId: "sA", lifetimeId: "lA", role: "agent" });
            expect(await lMem.list(["chk-cs2m1-mem"])).toEqual([]);
            expect(await jMem.listRunningJobCalls({ sandboxId: "sb-cs2m1-mem", lifetimeId: "lA", role: "agent" })).toEqual([]);
        }
    });
});
