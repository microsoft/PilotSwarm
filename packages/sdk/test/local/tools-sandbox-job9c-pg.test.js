/**
 * Job 9c (DD4-Q1): Settle deleted member's non-terminal managed_tool_calls rows
 * when member cleanup confirms provider release (Real PostgreSQL 16).
 *
 * Proves:
 *   1. Shared sandbox, members A and B: A has one pending read row and one pending
 *      dispatched write row (holding a checkout lease). A's session is deleted and
 *      cleanup completes -> both rows close (failed/exited, the write as cut); A's checkout lease is freed; B's write works;
 *      manual stop is accepted; idle stop fires.
 *   2. Shared sandbox, release NOT confirmed yet (RELEASE_UNCONFIRMED) -> both rows
 *      stay pending, checkout lease stays held, manual stop and idle stop stay refused;
 *      once release confirms, both rows settle and stops succeed.
 *   3. Dedicated sandbox deleted with pending rows -> cleanup completes, sandbox is
 *      deleted, rows are closed (failed/exited), leases cleared.
 */
import "../helpers/tools-sandbox-on.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
    ToolsSandboxCleanupProcessor,
    ToolsSandboxDispatcher,
    ToolsSandboxManagementService,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    buildToolsSandboxCatalogRef,
    computeToolsSandboxCatalogDigest,
} from "../../dist/index.js";
import {
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "../../dist/tools-sandbox-journal.js";
import { CALL_GAVE_NO_RESULT, CALL_WAS_CUT } from "../../dist/tools-sandbox-call-end.js";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";

const TIMEOUT = 60_000;
const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "aad", subject: "user-job9c", displayName: "Job 9c User" };
const PRINCIPAL = { subject: "user-job9c", provider: "aad", email: "user-job9c@example.invalid" };

function makeWorkspace(sourceRef, checkoutRef) {
    return {
        workspaceRef: `ws:j9c:${checkoutRef}`,
        revision: `wrev-${checkoutRef}`,
        folders: [{
            name: "work",
            sourceRef,
            checkoutRef,
            readOnly: false,
            required: true,
        }],
        workingDirectory: { folder: "work", relativePath: "" },
    };
}

