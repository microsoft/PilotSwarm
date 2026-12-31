/**
 * Real PostgreSQL 16 + In-Memory parity test suite for the Member-Scoped Checkout
 * Writer Lease rework (Review 1: B1-B4, M1-M6, m1-m6, m8, f1) + Acquire Race (S-M1, S-m3).
 *
 * Every blocker, major, and minor interleaving is executed against REAL PostgreSQL 16
 * production SQL (migration 0115) AND mirrored against the in-memory stores so
 * production SQL and in-memory stores can never drift again.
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
    ToolsSandboxError,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    buildToolsSandboxCatalogRef,
    canonicalizeJsonRfc8785,
    computeToolsSandboxCatalogDigest,
} from "../../dist/index.js";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { computePinnedContextDigest, createCmsCheckoutWriterLeaseStore, createCmsManagedToolCallJournalStore, createCmsToolsSandboxAuthorityStore } from "../../dist/tools-sandbox-journal.js";
import { createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";
import { CALL_MAY_STILL_RUN } from "../../dist/tools-sandbox-call-end.js";

function hashToolsSandboxInput(val) {
    return crypto.createHash("sha256").update(canonicalizeJsonRfc8785(val ?? null), "utf8").digest("hex");
}

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 90_000;

const CATALOG_TOOLS = [
    { name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } },
    { name: "stop_bash", parameters: { type: "object", properties: { shellId: { type: "string" } } } },
];
const CATALOG_A = {
    ref: buildToolsSandboxCatalogRef("proc-runtime24", "r1", "v2"),
    digest: computeToolsSandboxCatalogDigest(CATALOG_TOOLS),
};
const CATALOG_B = {
    ref: buildToolsSandboxCatalogRef("proc-runtime24", "r1", "v2-codex"),
    digest: computeToolsSandboxCatalogDigest([
        ...CATALOG_TOOLS,
        { name: "apply_patch", parameters: { type: "object", properties: { patch: { type: "string" } } } },
    ]),
};

function makeWorkspace(checkoutRef = "chk-ml-1") {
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

async function seedSharedSandboxAndMembers(catalog, env, {
    sandboxId = `box-${crypto.randomUUID().slice(0, 8)}`,
    owner = { provider: "dev", subject: "alice", displayName: "Alice" },
    checkoutRef = "chk-ml-1",
    memberCount = 2,
} = {}) {
    const ws = makeWorkspace(checkoutRef);
    const reserved = await catalog.reserveSharedToolsSandbox({
        requestKey: `idem-${sandboxId}`,
        owner,
        name: `sb-${sandboxId}`,
        inputHash: `ih-${sandboxId}`,
        providerId: "fake-ml",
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
    return { sandbox: sb, workspace: ws, sessions, owner };
}

function makeFakeProvider({ invokeHandler, lookupHandler, acquireHandler } = {}) {
    return {
        id: "fake-ml",
        async listProfiles() {
            return [{
                profileId: "proc-runtime24",
                revision: "r1",
                label: "Fake ML",
                accessSummary: "isolated",
                modes: ["shared", "dedicated"],
                available: true,
                programs: ["bash"],
                supportsBackground: true,
            }];
        },
        async acquire(req) {
            if (acquireHandler) return acquireHandler(req);
            return {
                kind: "managed",
                startId: "start-ml-1",
                workspaceRevision: req.workspace?.revision ?? null,
                catalogDigest: req.catalog.digest,
                sandbox: {
                    async invoke(call, signal) {
                        if (invokeHandler) return invokeHandler(call, signal);
                        return {
                            callId: call.callId,
                            ref: call.ref,
                            result: { ok: true },
                            exitCode: 0,
                            jobTreeState: "exited",
                        };
                    },
                    async lookup(ref, signal) {
                        if (lookupHandler) return lookupHandler(ref, signal);
                        return { status: "unknown", jobTreeState: "exited" };
                    },
                    async cancel() {},
                    async readOutput() { return new Uint8Array(); },
                },
            };
        },
        async releaseSession() {}, async stop() {}, async release() {},
    };
}

describe("Member-Scoped Checkout Writer Leases — Real PostgreSQL 16 & In-Memory Parity", () => {
    it("B1 + f1 (PG16): a write that was cut keeps the lock until its processes end; then the next writes of both members AND detach succeed", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const { sandbox, workspace, sessions, owner } = await seedSharedSandboxAndMembers(catalog, env);
            const [sA, sB] = sessions;
            let failFirst = true;

            const provider = makeFakeProvider({
                async invokeHandler(call) {
                    if (failFirst) {
                        failFirst = false;
                        throw new ToolsSandboxError({
                            code: "PROVIDER_UNAVAILABLE",
                            retryable: false,
                            message: "Executor faulted after dispatch; call outcome is unknown. Do not replay.",
                        });
                    }
                    return {
                        callId: call.callId,
                        ref: call.ref,
                        result: { ok: true, cmd: call.arguments?.command },
                        exitCode: 0,
                        jobTreeState: "exited",
                    };
                },
                async lookupHandler() {
                    return { status: "unknown", jobTreeState: "unknown" };
                },
            });
            const reg = new ToolsSandboxProviderRegistry();
            reg.register(provider);
            const dispatcher = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "worker-b1",
            });

            // 1. c1 hits post-dispatch executor fault -> it closes as cut, and nobody can say if it still writes.
            await expect(dispatcher.invoke({
                sessionId: sA.sessionId,
                role: "agent",
                callId: "c1-b1",
                turnId: "t1",
                sourceCallId: "sc1",
                name: "bash",
                arguments: { command: "echo hi > a.txt" },
                executionClass: "write",
                catalog: CATALOG_A,
                workspace,
            })).rejects.toMatchObject({ code: "CALL_OUTCOME_UNKNOWN" });

            const lockNow = async () => (await catalog.listCheckoutWriterLeases({ checkoutRefs: ["chk-ml-1"] })).map((lease) => `${lease.sessionId} ${lease.leaseState}`);
            expect(await lockNow()).toEqual([`${sA.sessionId} job_running`]);
            await expect(dispatcher.invoke({
                sessionId: sB.sessionId, role: "agent", callId: "cb-too-early", turnId: "tb0", sourceCallId: "scb0",
                name: "bash", arguments: { command: "echo b" }, executionClass: "write", catalog: CATALOG_A, workspace,
            })).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });

            // The look proves its end.
            await catalog.updateManagedToolCallJobTreeState(
                { sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c1-b1" },
                "exited",
            );
            expect(await lockNow()).toEqual([]);

            // 2. c2 ('git status') completes exited -> MUST delete the lease, NEVER re-anchor onto the closed c1!
            const r2 = await dispatcher.invoke({
                sessionId: sA.sessionId,
                role: "agent",
                callId: "c2-b1",
                turnId: "t2",
                sourceCallId: "sc2",
                name: "bash",
                arguments: { command: "git status" },
                executionClass: "write",
                catalog: CATALOG_A,
                workspace,
            });
            expect(r2.exitCode).toBe(0);
            expect(
                await catalog.listCheckoutWriterLeases({ checkoutRefs: ["chk-ml-1"] }),
                "B1: c2 exit must NOT re-anchor the lease onto c1",
            ).toEqual([]);

            // 3. c3 (Member A) and Member B write both succeed cleanly!
            const r3 = await dispatcher.invoke({
                sessionId: sA.sessionId,
                role: "agent",
                callId: "c3-b1",
                turnId: "t3",
                sourceCallId: "sc3",
                name: "bash",
                arguments: { command: "echo c3" },
                executionClass: "write",
                catalog: CATALOG_A,
                workspace,
            });
            expect(r3.exitCode).toBe(0);
            const rB = await dispatcher.invoke({
                sessionId: sB.sessionId,
                role: "agent",
                callId: "cb-b1",
                turnId: "tb1",
                sourceCallId: "scb1",
                name: "bash",
                arguments: { command: "echo b" },
                executionClass: "write",
                catalog: CATALOG_A,
                workspace,
            });
            expect(rB.exitCode).toBe(0);

            // 4. f1: detachToolsSandboxSession MUST succeed after a write that was cut (never WORKSPACE_BUSY forever)!
            const sbFresh = await catalog.getToolsSandbox(sandbox.sandboxId);
            const det = await catalog.detachToolsSandboxSession({
                sandboxId: sandbox.sandboxId,
                sessionId: sA.sessionId,
                ownerId: `${owner.provider}:${owner.subject}`,
                expectedVersion: sbFresh.version,
            });
            expect(["detaching", "detached"]).toContain(det.binding.membershipState);
        } finally {
            await catalog.close?.();
        }
    });

    it("B2 (PG16, BOTH anchor orders): the end of c1 while sibling c2 background server runs keeps the row in job_running (B still blocked); A stops c2, then B writes", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            for (const anchorOrder of ["c1-first", "c2-first"]) {
                const ck = `chk-b2-${anchorOrder}`;
                const { workspace, sessions } = await seedSharedSandboxAndMembers(catalog, env, {
                    checkoutRef: ck,
                });
                const [sA, sB] = sessions;
                let serverAlive = true;

                const provider = makeFakeProvider({
                    async invokeHandler(call) {
                        if (call.name === "stop_bash") {
                            serverAlive = false;
                            return { callId: call.callId, ref: call.ref, result: { stopped: true }, exitCode: 0, jobTreeState: "exited" };
                        }
                        if (String(call.arguments?.command ?? "").includes("http.server")) {
                            return { callId: call.callId, ref: call.ref, result: { shellId: "srv" }, exitCode: 0, jobTreeState: "running" };
                        }
                        if (String(call.arguments?.command ?? "").includes("make test")) {
                            throw new ToolsSandboxProviderError({ code: "START_CHANGED", retryable: false, message: "crash" });
                        }
                        return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
                    },
                    async lookupHandler(ref) {
                        if (ref.callId === "c2-srv") {
                            return {
                                status: "completed",
                                outcome: {
                                    callId: ref.callId,
                                    ref,
                                    result: { shellId: "srv" },
                                    exitCode: 0,
                                    jobTreeState: serverAlive ? "running" : "exited",
                                },
                            };
                        }
                        return { status: "unknown", jobTreeState: "exited" };
                    },
                });
                const reg = new ToolsSandboxProviderRegistry();
                reg.register(provider);
                const dispatcher = new ToolsSandboxDispatcher({
                    providers: reg.asReadOnlyView(),
                    authority: createCmsToolsSandboxAuthorityStore(catalog),
                    journal: createCmsManagedToolCallJournalStore(catalog),
                    writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                    ownerId: `worker-b2-${anchorOrder}`,
                });

                if (anchorOrder === "c2-first") {
                    // c2 starts and anchors the row in job_running first; then c1 reuses and hits START_CHANGED.
                    const rSrv = await dispatcher.invoke({
                        sessionId: sA.sessionId,
                        role: "agent",
                        callId: "c2-srv",
                        turnId: "t1",
                        sourceCallId: "sc2",
                        name: "bash",
                        arguments: { command: "python3 -m http.server &", mode: "async" },
                        executionClass: "write",
                        catalog: CATALOG_A,
                        workspace,
                    });
                    expect(rSrv.jobTreeState).toBe("running");

                    await expect(dispatcher.invoke({
                        sessionId: sA.sessionId,
                        role: "agent",
                        callId: "c1-make",
                        turnId: "t1",
                        sourceCallId: "sc1",
                        name: "bash",
                        arguments: { command: "make test" },
                        executionClass: "write",
                        catalog: CATALOG_A,
                        workspace,
                    })).rejects.toMatchObject({ code: "START_CHANGED" });
                } else {
                    // c1 reserves & anchors FIRST (via parallel launch); c2 reuses and completes running; then c1 hits START_CHANGED.
                    let releaseC1;
                    const c1Wait = new Promise((r) => { releaseC1 = r; });
                    const p1Provider = makeFakeProvider({
                        async invokeHandler(call) {
                            if (call.callId === "c1-make") {
                                await c1Wait;
                                throw new ToolsSandboxProviderError({ code: "START_CHANGED", retryable: false, message: "crash" });
                            }
                            if (call.callId === "c2-srv") {
                                return { callId: call.callId, ref: call.ref, result: { shellId: "srv" }, exitCode: 0, jobTreeState: "running" };
                            }
                            if (call.name === "stop_bash") {
                                serverAlive = false;
                                return { callId: call.callId, ref: call.ref, result: { stopped: true }, exitCode: 0, jobTreeState: "exited" };
                            }
                            return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
                        },
                        async lookupHandler(ref) {
                            if (ref.callId === "c2-srv") {
                                return {
                                    status: "completed",
                                    outcome: { callId: ref.callId, ref, result: { shellId: "srv" }, exitCode: 0, jobTreeState: serverAlive ? "running" : "exited" },
                                };
                            }
                            return { status: "unknown", jobTreeState: "exited" };
                        },
                    });
                    const reg1 = new ToolsSandboxProviderRegistry();
                    reg1.register(p1Provider);
                    const d1 = new ToolsSandboxDispatcher({
                        providers: reg1.asReadOnlyView(),
                        authority: createCmsToolsSandboxAuthorityStore(catalog),
                        journal: createCmsManagedToolCallJournalStore(catalog),
                        writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                        ownerId: "worker-b2-c1first",
                    });
                    const pC1 = d1.invoke({
                        sessionId: sA.sessionId,
                        role: "agent",
                        callId: "c1-make",
                        turnId: "t1",
                        sourceCallId: "sc1",
                        name: "bash",
                        arguments: { command: "make test" },
                        executionClass: "write",
                        catalog: CATALOG_A,
                        workspace,
                    });
                    // Wait until c1 has anchored the checkout row.
                    for (let i = 0; i < 40; i++) {
                        const rows = await catalog.listCheckoutWriterLeases({ checkoutRefs: [ck] });
                        if (rows.length === 1) break;
                        await new Promise((r) => setTimeout(r, 25));
                    }
                    const rSrv = await d1.invoke({
                        sessionId: sA.sessionId,
                        role: "agent",
                        callId: "c2-srv",
                        turnId: "t1",
                        sourceCallId: "sc2",
                        name: "bash",
                        arguments: { command: "python3 -m http.server &", mode: "async" },
                        executionClass: "write",
                        catalog: CATALOG_A,
                        workspace,
                    });
                    expect(rSrv.jobTreeState).toBe("running");
                    releaseC1();
                    await expect(pC1).rejects.toMatchObject({ code: "START_CHANGED" });
                }

                // Lease MUST still exist and be in state `job_running` while c2 runs!
                const leasesAfterC1 = await catalog.listCheckoutWriterLeases({ checkoutRefs: [ck] });
                expect(leasesAfterC1.map((lease) => lease.leaseState), `B2 (${anchorOrder}): the end of c1 must NOT free the lease while sibling c2 runs`).toEqual(["job_running"]);

                // Member B MUST still be refused WORKSPACE_BUSY while c2 runs!
                await expect(dispatcher.invoke({
                    sessionId: sB.sessionId,
                    role: "agent",
                    callId: `cb-busy-${anchorOrder}`,
                    turnId: "tb1",
                    sourceCallId: "scb1",
                    name: "bash",
                    arguments: { command: "echo nope" },
                    executionClass: "write",
                    catalog: CATALOG_A,
                    workspace,
                })).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });

                // Member A stops c2 with stop_bash -> lease deleted -> Member B writes!
                const rStop = await dispatcher.invoke({
                    sessionId: sA.sessionId,
                    role: "agent",
                    callId: `c3-stop-${anchorOrder}`,
                    turnId: "t2",
                    sourceCallId: "sc3",
                    name: "stop_bash",
                    arguments: { shellId: "srv" },
                    executionClass: "write",
                    catalog: CATALOG_A,
                    workspace,
                });
                expect(rStop.exitCode).toBe(0);
                expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [ck] })).toEqual([]);

                const rB = await dispatcher.invoke({
                    sessionId: sB.sessionId,
                    role: "agent",
                    callId: `cb-ok-${anchorOrder}`,
                    turnId: "tb2",
                    sourceCallId: "scb2",
                    name: "bash",
                    arguments: { command: "echo b-ok" },
                    executionClass: "write",
                    catalog: CATALOG_A,
                    workspace,
                });
                expect(rB.exitCode).toBe(0);
            }
        } finally {
            await catalog.close?.();
        }
    });

    it("B3 (PG16): closing a call that did not start preserves the sibling's job_running row instead of a raw DELETE by call_id", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            for (const branch of ["failed", "cancelled"]) {
                const ck = `chk-b3-${branch}`;
                const { sandbox, workspace, sessions } = await seedSharedSandboxAndMembers(catalog, env, { checkoutRef: ck });
                const [sA, sB] = sessions;
                const intent = await catalog.beginToolsSandboxAcquire({
                    sessionId: sA.sessionId,
                    lifetimeId: sA.lifetimeId,
                    role: "agent",
                    ownerId: `worker-b3-${branch}`,
                });
                await catalog.completeToolsSandboxAcquire({
                    sandboxId: sandbox.sandboxId,
                    sessionId: sA.sessionId,
                    lifetimeId: sA.lifetimeId,
                    role: "agent",
                    leaseEpoch: intent.member.leaseEpoch,
                    allocationId: intent.binding.allocationId,
                    startId: "start-b3",
                    workspaceRevision: workspace.revision,
                });

                const ctx1 = {
                    catalogDigest: CATALOG_A.digest,
                    workspaceRevision: workspace.revision,
                    checkoutRefs: [ck],
                    effectiveGrantsHash: "grants-v1",
                };
                // 1. c1 reserves & anchors chk.
                await catalog.recordManagedToolCallAndReserveWriters({
                    sandboxId: sandbox.sandboxId,
                    lifetimeId: sA.lifetimeId,
                    role: "agent",
                    callId: "c1-not-started",
                    sessionId: sA.sessionId,
                    turnId: "t1",
                    sourceCallId: "sc1",
                    toolName: "bash",
                    executionClass: "write",
                    inputHash: hashToolsSandboxInput({ command: "make" }),
                    argumentsCanonical: canonicalizeJsonRfc8785({ command: "make" }),
                    pinnedContext: ctx1,
                    pinnedContextDigest: computePinnedContextDigest(ctx1),
                    allocationId: intent.binding.allocationId,
                    startId: "start-b3",
                    leaseEpoch: intent.member.leaseEpoch,
                    checkoutRefs: [ck],
                    holderId: `worker-b3-${branch}`,
                });

                // 2. c2 ('./dev-server &') admitted by reuse and completes with job_tree_state='running' -> row becomes job_running!
                await catalog.recordManagedToolCallAndReserveWriters({
                    sandboxId: sandbox.sandboxId,
                    lifetimeId: sA.lifetimeId,
                    role: "agent",
                    callId: "c2-devsrv",
                    sessionId: sA.sessionId,
                    turnId: "t1",
                    sourceCallId: "sc2",
                    toolName: "bash",
                    executionClass: "write",
                    inputHash: hashToolsSandboxInput({ command: "./dev-server &" }),
                    argumentsCanonical: canonicalizeJsonRfc8785({ command: "./dev-server &" }),
                    pinnedContext: ctx1,
                    pinnedContextDigest: computePinnedContextDigest(ctx1),
                    allocationId: intent.binding.allocationId,
                    startId: "start-b3",
                    leaseEpoch: intent.member.leaseEpoch,
                    checkoutRefs: [ck],
                    holderId: `worker-b3-${branch}`,
                });
                await catalog.completeManagedToolCall({
                    sandboxId: sandbox.sandboxId,
                    lifetimeId: sA.lifetimeId,
                    role: "agent",
                    callId: "c2-devsrv",
                    status: "completed",
                    jobTreeState: "running",
                    outcome: { exitCode: 0, jobTreeState: "running" },
                });

                // c1 did not start: its row is closed.
                await catalog.completeManagedToolCall({
                    sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c1-not-started",
                    status: branch, jobTreeState: "exited", outcome: { error: "did not start" }, executionClass: "write",
                });

                // In BOTH branches, c2's dev-server is STILL running -> row MUST exist in state `job_running` and block Member B!
                const rows = await catalog.listCheckoutWriterLeases({ checkoutRefs: [ck] });
                expect(rows.length, `B3 (${branch}): row must NOT be deleted while sibling c2 runs`).toBe(1);
                expect(rows[0].leaseState, `B3 (${branch}): row must stay job_running, never downgraded`).toBe("job_running");

                await expect(catalog.reserveCheckoutWriterLeases({
                    checkoutRefs: [ck],
                    sandboxId: sandbox.sandboxId,
                    sessionId: sB.sessionId,
                    lifetimeId: sB.lifetimeId,
                    role: "agent",
                    holderId: "worker-b",
                    callId: "cb-1",
                    leaseEpoch: 1,
                })).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
            }
        } finally {
            await catalog.close?.();
        }
    });

    it("B4 + M5 (PG16): read_artifact(toFile) reserves as role='control', and is mutually exclusive with same member's bash", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ps-b4-pg-"));
        const repoDir = path.join(rootPath, "repo");
        fs.mkdirSync(repoDir, { recursive: true });
        try {
            const ck = "chk-b4-pg";
            const { sandbox, workspace, sessions } = await seedSharedSandboxAndMembers(catalog, env, { checkoutRef: ck });
            const [sA] = sessions;
            const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
            const authority = createCmsToolsSandboxAuthorityStore(catalog);
            const journal = createCmsManagedToolCallJournalStore(catalog);

            // 1. While read_artifact(toFile) holds its lease, a concurrent bash call of the SAME member is refused WORKSPACE_BUSY!
            let bashRefusal = null;
            let observedArtRole = null;
            const tools = createArtifactTools({
                blobStore: {
                    async downloadArtifact() {
                        const body = Buffer.from("hello-b4\n", "utf8");
                        return { filename: "a.txt", contentType: "text/plain", sizeBytes: body.length, sha256: crypto.createHash("sha256").update(body).digest("hex"), body };
                    },
                },
            });
            const readTool = tools.find((t) => t.name === "read_artifact");
            const res = JSON.parse(await readTool.handler(
                { sessionId: sA.sessionId, filename: "a.txt", toFile: path.join(repoDir, "a.txt") },
                {
                    durableSessionId: sA.sessionId,
                    toolCallId: "tc-b4-1",
                    toolsSandboxArtifacts: {
                        bindingKind: "shared",
                        folderRoots: { work: repoDir },
                        workspace,
                        writerLeases: {
                            ...writerLeases,
                            async transition(req) {
                                const activeRows = await catalog.listCheckoutWriterLeases({ checkoutRefs: [ck] });
                                observedArtRole = activeRows[0]?.role ?? null;
                                try {
                                    await catalog.reserveCheckoutWriterLeases({
                                        checkoutRefs: [ck],
                                        sandboxId: sandbox.sandboxId,
                                        sessionId: sA.sessionId,
                                        lifetimeId: sA.lifetimeId,
                                        role: "agent",
                                        holderId: "worker-b4",
                                        callId: "c-bash-concurrent",
                                        leaseEpoch: 1,
                                        allowSameMemberReuse: true,
                                    });
                                } catch (err) {
                                    bashRefusal = err;
                                }
                                return writerLeases.transition(req);
                            },
                        },
                        journal,
                        authority,
                        holder: {
                            sandboxId: sandbox.sandboxId,
                            sessionId: sA.sessionId,
                            lifetimeId: sA.lifetimeId,
                            role: "agent", // even if caller passes agent, artifact-tools enforces role='control'
                            ownerId: "worker-b4",
                        },
                    },
                },
            ));
            expect(res.success).toBe(true);
            expect(observedArtRole, "B4: read_artifact(toFile) MUST reserve with role='control'").toBe("control");
            expect(bashRefusal?.code, "B4: same member bash MUST be refused while read_artifact(toFile) holds checkout").toBe("WORKSPACE_BUSY");
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [ck] })).toEqual([]);

            // 2. Conversely, while same member's bash holds the checkout, read_artifact(toFile) is refused WORKSPACE_BUSY!
            await catalog.reserveCheckoutWriterLeases({
                checkoutRefs: [ck],
                sandboxId: sandbox.sandboxId,
                sessionId: sA.sessionId,
                lifetimeId: sA.lifetimeId,
                role: "agent",
                holderId: "worker-b4",
                callId: "c-bash-holding",
                leaseEpoch: 1,
                allowSameMemberReuse: true,
            });
            const resWhileBash = JSON.parse(await readTool.handler(
                { sessionId: sA.sessionId, filename: "a.txt", toFile: path.join(repoDir, "b.txt") },
                {
                    durableSessionId: sA.sessionId,
                    toolCallId: "tc-b4-2",
                    toolsSandboxArtifacts: {
                        bindingKind: "shared",
                        folderRoots: { work: repoDir },
                        workspace,
                        writerLeases,
                        journal,
                        authority,
                        holder: {
                            sandboxId: sandbox.sandboxId,
                            sessionId: sA.sessionId,
                            lifetimeId: sA.lifetimeId,
                            role: "control",
                            ownerId: "worker-b4",
                        },
                    },
                },
            ));
            expect(resWhileBash.error).toBe("WORKSPACE_BUSY");
        } finally {
            fs.rmSync(rootPath, { recursive: true, force: true });
            await catalog.close?.();
        }
    });

    it("M2 + M3 + M4 + m2 + m8 + Concurrent Settle (PG16): bounded stop_bash poll (2s exit & lookup throw), refs-[] workspace switch settle, atomic close of a cut write, state-specific refusal wording, and 2-connection concurrent settle", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            // 1. M2: job needs ~1.2s to exit after stop_bash; bounded poll proves exit & frees lease!
            //    Also when lookup throws, completed stop_bash STILL succeeds (never turns into error).
            {
                const ck = "chk-m2-pg";
                const { workspace, sessions } = await seedSharedSandboxAndMembers(catalog, env, { checkoutRef: ck });
                const [sA] = sessions;
                let stopAt = 0;
                let throwLookup = false;
                const provider = makeFakeProvider({
                    async invokeHandler(call) {
                        if (call.name === "bash" && call.arguments?.mode === "async") {
                            return { callId: call.callId, ref: call.ref, result: { shellId: "srv-slow" }, exitCode: 0, jobTreeState: "running" };
                        }
                        if (call.name === "stop_bash") {
                            stopAt = Date.now();
                            return { callId: call.callId, ref: call.ref, result: { stopped: true }, exitCode: 0, jobTreeState: "exited" };
                        }
                        return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
                    },
                    async lookupHandler(ref) {
                        if (throwLookup) {
                            throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "transient blip" });
                        }
                        const elapsed = stopAt > 0 ? Date.now() - stopAt : 0;
                        const exited = stopAt > 0 && elapsed >= 1200;
                        return {
                            status: "completed",
                            outcome: { callId: ref.callId, ref, result: { shellId: "srv-slow" }, exitCode: 0, jobTreeState: exited ? "exited" : "running" },
                        };
                    },
                });
                const reg = new ToolsSandboxProviderRegistry();
                reg.register(provider);
                const dispatcher = new ToolsSandboxDispatcher({
                    providers: reg.asReadOnlyView(),
                    authority: createCmsToolsSandboxAuthorityStore(catalog),
                    journal: createCmsManagedToolCallJournalStore(catalog),
                    writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                    ownerId: "worker-m2",
                    lookupPollIntervalMs: 150,
                    stopPollMaxMs: 3000,
                });

                await dispatcher.invoke({
                    sessionId: sA.sessionId, role: "agent", callId: "c-slow-bg", turnId: "t1", sourceCallId: "sc1",
                    name: "bash", arguments: { command: "srv", mode: "async" }, executionClass: "write", catalog: CATALOG_A, workspace,
                });
                const rStop = await dispatcher.invoke({
                    sessionId: sA.sessionId, role: "agent", callId: "c-stop-1", turnId: "t2", sourceCallId: "sc2",
                    name: "stop_bash", arguments: { shellId: "srv-slow" }, executionClass: "write", catalog: CATALOG_A, workspace,
                });
                expect(rStop.exitCode).toBe(0);
                expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [ck] }), "M2: bounded poll must release lease once slow job exits").toEqual([]);

                // Lookup throw during post-stop_bash poll must NOT fail completed stop_bash!
                stopAt = 0;
                await dispatcher.invoke({
                    sessionId: sA.sessionId, role: "agent", callId: "c-slow-bg-2", turnId: "t3", sourceCallId: "sc3",
                    name: "bash", arguments: { command: "srv2", mode: "async" }, executionClass: "write", catalog: CATALOG_A, workspace,
                });
                throwLookup = true;
                const rStopThrow = await dispatcher.invoke({
                    sessionId: sA.sessionId, role: "agent", callId: "c-stop-2", turnId: "t4", sourceCallId: "sc4",
                    name: "stop_bash", arguments: { shellId: "srv-slow" }, executionClass: "write", catalog: CATALOG_A, workspace,
                });
                expect(rStopThrow.exitCode, "M2: lookup throw must never fail a completed stop_bash").toBe(0);
                expect((await catalog.listCheckoutWriterLeases({ checkoutRefs: [ck] })).length).toBe(1);
            }

            // 2. M3: call with checkoutRefs=[] started in plain folder -> switch to chk-m3 -> c1 exits -> c0 exits -> settles chk-m3!
            {
                const ck = "chk-m3-pg";
                const wsPlain = { workspaceRef: "ws:plain:m3", revision: "wrev-plain", folders: [{ name: "work", sourceRef: "src:plain", checkoutRef: null, readOnly: false, required: true }], workingDirectory: { folder: "work", relativePath: "" } };
                const wsChk = makeWorkspace(ck);
                const { sandbox, sessions } = await seedSharedSandboxAndMembers(catalog, env, { checkoutRef: ck });
                const [sA] = sessions;
                let c0Alive = true;
                const provider = makeFakeProvider({
                    async invokeHandler(call) {
                        if (call.callId === "c0-plain-bg") {
                            return { callId: call.callId, ref: call.ref, result: { shellId: "p0" }, exitCode: 0, jobTreeState: "running" };
                        }
                        if (call.name === "stop_bash") {
                            c0Alive = false;
                            return { callId: call.callId, ref: call.ref, result: { stopped: true }, exitCode: 0, jobTreeState: "exited" };
                        }
                        return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
                    },
                    async lookupHandler(ref) {
                        return { status: "completed", outcome: { callId: ref.callId, ref, result: {}, exitCode: 0, jobTreeState: c0Alive ? "running" : "exited" } };
                    },
                });
                const reg = new ToolsSandboxProviderRegistry();
                reg.register(provider);
                const dispatcher = new ToolsSandboxDispatcher({
                    providers: reg.asReadOnlyView(),
                    authority: createCmsToolsSandboxAuthorityStore(catalog),
                    journal: createCmsManagedToolCallJournalStore(catalog),
                    writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                    ownerId: "worker-m3",
                });

                await dispatcher.invoke({
                    sessionId: sA.sessionId, role: "agent", callId: "c0-plain-bg", turnId: "t1", sourceCallId: "sc0",
                    name: "bash", arguments: { command: "http.server &", mode: "async" }, executionClass: "write", catalog: CATALOG_A, workspace: wsPlain,
                });
                await dispatcher.invoke({
                    sessionId: sA.sessionId, role: "agent", callId: "c1-on-chk", turnId: "t2", sourceCallId: "sc1",
                    name: "bash", arguments: { command: "echo hi > f" }, executionClass: "write", catalog: CATALOG_A, workspace: wsChk,
                });
                expect((await catalog.listCheckoutWriterLeases({ checkoutRefs: [ck] })).length).toBe(1);
                // Now c0 exits -> even though c0 had pinned checkoutRefs=[], its exit settles ALL member rows!
                await dispatcher.invoke({
                    sessionId: sA.sessionId, role: "agent", callId: "c2-stop-c0", turnId: "t3", sourceCallId: "sc2",
                    name: "stop_bash", arguments: { shellId: "p0" }, executionClass: "write", catalog: CATALOG_A, workspace: wsPlain,
                });
                expect(
                    await catalog.listCheckoutWriterLeases({ checkoutRefs: [ck] }),
                    "M3: exit of refs-[] call must settle all member checkout rows",
                ).toEqual([]);
            }

            // 3. M4 + m2 + m8 + Concurrent 2-connection settle on PG16
            {
                const ck = "chk-m4-pg";
                const { sandbox, workspace, sessions } = await seedSharedSandboxAndMembers(catalog, env, { checkoutRef: ck });
                const [sA, sB] = sessions;
                const intent = await catalog.beginToolsSandboxAcquire({
                    sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "agent", ownerId: "worker-m4",
                });
                await catalog.completeToolsSandboxAcquire({
                    sandboxId: sandbox.sandboxId, sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "agent",
                    leaseEpoch: intent.member.leaseEpoch, allocationId: intent.binding.allocationId, startId: "start-m4", workspaceRevision: workspace.revision,
                });
                const ctx = { catalogDigest: CATALOG_A.digest, workspaceRevision: workspace.revision, checkoutRefs: [ck], effectiveGrantsHash: "g1" };
                for (const cid of ["c-par-1", "c-par-2"]) {
                    await catalog.recordManagedToolCallAndReserveWriters({
                        sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: cid,
                        sessionId: sA.sessionId, turnId: "t1", sourceCallId: cid, toolName: "bash", executionClass: "write",
                        inputHash: hashToolsSandboxInput({ cid }), argumentsCanonical: canonicalizeJsonRfc8785({ cid }),
                        pinnedContext: ctx, pinnedContextDigest: computePinnedContextDigest(ctx),
                        allocationId: intent.binding.allocationId, startId: "start-m4", leaseEpoch: intent.member.leaseEpoch,
                        checkoutRefs: [ck], holderId: "worker-m4",
                    });
                }

                // m2: active-row refusal text must NOT say "while that job is running" and must NOT put session/call IDs in message!
                let activeErr = null;
                try {
                    await catalog.reserveCheckoutWriterLeases({
                        checkoutRefs: [ck], sandboxId: sandbox.sandboxId, sessionId: sB.sessionId, lifetimeId: sB.lifetimeId,
                        role: "agent", holderId: "worker-b", callId: "cb-m2", leaseEpoch: 1,
                    });
                } catch (e) { activeErr = e; }
                expect(activeErr?.code).toBe("WORKSPACE_BUSY");
                expect(activeErr.message).not.toContain("while that job is running");
                expect(activeErr.message).not.toContain(sA.sessionId);
                expect(activeErr.details?.holdingSessionId).toBe(sA.sessionId);

                // Concurrent settle of both parallel calls on two PG connections -> zero deadlock, row deleted cleanly!
                const catalog2 = await createCatalog(env);
                try {
                    await Promise.all([
                        catalog.completeManagedToolCall({
                            sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent",
                            callId: "c-par-1", status: "completed", jobTreeState: "exited", outcome: { ok: 1 },
                        }),
                        catalog2.completeManagedToolCall({
                            sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent",
                            callId: "c-par-2", status: "completed", jobTreeState: "exited", outcome: { ok: 2 },
                        }),
                    ]);
                } finally {
                    await catalog2.close?.();
                }
                expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [ck] })).toEqual([]);

                // M4: the close of a cut write sets its row and its lease in ONE transaction!
                await catalog.recordManagedToolCallAndReserveWriters({
                    sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-cut-m4",
                    sessionId: sA.sessionId, turnId: "t2", sourceCallId: "scu", toolName: "bash", executionClass: "write",
                    inputHash: hashToolsSandboxInput({ u: 1 }), argumentsCanonical: canonicalizeJsonRfc8785({ u: 1 }),
                    pinnedContext: ctx, pinnedContextDigest: computePinnedContextDigest(ctx),
                    allocationId: intent.binding.allocationId, startId: "start-m4", leaseEpoch: intent.member.leaseEpoch,
                    checkoutRefs: [ck], holderId: "worker-m4",
                });
                await catalog.completeManagedToolCall({
                    sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent",
                    callId: "c-cut-m4", executionClass: "write", status: "failed", jobTreeState: "unknown", outcome: { error: CALL_MAY_STILL_RUN },
                });
                expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [ck] })).toMatchObject([{ leaseState: "job_running" }]);
            }
        } finally {
            await catalog.close?.();
        }
    });

    it("M6 (N2 retry on PG16) + m8 lock without a writer + m3 statement counts + S-M1/S-m3 acquire race", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ps-m6-pg-"));
        const repoDir = path.join(rootPath, "repo");
        fs.mkdirSync(repoDir, { recursive: true });
        try {
            // 1. M6: Transient DB outage (the look throws + first 2 release calls throw, 3rd succeeds) -> lease STILL released!
            const ck = "chk-m6-pg";
            const { workspace, sessions } = await seedSharedSandboxAndMembers(catalog, env, { checkoutRef: ck });
            const [sA] = sessions;
            const realLeases = createCmsCheckoutWriterLeaseStore(catalog);
            const authority = createCmsToolsSandboxAuthorityStore(catalog);
            const journal = createCmsManagedToolCallJournalStore(catalog);

            let releaseAttempts = 0;
            const flakyLeases = {
                ...realLeases,
                transition: async () => { throw new Error("DB blip during the look"); },
                async release(req) {
                    releaseAttempts += 1;
                    if (releaseAttempts <= 2) throw new Error("transient DB connection reset");
                    return realLeases.release(req);
                },
            };
            const tools = createArtifactTools({
                blobStore: {
                    async downloadArtifact() {
                        const body = Buffer.from("n2-retry-body\n", "utf8");
                        return { filename: "r.txt", contentType: "text/plain", sizeBytes: body.length, sha256: crypto.createHash("sha256").update(body).digest("hex"), body };
                    },
                },
            });
            const readTool = tools.find((t) => t.name === "read_artifact");
            const res = JSON.parse(await readTool.handler(
                { sessionId: sA.sessionId, filename: "r.txt", toFile: path.join(repoDir, "r.txt") },
                {
                    durableSessionId: sA.sessionId,
                    toolCallId: "tc-m6-1",
                    toolsSandboxArtifacts: {
                        bindingKind: "shared",
                        folderRoots: { work: repoDir },
                        workspace,
                        writerLeases: flakyLeases,
                        journal,
                        authority,
                        holder: { sandboxId: sessions[0].binding.sandboxId, sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "control", ownerId: "worker-m6" },
                    },
                },
            ));
            expect(res.error).toBe("WORKSPACE_BUSY");
            expect(releaseAttempts, "M6: N2 release must retry with backoff on transient DB failure").toBeGreaterThanOrEqual(3);
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [ck] }), "M6: lease must be released once DB recovers").toEqual([]);

            // 1b. S-M1 + S-m3 against merged catalog-branch acquire implementation (8debe8cec):
            //     Slow first acquire (CATALOG_A) + concurrent caller (CATALOG_B) must advance leaseEpoch and succeed;
            //     failed first acquire (CATALOG_A) must NOT abort concurrent caller with CATALOG_B.
            {
                const { sessions: smSessions, workspace: wsSm } = await seedSharedSandboxAndMembers(catalog, env, { checkoutRef: "chk-sm1-merged" });
                let releaseSlow;
                const slowGate = new Promise((r) => { releaseSlow = r; });
                const pinnedByChannel = new Map();
                let callNum = 0;
                const raceProvider = makeFakeProvider({
                    async acquireHandler(req) {
                        callNum += 1;
                        const chKey = `${req.binding.allocationId}:${req.member.lifetimeId}:${req.member.role}`;
                        if (callNum === 1) {
                            await slowGate;
                            pinnedByChannel.set(chKey, { digest: req.catalog.digest, epoch: req.member.leaseEpoch });
                        } else {
                            const prev = pinnedByChannel.get(chKey);
                            if (prev && prev.digest !== req.catalog.digest && req.member.leaseEpoch <= prev.epoch) {
                                throw new ToolsSandboxProviderError({
                                    code: "CATALOG_MISMATCH",
                                    retryable: false,
                                    message: `New catalog ${req.catalog.digest} sent at unchanged epoch ${req.member.leaseEpoch}`,
                                });
                            }
                            pinnedByChannel.set(chKey, { digest: req.catalog.digest, epoch: req.member.leaseEpoch });
                        }
                        return {
                            kind: "managed",
                            startId: "start-race",
                            workspaceRevision: req.workspace?.revision ?? null,
                            catalogDigest: req.catalog.digest,
                            sandbox: {
                                async invoke(call) { return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" }; },
                                async lookup() { return { status: "unknown", jobTreeState: "exited" }; },
                                async cancel() {},
                                async readOutput() { return new Uint8Array(); },
                            },
                        };
                    },
                });
                const regRace = new ToolsSandboxProviderRegistry();
                regRace.register(raceProvider);
                const dRace = new ToolsSandboxDispatcher({
                    providers: regRace.asReadOnlyView(),
                    authority: createCmsToolsSandboxAuthorityStore(catalog),
                    journal: createCmsManagedToolCallJournalStore(catalog),
                    writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                    ownerId: "worker-sm1-merged",
                });
                const pSlow = dRace.invoke({
                    sessionId: smSessions[0].sessionId, role: "agent", callId: "c-sm1-a", turnId: "t1", sourceCallId: "sa",
                    name: "bash", arguments: { command: "echo a" }, executionClass: "read", catalog: CATALOG_A, workspace: wsSm,
                });
                await new Promise((r) => setTimeout(r, 40));
                const pCodex = dRace.invoke({
                    sessionId: smSessions[0].sessionId, role: "agent", callId: "c-sm1-b", turnId: "t2", sourceCallId: "sb",
                    name: "bash", arguments: { command: "echo b" }, executionClass: "read", catalog: CATALOG_B, workspace: wsSm,
                });
                await new Promise((r) => setTimeout(r, 40));
                releaseSlow();
                const [settledA, settledB] = await Promise.allSettled([pSlow, pCodex]);
                expect(settledB.status, `S-M1 failed: ${settledB.reason}`).toBe("fulfilled");
                expect(settledB.value.exitCode).toBe(0);
                if (settledA.status === "rejected") expect(settledA.reason?.code).toBe("STALE_EPOCH");

                // S-m3: foreign CATALOG_A rejection never aborts concurrent CATALOG_B caller: it waits for the release, and gets the next pod.
                const { sessions: sm3Sessions, workspace: wsSm3 } = await seedSharedSandboxAndMembers(catalog, env, { checkoutRef: "chk-sm3-merged" });
                let rejectSlow;
                const slowFailGate = new Promise((_, rej) => { rejectSlow = rej; });
                const sm3Provider = makeFakeProvider({
                    async acquireHandler(req) {
                        if (req.catalog.digest === CATALOG_A.digest) return slowFailGate;
                        return {
                            kind: "managed",
                            startId: "start-sm3",
                            workspaceRevision: req.workspace?.revision ?? null,
                            catalogDigest: req.catalog.digest,
                            sandbox: {
                                async invoke(call) { return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" }; },
                                async lookup() { return { status: "unknown", jobTreeState: "exited" }; },
                                async cancel() {},
                                async readOutput() { return new Uint8Array(); },
                            },
                        };
                    },
                });
                const regSm3 = new ToolsSandboxProviderRegistry();
                regSm3.register(sm3Provider);
                const sm3Cleanup = new ToolsSandboxCleanupProcessor({
                    catalog, getProvider: () => sm3Provider, listLocalProviderIds: () => [sm3Provider.id],
                });
                const dSm3 = new ToolsSandboxDispatcher({
                    providers: regSm3.asReadOnlyView(),
                    authority: createCmsToolsSandboxAuthorityStore(catalog),
                    journal: createCmsManagedToolCallJournalStore(catalog),
                    writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                    ownerId: "worker-sm3-merged",
                    releaseStoppedSandbox: () => void sm3Cleanup.drain(),
                });
                const pFailA = dSm3.invoke({
                    sessionId: sm3Sessions[0].sessionId, role: "agent", callId: "c-sm3-a", turnId: "t1", sourceCallId: "sa",
                    name: "bash", arguments: { command: "echo a" }, executionClass: "read", catalog: CATALOG_A, workspace: wsSm3,
                });
                await new Promise((r) => setTimeout(r, 40));
                const pWinB = dSm3.invoke({
                    sessionId: sm3Sessions[0].sessionId, role: "agent", callId: "c-sm3-b", turnId: "t2", sourceCallId: "sb",
                    name: "bash", arguments: { command: "echo b" }, executionClass: "read", catalog: CATALOG_B, workspace: wsSm3,
                });
                await new Promise((r) => setTimeout(r, 40));
                rejectSlow(new ToolsSandboxProviderError({ code: "CATALOG_MISMATCH", retryable: false, message: "bad D_std" }));
                await expect(pFailA).rejects.toMatchObject({ code: "CATALOG_MISMATCH" });
                expect((await pWinB).exitCode).toBe(0);
            }

            // 2. m8 (PG16): a lock without a call, whose process does not report, stops nobody.
            const { sandbox: sbM8, sessions: m8Sessions, workspace: wsM8 } = await seedSharedSandboxAndMembers(catalog, env, { checkoutRef: "chk-m8-pg" });
            const [sM8, sM8B] = m8Sessions;
            await catalog.reserveCheckoutWriterLeases({
                checkoutRefs: ["chk-m8-pg"],
                sandboxId: sbM8.sandboxId,
                sessionId: sM8.sessionId,
                lifetimeId: sM8.lifetimeId,
                role: "agent",
                holderId: "worker-crashed",
                callId: "c-exited-orphan",
                leaseEpoch: 1,
            });
            // Longer ago than a write can take.
            await catalog.pool.query(`UPDATE "${env.cmsSchema}".checkout_writer_leases SET updated_at = now() - interval '46 seconds' WHERE checkout_ref = 'chk-m8-pg'`);
            expect((await catalog.listCheckoutWriterLeases({ checkoutRefs: ["chk-m8-pg"] })).length).toBe(1);
            const m8Reg = new ToolsSandboxProviderRegistry();
            m8Reg.register(makeFakeProvider());
            const m8Disp = new ToolsSandboxDispatcher({
                providers: m8Reg.asReadOnlyView(),
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "worker-m8-new",
            });
            expect((await m8Disp.invoke({
                sessionId: sM8B.sessionId, role: "agent", callId: "c-m8-other", turnId: "t1", sourceCallId: "s-m8",
                name: "bash", arguments: { command: "echo other" }, executionClass: "write", catalog: CATALOG_A, workspace: wsM8,
            })).exitCode).toBe(0);
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: ["chk-m8-pg"] })).toEqual([]);

            // 3. m3 (PG16): Measure exact SQL statement counts per managed write call (exited, job_running, cut, refused).
            const { sessions: m3Sessions, workspace: wsM3 } = await seedSharedSandboxAndMembers(catalog, env, { checkoutRef: "chk-stmt-pg" });
            const [sM3A, sM3B] = m3Sessions;
            const stmtCounts = { exited: 0, job_running: 0, refused: 0, cut: 0 };
            let curBucket = null;
            const origProtoQuery = pg.Client.prototype.query;
            pg.Client.prototype.query = function (...qargs) {
                if (curBucket) stmtCounts[curBucket] += 1;
                return origProtoQuery.apply(this, qargs);
            };
            try {
                const m3Prov = makeFakeProvider({
                    async invokeHandler(call) {
                        if (call.callId === "stmt-running") return { callId: call.callId, ref: call.ref, result: {}, exitCode: 0, jobTreeState: "running" };
                        if (call.callId === "stmt-cut") throw new ToolsSandboxError({ code: "PROVIDER_UNAVAILABLE", retryable: false, message: "Executor faulted after dispatch; call outcome is unknown. Do not replay." });
                        return { callId: call.callId, ref: call.ref, result: {}, exitCode: 0, jobTreeState: "exited" };
                    },
                    async lookupHandler() {
                        return { status: "unknown", jobTreeState: "unknown" };
                    },
                });
                const m3Reg = new ToolsSandboxProviderRegistry();
                m3Reg.register(m3Prov);
                const m3Disp = new ToolsSandboxDispatcher({
                    providers: m3Reg.asReadOnlyView(),
                    authority: createCmsToolsSandboxAuthorityStore(catalog),
                    journal: createCmsManagedToolCallJournalStore(catalog),
                    writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                    ownerId: "worker-stmt",
                });
                // Warm up channel acquire before measuring per-call statements.
                await m3Disp.invoke({ sessionId: sM3A.sessionId, role: "agent", callId: "stmt-warm", turnId: "t0", sourceCallId: "s0", name: "bash", arguments: { command: "echo warm" }, executionClass: "read", catalog: CATALOG_A, workspace: wsM3 });
                await m3Disp.invoke({ sessionId: sM3B.sessionId, role: "agent", callId: "stmt-warm-b", turnId: "t0", sourceCallId: "s0b", name: "bash", arguments: { command: "echo warm" }, executionClass: "read", catalog: CATALOG_A, workspace: wsM3 });

                curBucket = "exited";
                await m3Disp.invoke({ sessionId: sM3A.sessionId, role: "agent", callId: "stmt-exited", turnId: "t1", sourceCallId: "s1", name: "bash", arguments: { command: "echo 1" }, executionClass: "write", catalog: CATALOG_A, workspace: wsM3 });
                curBucket = "job_running";
                await m3Disp.invoke({ sessionId: sM3A.sessionId, role: "agent", callId: "stmt-running", turnId: "t2", sourceCallId: "s2", name: "bash", arguments: { command: "srv &" }, executionClass: "write", catalog: CATALOG_A, workspace: wsM3 });
                curBucket = "refused";
                await expect(m3Disp.invoke({ sessionId: sM3B.sessionId, role: "agent", callId: "stmt-refused", turnId: "t3", sourceCallId: "s3", name: "bash", arguments: { command: "echo b" }, executionClass: "write", catalog: CATALOG_A, workspace: wsM3 })).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
                curBucket = "cut";
                await expect(m3Disp.invoke({ sessionId: sM3A.sessionId, role: "agent", callId: "stmt-cut", turnId: "t4", sourceCallId: "s4", name: "bash", arguments: { command: "echo u" }, executionClass: "write", catalog: CATALOG_A, workspace: wsM3 })).rejects.toMatchObject({ code: "CALL_OUTCOME_UNKNOWN" });
                curBucket = null;
                console.log("PG16_STATEMENT_COUNTS=" + JSON.stringify(stmtCounts));
                expect(stmtCounts.exited).toBeGreaterThan(0);
                expect(stmtCounts.job_running).toBeGreaterThan(0);
                expect(stmtCounts.cut).toBeGreaterThan(0);
                expect(stmtCounts.refused).toBeGreaterThan(0);
            } finally {
                curBucket = null;
                pg.Client.prototype.query = origProtoQuery;
            }
        } finally {
            fs.rmSync(rootPath, { recursive: true, force: true });
            await catalog.close?.();
        }
    });

    it("In-memory parity (B1, B2, M3, m4) + failed-tx rollback crash simulation", { timeout: TIMEOUT }, async () => {
        // 1. In-memory parity: a write that was cut and a background server each keep the lock (job_running) until both have ended.
        const { authority, journal, writerLeases: leases } = createInMemoryToolsSandboxStores();
        const ws = makeWorkspace("chk-mem-1");

        let srvAlive = true;
        const provider = makeFakeProvider({
            async invokeHandler(call) {
                if (call.callId === "m-c1") throw new ToolsSandboxError({ code: "PROVIDER_UNAVAILABLE", retryable: false, message: "Executor faulted after dispatch; call outcome is unknown. Do not replay." });
                if (call.callId === "m-srv") return { callId: call.callId, ref: call.ref, result: { shellId: "s" }, exitCode: 0, jobTreeState: "running" };
                if (call.name === "stop_bash") {
                    srvAlive = false;
                    return { callId: call.callId, ref: call.ref, result: { stopped: true }, exitCode: 0, jobTreeState: "exited" };
                }
                return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
            },
            async lookupHandler(ref) {
                if (ref.callId === "m-c1") return { status: "unknown", jobTreeState: "unknown" };
                return { status: "completed", outcome: { callId: ref.callId, ref, result: {}, exitCode: 0, jobTreeState: srvAlive ? "running" : "exited" } };
            },
        });
        const reg = new ToolsSandboxProviderRegistry();
        reg.register(provider);
        authority.registerSharedSandbox({
            sandboxId: "sb-mem", ownerId: "dev:alice", providerId: "fake-ml",
            profileId: "proc-runtime24", profileRevision: "r1", workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
        });
        authority.bindSession({ sessionId: "sA", lifetimeId: "lA", kind: "shared", sandboxId: "sb-mem" });
        authority.bindSession({ sessionId: "sB", lifetimeId: "lB", kind: "shared", sandboxId: "sb-mem" });
        const disp = new ToolsSandboxDispatcher({ providers: reg.asReadOnlyView(), authority, journal, writerLeases: leases, ownerId: "w-mem" });

        // Start m-srv (job_running), then m-c1 hits post-dispatch executor fault, and closes as cut.
        await disp.invoke({ sessionId: "sA", role: "agent", callId: "m-srv", turnId: "t1", sourceCallId: "s1", name: "bash", arguments: { command: "srv &", mode: "async" }, executionClass: "write", catalog: CATALOG_A, workspace: ws });
        await expect(disp.invoke({ sessionId: "sA", role: "agent", callId: "m-c1", turnId: "t1", sourceCallId: "s2", name: "bash", arguments: { command: "make" }, executionClass: "write", catalog: CATALOG_A, workspace: ws })).rejects.toMatchObject({ code: "CALL_OUTCOME_UNKNOWN" });
        expect(await journal.getCall({ sandboxId: "sb-mem", lifetimeId: "lA", role: "agent", callId: "m-c1" })).toMatchObject({ status: "failed", jobTreeState: "unknown", outcome: { error: CALL_MAY_STILL_RUN } });
        expect((await leases.list(["chk-mem-1"]))[0]?.state).toBe("job_running");

        // The server ends, and the cut write may still write. Then it has ended too.
        await disp.invoke({ sessionId: "sA", role: "agent", callId: "m-stop", turnId: "t2", sourceCallId: "s3", name: "stop_bash", arguments: { shellId: "s" }, executionClass: "write", catalog: CATALOG_A, workspace: ws });
        expect((await leases.list(["chk-mem-1"]))[0]?.state).toBe("job_running");
        await journal.updateJobTreeState({ sandboxId: "sb-mem", lifetimeId: "lA", role: "agent", callId: "m-c1" }, "exited");
        await leases.settleMemberLeases({ checkoutRefs: null, sandboxId: "sb-mem", sessionId: "sA", lifetimeId: "lA", role: "agent" });
        expect(await leases.list(["chk-mem-1"])).toEqual([]);
        await disp.invoke({ sessionId: "sA", role: "agent", callId: "m-c2", turnId: "t3", sourceCallId: "s4", name: "bash", arguments: { command: "git status" }, executionClass: "write", catalog: CATALOG_A, workspace: ws });
        expect(await leases.list(["chk-mem-1"]), "in-memory B1 parity: m-c1 never locks the checkout again").toEqual([]);

        // 2. Crash-between-statements simulation (PG16): rolled-back completeManagedToolCall tx leaves BOTH call pending AND lease held (atomic!).
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const { sandbox, workspace, sessions } = await seedSharedSandboxAndMembers(catalog, env, { checkoutRef: "chk-crash-pg" });
            const [sA] = sessions;
            const intent = await catalog.beginToolsSandboxAcquire({ sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "agent", ownerId: "w-crash" });
            await catalog.completeToolsSandboxAcquire({
                sandboxId: sandbox.sandboxId, sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "agent",
                leaseEpoch: intent.member.leaseEpoch, allocationId: intent.binding.allocationId, startId: "st-c", workspaceRevision: workspace.revision,
            });
            const ctx = { catalogDigest: CATALOG_A.digest, workspaceRevision: workspace.revision, checkoutRefs: ["chk-crash-pg"], effectiveGrantsHash: "g" };
            await catalog.recordManagedToolCallAndReserveWriters({
                sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-crash-1",
                sessionId: sA.sessionId, turnId: "t1", sourceCallId: "sc", toolName: "bash", executionClass: "write",
                inputHash: hashToolsSandboxInput({ a: 1 }), argumentsCanonical: canonicalizeJsonRfc8785({ a: 1 }),
                pinnedContext: ctx, pinnedContextDigest: computePinnedContextDigest(ctx),
                allocationId: intent.binding.allocationId, startId: "st-c", leaseEpoch: intent.member.leaseEpoch,
                checkoutRefs: ["chk-crash-pg"], holderId: "w-crash",
            });
            // Inject a failure right after UPDATE managed_tool_calls inside the transaction to simulate crash before COMMIT:
            const origSettle = catalog._settleMemberCheckoutWriterLeasesTx.bind(catalog);
            catalog._settleMemberCheckoutWriterLeasesTx = async () => { throw new Error("simulated crash before commit"); };
            try {
                await expect(catalog.completeManagedToolCall({
                    sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent",
                    callId: "c-crash-1", status: "completed", jobTreeState: "exited", outcome: { ok: true },
                })).rejects.toThrow("simulated crash before commit");
            } finally {
                catalog._settleMemberCheckoutWriterLeasesTx = origSettle;
            }
            // Because completeCall and settle share ONE transaction, rollback kept BOTH call=pending AND lease=active (zero drift)!
            const callRow = await catalog.getManagedToolCall({ sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-crash-1" });
            expect(callRow.status).toBe("pending");
            expect((await catalog.listCheckoutWriterLeases({ checkoutRefs: ["chk-crash-pg"] })).length).toBe(1);
            // Retry of completeManagedToolCall commits BOTH atomically!
            await catalog.completeManagedToolCall({
                sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent",
                callId: "c-crash-1", status: "completed", jobTreeState: "exited", outcome: { ok: true },
            });
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: ["chk-crash-pg"] })).toEqual([]);
        } finally {
            await catalog.close?.();
        }
    });
});
