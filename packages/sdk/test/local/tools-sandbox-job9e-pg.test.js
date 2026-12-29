/**
 * Job 9e (DD4-B1): Call rows whose session has NO binding row on the sandbox
 * (after physical DELETE FROM sessions cascades session_sandbox_bindings)
 * count for nothing in stop guards, idle-sweep pre-filter, and manual stop
 * endedUncertainCallIds — while physical purge BEFORE session cleanup completes
 * stays protected by checkout_writer_leases + uncompleted tools_sandbox_cleanup.
 *
 * Real PostgreSQL 16 suite:
 *   1. Shared member A with a write that was cut: deleted -> cleaned up ->
 *      physically purged (DELETE FROM sessions) -> manual stop accepted
 *      (endedUncertainCallIds empty) AND idle sweep stops the sandbox.
 *   2. Shared member A with leftover pending row from an earlier head:
 *      physically purged -> manual stop accepted AND idle sweep stops the sandbox.
 *   3. Safety proof: physical purge BEFORE member cleanup completes
 *      (RELEASE_UNCONFIRMED) -> checkout lease STILL blocks member B's write,
 *      and manual & idle stops stay refused on both write-with-lease and
 *      read-only-no-lease sandboxes until release is confirmed.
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
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";

const TIMEOUT = 60_000;
const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "aad", subject: "user-job9e", displayName: "Job 9e User" };
const PRINCIPAL = { subject: "user-job9e", provider: "aad", email: "user-job9e@example.invalid" };

function makeWorkspace(sourceRef, checkoutRef) {
    return {
        workspaceRef: `ws:j9e:${checkoutRef}`,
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

describe("Job 9e (DD4-B1): Physical session purge (missing binding) must not re-activate call rows in stop guards (Real PG16)", () => {
    it("Case 1 (PG16): Shared member with a write that was cut is deleted, cleaned up, and PHYSICALLY purged -> manual stop accepted (it names no call) and idle sweep stops sandbox", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const s = `"${env.cmsSchema}"`;
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9e-c1-"));
        const sourceRef = `src:j9e1:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9e1-${crypto.randomUUID().slice(0, 8)}`;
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
            ownerId: "worker-j9e-1",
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
            const id = `j9e1-${crypto.randomUUID().slice(0, 6)}`;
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
                sessionId: sidA, role: "agent", callId: "c-e1-warm", turnId: "t0", sourceCallId: "s0",
                name: "write_file", arguments: { sourceRef, relativePath: "e1.txt", content: "v0\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });
            const sbRun = await catalog.getToolsSandbox(sb.sandboxId);
            const bindAAfter = await catalog.requireSessionSandboxBinding(sidA);

            await catalog.recordManagedToolCallAndReserveWriters({
                sandboxId: sb.sandboxId, lifetimeId: bindA.lifetimeId, role: "agent",
                callId: "c-e1-pending-write", sessionId: sidA, turnId: "t1", sourceCallId: "sw1",
                toolName: "write_file", executionClass: "write",
                inputHash: "ih-ew1", argumentsCanonical: JSON.stringify({ sourceRef, relativePath: "e1.txt", content: "v1\n" }),
                pinnedContext: { checkoutRefs: [checkoutRef] }, pinnedContextDigest: "pcd-ew1",
                allocationId: sbRun.allocationId, startId: bindAAfter.agentStartId, leaseEpoch: bindAAfter.agentLeaseEpoch,
                checkoutRefs: [checkoutRef],
            });

            // Soft-delete A & complete cleanup -> the row closes as cut, binding becomes revoked.
            await catalog.softDeleteSession(sidA);
            await cleanup.drain();
            const settled = await catalog.getManagedToolCall({
                sandboxId: sb.sandboxId, lifetimeId: bindA.lifetimeId, role: "agent", callId: "c-e1-pending-write",
            });
            expect(settled).toMatchObject({ status: "failed", jobTreeState: "exited" });

            // Physically purge session A -> ON DELETE CASCADE deletes session_sandbox_bindings row,
            // while managed_tool_calls retains the row!
            await catalog.pool.query(`DELETE FROM ${s}.sessions WHERE session_id = $1`, [sidA]);
            const { rows: remainingBinds } = await catalog.pool.query(
                `SELECT 1 FROM ${s}.session_sandbox_bindings WHERE session_id = $1`,
                [sidA],
            );
            expect(remainingBinds).toEqual([]);

            // 1. Idle sweep MUST pick and stop the sandbox (DD4-B1: missing binding must NOT look 'active')!
            const idle1 = await cleanup.sweepIdleSandboxes({ now: new Date(Date.now() + 180_000) });
            expect(idle1.stoppedSandboxIds, "DD4-B1: idle sweep must stop sandbox after purged member").toContain(sb.sandboxId);
            await cleanup.drain();
            expect((await catalog.getToolsSandbox(sb.sandboxId))?.computeState).toBe("stopped");

            // 2. Re-acquire via B, then manual stop MUST succeed, and name no call!
            await disp.invoke({
                sessionId: sidB, role: "agent", callId: "c-e1-b-read", turnId: "tb1", sourceCallId: "sb1",
                name: "read_file", arguments: { sourceRef, relativePath: "e1.txt" },
                executionClass: "read", catalog: cat, workspace: ws,
            });
            const sbBeforeMan = await catalog.getToolsSandbox(sb.sandboxId);
            const manRes = await mgmt.stopToolsSandboxCompute(PRINCIPAL, {
                sandboxId: sb.sandboxId, version: sbBeforeMan.version,
            });
            expect(manRes.state).toBe("stopping");
            expect(manRes.endedCalls, "DD4-B1: the closed call of a purged member must not be named").toEqual([]);
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("Case 2 (PG16): Shared member with leftover pending row from an earlier head is PHYSICALLY purged -> manual stop accepted and idle sweep stops sandbox", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const s = `"${env.cmsSchema}"`;
        const providerId = `prov-j9e2-${crypto.randomUUID().slice(0, 6)}`;
        const profileId = "prof-j9e2-idle60";
        const profileRevision = "r1";

        const stubProvider = {
            id: providerId,
            listProfiles: async () => [{
                profileId,
                revision: profileRevision,
                displayName: "Idle 60s",
                idleTimeoutSeconds: 60,
                available: true,
                offeredTools: [],
                offeredScripts: [],
                supportedModes: ["dedicated", "shared"],
            }],
            acquire: async () => { throw new Error("not used"); },
            releaseSession: async () => {}, stop: async () => {}, release: async () => {},
        };
        const reg = new ToolsSandboxProviderRegistry();
        reg.register(stubProvider);
        const mgmt = new ToolsSandboxManagementService({ store: catalog, providers: reg.asReadOnlyView() });
        const cleanup = new ToolsSandboxCleanupProcessor({
            catalog,
            getProvider: (pid) => (pid === providerId ? stubProvider : null),
            listLocalProviderIds: () => [providerId],
        });

        try {
            const oldTs = new Date("2026-12-16T10:00:00.000Z");
            const sweepNow = new Date("2026-12-16T10:30:00.000Z");

            const setupPurgedWithLeftoverPending = async (tag) => {
                const res = await catalog.reserveSharedToolsSandbox({
                    requestKey: `idem-${tag}`, owner: OWNER, name: `sb-${tag}`, inputHash: `ih-${tag}`,
                    providerId, profileId, profileRevision,
                });
                const sb = await catalog.completeSharedToolsSandboxRetention({
                    sandboxId: res.sandbox.sandboxId, workspaceRef: `ws:${tag}`, workspaceRevision: "wrev-1",
                });
                const sidA = crypto.randomUUID();
                const sidB = crypto.randomUUID();
                await catalog.createSession(sidA, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
                await catalog.createSession(sidB, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
                const bindA = await catalog.requireSessionSandboxBinding(sidA);
                const allocId = `alloc-${tag}`;
                await catalog.pool.query(
                    `UPDATE ${s}.tools_sandboxes
                        SET compute_state = 'running', allocation_id = $2, last_activity_at = $3, updated_at = $3
                      WHERE sandbox_id = $1`,
                    [sb.sandboxId, allocId, oldTs],
                );
                // Simulate pre-9c cleanup already completed (binding revoked, cleanup completed) with a leftover pending row.
                await catalog.pool.query(
                    `UPDATE ${s}.session_sandbox_bindings
                        SET membership_state = 'revoked', revocation_reason = 'deleted', revoked_at = $3
                      WHERE session_id = $1 AND lifetime_id = $2`,
                    [sidA, bindA.lifetimeId, oldTs],
                );
                await catalog.pool.query(
                    `INSERT INTO ${s}.managed_tool_calls (
                        sandbox_id, lifetime_id, role, call_id, session_id, turn_id, source_call_id,
                        tool_name, execution_class, arguments_canonical, input_hash, pinned_context,
                        pinned_context_digest, original_allocation_id, original_start_id,
                        original_lease_epoch, status, job_tree_state, created_at, updated_at
                     ) VALUES ($1,$2,'agent','c-purged-pend',$3,'t1','sc1','bash','write','{}','ih','{}'::jsonb,'pcd',$4,'st-1',1,'pending','running',$5,$5)`,
                    [sb.sandboxId, bindA.lifetimeId, sidA, allocId, oldTs],
                );
                // Physically purge session A (ON DELETE CASCADE removes session_sandbox_bindings row).
                await catalog.pool.query(`DELETE FROM ${s}.sessions WHERE session_id = $1`, [sidA]);
                return sb.sandboxId;
            };

            const sbManId = await setupPurgedWithLeftoverPending(`j9e2-man-${crypto.randomUUID().slice(0, 6)}`);
            const sbMan = await catalog.getToolsSandbox(sbManId);
            const manRes = await mgmt.stopToolsSandboxCompute(PRINCIPAL, {
                sandboxId: sbManId, version: sbMan.version,
            });
            expect(manRes.state, "DD4-B1: manual stop must accept sandbox with purged member's leftover pending row").toBe("stopping");

            const sbIdleId = await setupPurgedWithLeftoverPending(`j9e2-idl-${crypto.randomUUID().slice(0, 6)}`);
            const idleRes = await cleanup.sweepIdleSandboxes({ limit: 16, now: sweepNow });
            expect(idleRes.stoppedSandboxIds, "DD4-B1: idle sweep must stop sandbox with purged member's leftover pending row").toContain(sbIdleId);
        } finally {
            await catalog.close();
        }
    });

    it("Case 3 (PG16 safety): physical purge BEFORE member cleanup completes (RELEASE_UNCONFIRMED) keeps checkout protected by lease rows until the idle stop ends the pod (both write-with-lease and read-only-no-lease)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const s = `"${env.cmsSchema}"`;
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9e-c3-"));
        const sourceRef = `src:j9e3:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9e3-${crypto.randomUUID().slice(0, 8)}`;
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
                    message: "member release still pending",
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
            ownerId: "worker-j9e-3",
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
            // (a) Write-with-lease sandbox: purge A before release confirms -> lease STILL blocks B's write!
            const idW = `j9e3w-${crypto.randomUUID().slice(0, 6)}`;
            const resW = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${idW}`, owner: OWNER, name: `sb-${idW}`, inputHash: `ih-${idW}`,
                providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision,
            });
            const sbW = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: resW.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
            });
            const sidAW = crypto.randomUUID();
            const sidBW = crypto.randomUUID();
            await catalog.createSession(sidAW, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sbW.sandboxId } });
            await catalog.createSession(sidBW, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sbW.sandboxId } });
            const bindAW = await catalog.requireSessionSandboxBinding(sidAW);

            await disp.invoke({
                sessionId: sidAW, role: "agent", callId: "c-e3w-warm", turnId: "t0", sourceCallId: "s0",
                name: "write_file", arguments: { sourceRef, relativePath: "e3.txt", content: "v0\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });
            const sbWRun = await catalog.getToolsSandbox(sbW.sandboxId);
            const bindAWAfter = await catalog.requireSessionSandboxBinding(sidAW);
            await catalog.recordManagedToolCallAndReserveWriters({
                sandboxId: sbW.sandboxId, lifetimeId: bindAW.lifetimeId, role: "agent",
                callId: "c-e3w-pending", sessionId: sidAW, turnId: "t1", sourceCallId: "s1",
                toolName: "write_file", executionClass: "write",
                inputHash: "ih-e3w", argumentsCanonical: JSON.stringify({ sourceRef, relativePath: "e3.txt", content: "v1\n" }),
                pinnedContext: { checkoutRefs: [checkoutRef] }, pinnedContextDigest: "pcd-e3w",
                allocationId: sbWRun.allocationId, startId: bindAWAfter.agentStartId, leaseEpoch: bindAWAfter.agentLeaseEpoch,
                checkoutRefs: [checkoutRef],
            });

            // (b) Read-only (no lease) sandbox: purge A before release confirms -> its uncompleted cleanup row blocks no stop!
            const idR = `j9e3r-${crypto.randomUUID().slice(0, 6)}`;
            const wsR = makeWorkspace(sourceRef, `chk-j9e3r-${crypto.randomUUID().slice(0, 6)}`);
            const resR = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${idR}`, owner: OWNER, name: `sb-${idR}`, inputHash: `ih-${idR}`,
                providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision,
            });
            const sbR = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: resR.sandbox.sandboxId, workspaceRef: wsR.workspaceRef, workspaceRevision: wsR.revision,
            });
            const sidAR = crypto.randomUUID();
            await catalog.createSession(sidAR, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sbR.sandboxId } });
            await disp.invoke({
                sessionId: sidAR, role: "agent", callId: "c-e3r-warm", turnId: "t0", sourceCallId: "s0",
                name: "read_file", arguments: { sourceRef, relativePath: "e3.txt" },
                executionClass: "read", catalog: cat, workspace: wsR,
            });

            // Physically purge BOTH sessions BEFORE cleanup completes (trigger enqueues scope='session' cleanup).
            await catalog.pool.query(`DELETE FROM ${s}.sessions WHERE session_id = $1`, [sidAW]);
            await catalog.pool.query(`DELETE FROM ${s}.sessions WHERE session_id = $1`, [sidAR]);
            await cleanup.processOnce(); // fails with RELEASE_UNCONFIRMED -> stays uncompleted

            // Checkout lease survived physical purge and still blocks B's write!
            expect((await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).length).toBe(1);
            await expect(disp.invoke({
                sessionId: sidBW, role: "agent", callId: "c-e3w-b-blocked", turnId: "tb1", sourceCallId: "sb1",
                name: "write_file", arguments: { sourceRef, relativePath: "e3.txt", content: "b\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            })).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });

            // The idle stop ends BOTH pods, write-with-lease and read-only-no-lease!
            const idleStop = await cleanup.sweepIdleSandboxes({ now: new Date(Date.now() + 180_000) });
            expect(idleStop.stoppedSandboxIds).toEqual(expect.arrayContaining([sbW.sandboxId, sbR.sandboxId]));

            // The end of the pod is the proof -> lease frees, and B's write succeeds on the next pod!
            await new Promise((r) => setTimeout(r, 30));
            await cleanup.drain();

            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);
            const bOk = await disp.invoke({
                sessionId: sidBW, role: "agent", callId: "c-e3w-b-ok", turnId: "tb2", sourceCallId: "sb2",
                name: "write_file", arguments: { sourceRef, relativePath: "e3.txt", content: "b-ok\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });
            expect(bOk.exitCode).toBe(0);
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });
});