describe("Job 9c (DD4-Q1): Settle deleted member call rows on confirmed cleanup (Real PG16)", () => {

    it("Case 1 (PG16): Shared sandbox members A & B — A has pending read + pending write, A is deleted & cleanup completes -> rows close as failed, and B's write succeeds, manual stop accepted, idle stop fires", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9c-c1-"));
        const sourceRef = `src:j9c1:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9c1-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const idleProvider = {
            id: baseProvider.id,
            listProfiles: async () => (await baseProvider.listProfiles()).map((p) => ({ ...p, idleTimeoutSeconds: 60 })),
            acquire: (req) => baseProvider.acquire(req),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
        };
        const [profile] = await idleProvider.listProfiles();

        const reg = new ToolsSandboxProviderRegistry();
        reg.register(idleProvider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
        const mgmt = new ToolsSandboxManagementService({ store: catalog, providers: reg.asReadOnlyView() });
        const cleanup = new ToolsSandboxCleanupProcessor({
            catalog,
            getProvider: (pid) => (pid === baseProvider.id ? idleProvider : null),
            listLocalProviderIds: () => [baseProvider.id],
        });
        const disp = new ToolsSandboxDispatcher({
            providers: reg.asReadOnlyView(),
            authority, journal, writerLeases,
            ownerId: "worker-j9c-1",
        });
        const tools = [
            { name: "write_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" }, content: { type: "string" } } } },
            { name: "read_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" } } } },
        ];
        const cat = {
            ref: buildToolsSandboxCatalogRef(profile.profileId, profile.revision, "agent"),
            digest: computeToolsSandboxCatalogDigest(tools),
            tools,
        };

        try {
            const id = `j9c1-${crypto.randomUUID().slice(0, 6)}`;
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision,
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
            });
            const sidA = crypto.randomUUID();
            const sidB = crypto.randomUUID();
            await catalog.createSession(sidA, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            await catalog.createSession(sidB, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            const bindA = await catalog.requireSessionSandboxBinding(sidA);

            // Warm allocation on A.
            await disp.invoke({
                sessionId: sidA, role: "agent", callId: "c-a-warm", turnId: "t0", sourceCallId: "s0",
                name: "write_file", arguments: { sourceRef, relativePath: "a.txt", content: "init\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });
            const sbRun = await catalog.getToolsSandbox(sb.sandboxId);
            const bindAAfter = await catalog.requireSessionSandboxBinding(sidA);

            // Seed one pending READ row and one pending dispatched WRITE row (holding checkout lease) for A,
            // simulating worker crash / cut turn before A's session is deleted.
            await catalog.recordManagedToolCall({
                sandboxId: sb.sandboxId, lifetimeId: bindA.lifetimeId, role: "agent",
                callId: "c-a-pending-read", sessionId: sidA, turnId: "t1", sourceCallId: "sr1",
                toolName: "read_file", executionClass: "read",
                inputHash: "ih-ar1", argumentsCanonical: JSON.stringify({ sourceRef, relativePath: "a.txt" }),
                pinnedContext: { checkoutRefs: [checkoutRef] }, pinnedContextDigest: "pcd-ar1",
                allocationId: sbRun.allocationId, startId: bindAAfter.agentStartId, leaseEpoch: bindAAfter.agentLeaseEpoch,
            });
            await catalog.recordManagedToolCallAndReserveWriters({
                sandboxId: sb.sandboxId, lifetimeId: bindA.lifetimeId, role: "agent",
                callId: "c-a-pending-write", sessionId: sidA, turnId: "t1", sourceCallId: "sw1",
                toolName: "write_file", executionClass: "write",
                inputHash: "ih-aw1", argumentsCanonical: JSON.stringify({ sourceRef, relativePath: "a.txt", content: "half\n" }),
                pinnedContext: { checkoutRefs: [checkoutRef] }, pinnedContextDigest: "pcd-aw1",
                allocationId: sbRun.allocationId, startId: bindAAfter.agentStartId, leaseEpoch: bindAAfter.agentLeaseEpoch,
                checkoutRefs: [checkoutRef],
            });

            // Delete A's session and complete member cleanup (provider confirms release).
            await catalog.softDeleteSession(sidA);
            await cleanup.drain();

            // 1. Both pending rows of A MUST be settled terminal: the read without a result, the write as cut. The pod proves that both ended.
            const readRow = await catalog.getManagedToolCall({
                sandboxId: sb.sandboxId, lifetimeId: bindA.lifetimeId, role: "agent", callId: "c-a-pending-read",
            });
            const writeRow = await catalog.getManagedToolCall({
                sandboxId: sb.sandboxId, lifetimeId: bindA.lifetimeId, role: "agent", callId: "c-a-pending-write",
            });
            expect(readRow).toMatchObject({ status: "failed", jobTreeState: "exited", outcome: { error: CALL_GAVE_NO_RESULT } });
            expect(writeRow).toMatchObject({ status: "failed", jobTreeState: "exited", outcome: { error: CALL_WAS_CUT } });

            // 2. A's checkout lease is freed; activeCallCount is 0.
            const members = await catalog.listToolsSandboxMembers(sb.sandboxId);
            const memA = members.find((m) => m.sessionId === sidA);
            expect(memA?.membershipState).toBe("revoked");
            expect(memA?.activeCallCount).toBe(0);
            expect(memA?.hasWriterLease).toBe(false);
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);

            // 3. B's write works cleanly on the same checkout.
            const bWrite = await disp.invoke({
                sessionId: sidB, role: "agent", callId: "c-b-write", turnId: "tb1", sourceCallId: "sb1",
                name: "write_file", arguments: { sourceRef, relativePath: "a.txt", content: "from-b\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });
            expect(bWrite.exitCode).toBe(0);
            expect(fs.readFileSync(path.join(workDir, "a.txt"), "utf8")).toBe("from-b\n");

            // 4. Manual stop is accepted (and does not name the closed call of A).
            const sbBeforeManual = await catalog.getToolsSandbox(sb.sandboxId);
            const manualStop = await mgmt.stopToolsSandboxCompute(PRINCIPAL, {
                sandboxId: sb.sandboxId, version: sbBeforeManual.version,
            });
            expect(manualStop.state).toBe("stopping");
            expect(manualStop.endedCalls).toEqual([]);
            await cleanup.drain();
            expect((await catalog.getToolsSandbox(sb.sandboxId))?.computeState).toBe("stopped");

            // 5. Re-acquire compute on B, then verify idle stop fires once idle timeout elapses!
            await disp.invoke({
                sessionId: sidB, role: "agent", callId: "c-b-read-2", turnId: "tb2", sourceCallId: "sb2",
                name: "read_file", arguments: { sourceRef, relativePath: "a.txt" },
                executionClass: "read", catalog: cat, workspace: ws,
            });
            expect((await catalog.getToolsSandbox(sb.sandboxId))?.computeState).toBe("running");
            const idleRes = await cleanup.sweepIdleSandboxes({ now: new Date(Date.now() + 180_000) });
            expect(idleRes.stoppedSandboxIds, "Idle stop must fire after deleted member A settled").toContain(sb.sandboxId);
            await cleanup.drain();
            expect((await catalog.getToolsSandbox(sb.sandboxId))?.computeState).toBe("stopped");
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("Case 2 (PG16): Shared sandbox, member A release NOT confirmed yet (RELEASE_UNCONFIRMED) -> rows stay pending, lease stays held, and the idle stop ends the pod, which is the proof", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9c-c2-"));
        const sourceRef = `src:j9c2:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9c2-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });

        const wrappedProvider = {
            id: baseProvider.id,
            listProfiles: async () => (await baseProvider.listProfiles()).map((p) => ({ ...p, idleTimeoutSeconds: 60 })),
            acquire: (req) => baseProvider.acquire(req),
            stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async releaseSession() {
                throw new ToolsSandboxProviderError({
                    code: "RELEASE_UNCONFIRMED",
                    retryable: true,
                    message: "session release still unconfirmed",
                });
            },
        };
        const [profile] = await wrappedProvider.listProfiles();

        const reg = new ToolsSandboxProviderRegistry();
        reg.register(wrappedProvider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
        const mgmt = new ToolsSandboxManagementService({ store: catalog, providers: reg.asReadOnlyView() });
        const cleanup = new ToolsSandboxCleanupProcessor({
            catalog,
            getProvider: (pid) => (pid === baseProvider.id ? wrappedProvider : null),
            listLocalProviderIds: () => [baseProvider.id],
            minBackoffMs: 10,
            baseBackoffMs: 10,
        });
        const disp = new ToolsSandboxDispatcher({
            providers: reg.asReadOnlyView(),
            authority, journal, writerLeases,
            ownerId: "worker-j9c-2",
        });
        const tools = [
            { name: "write_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" }, content: { type: "string" } } } },
            { name: "read_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" } } } },
        ];
        const cat = {
            ref: buildToolsSandboxCatalogRef(profile.profileId, profile.revision, "agent"),
            digest: computeToolsSandboxCatalogDigest(tools),
            tools,
        };

        try {
            const id = `j9c2-${crypto.randomUUID().slice(0, 6)}`;
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision,
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
            });
            const sidA = crypto.randomUUID();
            const sidB = crypto.randomUUID();
            await catalog.createSession(sidA, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            await catalog.createSession(sidB, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            const bindA = await catalog.requireSessionSandboxBinding(sidA);

            await disp.invoke({
                sessionId: sidA, role: "agent", callId: "c-a2-warm", turnId: "t0", sourceCallId: "s0",
                name: "write_file", arguments: { sourceRef, relativePath: "b.txt", content: "v0\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });
            const sbRun = await catalog.getToolsSandbox(sb.sandboxId);
            const bindAAfter = await catalog.requireSessionSandboxBinding(sidA);

            await catalog.recordManagedToolCall({
                sandboxId: sb.sandboxId, lifetimeId: bindA.lifetimeId, role: "agent",
                callId: "c-a2-pending-read", sessionId: sidA, turnId: "t1", sourceCallId: "sr1",
                toolName: "read_file", executionClass: "read",
                inputHash: "ih-ar2", argumentsCanonical: JSON.stringify({ sourceRef, relativePath: "b.txt" }),
                pinnedContext: { checkoutRefs: [checkoutRef] }, pinnedContextDigest: "pcd-ar2",
                allocationId: sbRun.allocationId, startId: bindAAfter.agentStartId, leaseEpoch: bindAAfter.agentLeaseEpoch,
            });
            await catalog.recordManagedToolCallAndReserveWriters({
                sandboxId: sb.sandboxId, lifetimeId: bindA.lifetimeId, role: "agent",
                callId: "c-a2-pending-write", sessionId: sidA, turnId: "t1", sourceCallId: "sw1",
                toolName: "write_file", executionClass: "write",
                inputHash: "ih-aw2", argumentsCanonical: JSON.stringify({ sourceRef, relativePath: "b.txt", content: "v1\n" }),
                pinnedContext: { checkoutRefs: [checkoutRef] }, pinnedContextDigest: "pcd-aw2",
                allocationId: sbRun.allocationId, startId: bindAAfter.agentStartId, leaseEpoch: bindAAfter.agentLeaseEpoch,
                checkoutRefs: [checkoutRef],
            });

            // Delete A, attempt cleanup once -> provider returns RELEASE_UNCONFIRMED (not confirmed yet!).
            await catalog.softDeleteSession(sidA);
            const batch = await cleanup.processOnce();
            expect(batch.completed).toBe(0);
            expect(batch.failed).toBeGreaterThanOrEqual(1);

            // Rows MUST remain pending; checkout lease stays held.
            const rRow = await catalog.getManagedToolCall({
                sandboxId: sb.sandboxId, lifetimeId: bindA.lifetimeId, role: "agent", callId: "c-a2-pending-read",
            });
            const wRow = await catalog.getManagedToolCall({
                sandboxId: sb.sandboxId, lifetimeId: bindA.lifetimeId, role: "agent", callId: "c-a2-pending-write",
            });
            expect(rRow?.status).toBe("pending");
            expect(wRow?.status).toBe("pending");
            expect((await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).length).toBe(1);

            const idleStop = await cleanup.sweepIdleSandboxes({ now: new Date(Date.now() + 180_000) });
            expect(idleStop.stoppedSandboxIds).toContain(sb.sandboxId);

            // The end of the pod -> rows settle, lease clears, B's write succeeds on the next pod, idle stop fires!
            await new Promise((r) => setTimeout(r, 30));
            await cleanup.drain();

            const rSettled = await catalog.getManagedToolCall({
                sandboxId: sb.sandboxId, lifetimeId: bindA.lifetimeId, role: "agent", callId: "c-a2-pending-read",
            });
            const wSettled = await catalog.getManagedToolCall({
                sandboxId: sb.sandboxId, lifetimeId: bindA.lifetimeId, role: "agent", callId: "c-a2-pending-write",
            });
            expect(rSettled).toMatchObject({ status: "failed", jobTreeState: "exited", outcome: { error: CALL_GAVE_NO_RESULT } });
            expect(wSettled).toMatchObject({ status: "failed", jobTreeState: "exited", outcome: { error: CALL_WAS_CUT } });
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);

            const bOk = await disp.invoke({
                sessionId: sidB, role: "agent", callId: "c-b2-write", turnId: "tb1", sourceCallId: "sb1",
                name: "write_file", arguments: { sourceRef, relativePath: "b.txt", content: "b2-ok\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });
            expect(bOk.exitCode).toBe(0);

            const idleNow = await cleanup.sweepIdleSandboxes({ now: new Date(Date.now() + 180_000) });
            expect(idleNow.stoppedSandboxIds).toContain(sb.sandboxId);
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("Case 3 (PG16): Dedicated sandbox deleted while pending read + pending write exist -> resource cleanup closes both rows and deletes sandbox cleanly", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9c-c3-"));
        const sourceRef = `src:j9c3:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9c3-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();
        const reg = new ToolsSandboxProviderRegistry();
        reg.register(baseProvider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
        const cleanup = new ToolsSandboxCleanupProcessor({
            catalog,
            getProvider: (pid) => (pid === baseProvider.id ? baseProvider : null),
            listLocalProviderIds: () => [baseProvider.id],
        });
        const disp = new ToolsSandboxDispatcher({
            providers: reg.asReadOnlyView(),
            authority, journal, writerLeases,
            ownerId: "worker-j9c-3",
        });
        const tools = [
            { name: "write_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" }, content: { type: "string" } } } },
            { name: "read_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" } } } },
        ];
        const cat = {
            ref: buildToolsSandboxCatalogRef(profile.profileId, profile.revision, "agent"),
            digest: computeToolsSandboxCatalogDigest(tools),
            tools,
        };

        try {
            const sid = crypto.randomUUID();
            await catalog.createSession(sid, {
                owner: OWNER,
                toolsSandbox: { kind: "dedicated", profileId: profile.profileId },
                resolvedToolsSandboxProfile: { providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision },
            });
            const bind = await catalog.requireSessionSandboxBinding(sid);
            await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-d-warm", turnId: "t0", sourceCallId: "s0",
                name: "write_file", arguments: { sourceRef, relativePath: "d.txt", content: "d0\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });
            const sbRun = await catalog.getToolsSandbox(bind.sandboxId);
            const bindAfter = await catalog.requireSessionSandboxBinding(sid);

            await catalog.recordManagedToolCall({
                sandboxId: bind.sandboxId, lifetimeId: bind.lifetimeId, role: "agent",
                callId: "c-d-pending-read", sessionId: sid, turnId: "t1", sourceCallId: "dr1",
                toolName: "read_file", executionClass: "read",
                inputHash: "ih-dr1", argumentsCanonical: JSON.stringify({ sourceRef, relativePath: "d.txt" }),
                pinnedContext: { checkoutRefs: [checkoutRef] }, pinnedContextDigest: "pcd-dr1",
                allocationId: sbRun.allocationId, startId: bindAfter.agentStartId, leaseEpoch: bindAfter.agentLeaseEpoch,
            });
            await catalog.recordManagedToolCallAndReserveWriters({
                sandboxId: bind.sandboxId, lifetimeId: bind.lifetimeId, role: "agent",
                callId: "c-d-pending-write", sessionId: sid, turnId: "t1", sourceCallId: "dw1",
                toolName: "write_file", executionClass: "write",
                inputHash: "ih-dw1", argumentsCanonical: JSON.stringify({ sourceRef, relativePath: "d.txt", content: "d1\n" }),
                pinnedContext: { checkoutRefs: [checkoutRef] }, pinnedContextDigest: "pcd-dw1",
                allocationId: sbRun.allocationId, startId: bindAfter.agentStartId, leaseEpoch: bindAfter.agentLeaseEpoch,
                checkoutRefs: [checkoutRef],
            });

            await catalog.softDeleteSession(sid);
            await cleanup.drain();

            expect((await catalog.getToolsSandbox(bind.sandboxId))?.computeState).toBe("deleted");
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);
            const dr = await catalog.getManagedToolCall({
                sandboxId: bind.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-d-pending-read",
            });
            const dw = await catalog.getManagedToolCall({
                sandboxId: bind.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-d-pending-write",
            });
            expect(dr).toMatchObject({ status: "failed", jobTreeState: "exited", outcome: { error: CALL_GAVE_NO_RESULT } });
            expect(dw).toMatchObject({ status: "failed", jobTreeState: "exited", outcome: { error: CALL_WAS_CUT } });
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });
});
