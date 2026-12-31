/**
 * Row J22 (read-row-running): A completed READ row in managed_tool_calls with
 * job_tree_state = 'running' (or 'unknown') must NOT block manual compute stop,
 * idle sweep, or session detach — because the background-job observer only
 * claims write rows, leaving a completed/running read row permanently stuck.
 *
 * Meanwhile:
 *  - A PENDING read row (status = 'pending', execution_class = 'read') MUST
 *    still block manual stop, idle sweep, and detach.
 *  - A completed WRITE row with job_tree_state = 'running' MUST still block
 *    manual stop, idle sweep, and detach.
 */
import "../helpers/tools-sandbox-on.js";
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";

const TIMEOUT = 60_000;
const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "aad", subject: "user-read-row", displayName: "Read Row User" };
const OWNER_ID = "aad:user-read-row";

describe("Row J22: completed READ row with job_tree_state='running' must not block stop/idle/detach (Real PG16)", () => {
    async function seedRunningShared(catalog, schema, opts = {}) {
        const s = `"${schema}"`;
        const tag = `${opts.tag ?? "rr"}-${crypto.randomUUID().slice(0, 8)}`;
        const providerId = opts.providerId ?? "prov-read-row";
        const profileId = opts.profileId ?? "prof-rr-idle60";
        const profileRevision = "r1";
        const res = await catalog.reserveSharedToolsSandbox({
            requestKey: `idem-${tag}`,
            owner: OWNER,
            name: `sb-${tag}`,
            inputHash: `ih-${tag}`,
            providerId,
            profileId,
            profileRevision,
        });
        const sb = await catalog.completeSharedToolsSandboxRetention({
            sandboxId: res.sandbox.sandboxId,
            workspaceRef: `ws:${tag}`,
            workspaceRevision: "wrev-1",
        });
        const sid = crypto.randomUUID();
        await catalog.createSession(sid, {
            owner: OWNER,
            toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId },
        });
        const bind = await catalog.requireSessionSandboxBinding(sid);
        const allocId = `alloc-${tag}`;
        const actTs = opts.activityAt ?? new Date("2026-12-17T10:00:00.000Z");
        await catalog.pool.query(
            `UPDATE ${s}.tools_sandboxes
                SET compute_state = 'running',
                    allocation_id = $2,
                    last_activity_at = $3,
                    updated_at = $3
              WHERE sandbox_id = $1`,
            [sb.sandboxId, allocId, actTs],
        );
        await catalog.pool.query(
            `UPDATE ${s}.session_sandbox_bindings
                SET agent_lease_epoch = 1,
                    agent_start_id = 'st-1',
                    acquire_attempted = TRUE
              WHERE session_id = $1 AND lifetime_id = $2`,
            [sid, bind.lifetimeId],
        );
        const current = await catalog.getToolsSandbox(sb.sandboxId);
        return {
            sandboxId: sb.sandboxId,
            version: current.version,
            sid,
            lifetimeId: bind.lifetimeId,
            allocId,
            providerId,
            profileId,
            actTs,
        };
    }

    async function insertCallRow(catalog, schema, m, opts) {
        const s = `"${schema}"`;
        await catalog.pool.query(
            `INSERT INTO ${s}.managed_tool_calls (
                sandbox_id, lifetime_id, role, call_id, session_id, turn_id, source_call_id,
                tool_name, execution_class, arguments_canonical, input_hash, pinned_context,
                pinned_context_digest, original_allocation_id, original_start_id,
                original_lease_epoch, status, job_tree_state, created_at, updated_at
             ) VALUES ($1,$2,'agent',$3,$4,'t1','sc1',$5,$6,'{}','ih','{}'::jsonb,'pcd',$7,'st-1',1,$8,$9,$10,$10)`,
            [
                m.sandboxId,
                m.lifetimeId,
                opts.callId,
                m.sid,
                opts.toolName ?? (opts.executionClass === "read" ? "view" : "bash"),
                opts.executionClass,
                m.allocId,
                opts.status,
                opts.jobTreeState,
                m.actTs,
            ],
        );
    }

    it("1a. completed READ row with job_tree_state='running' does NOT block manual stop", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const schema = env.cmsSchema;
        const providerId = `prov-rr-man-${crypto.randomUUID().slice(0, 6)}`;
        const profileId = "prof-rr-idle60";

        try {
            const mManual = await seedRunningShared(catalog, schema, { tag: "rr-man", providerId, profileId });
            await insertCallRow(catalog, schema, mManual, {
                callId: "c-read-running-man",
                executionClass: "read",
                status: "completed",
                jobTreeState: "running",
            });
            const stopRes = await catalog.requestToolsSandboxComputeStop({
                sandboxId: mManual.sandboxId,
                expectedVersion: mManual.version,
                ownerId: OWNER_ID,
            });
            expect(stopRes.sandbox.computeState).toBe("stopping");
            expect(stopRes.cleanupEnqueued).toBe(true);
        } finally {
            await catalog.close();
        }
    });

    it("1b. completed READ row with job_tree_state='running' does NOT block idle sweep", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const schema = env.cmsSchema;
        const providerId = `prov-rr-idle-${crypto.randomUUID().slice(0, 6)}`;
        const profileId = "prof-rr-idle60";
        const sweepNow = new Date("2026-12-17T10:30:00.000Z");

        try {
            const mIdle = await seedRunningShared(catalog, schema, { tag: "rr-idle", providerId, profileId });
            await insertCallRow(catalog, schema, mIdle, {
                callId: "c-read-running-idle",
                executionClass: "read",
                status: "completed",
                jobTreeState: "running",
            });
            const sweepRes = await catalog.sweepStoppableToolsSandboxes({
                providerIds: [providerId],
                profileIdleTimeouts: [{ providerId, profileId, idleTimeoutSeconds: 60 }],
                limit: 16,
                now: sweepNow,
            });
            expect(sweepRes.stoppedSandboxIds).toContain(mIdle.sandboxId);
            const afterIdle = await catalog.getToolsSandbox(mIdle.sandboxId);
            expect(afterIdle.computeState).toBe("stopping");
        } finally {
            await catalog.close();
        }
    });

    it("1c. completed READ row with job_tree_state='running' does NOT block session detach", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const schema = env.cmsSchema;
        const providerId = `prov-rr-det-${crypto.randomUUID().slice(0, 6)}`;
        const profileId = "prof-rr-idle60";

        try {
            const mDetach = await seedRunningShared(catalog, schema, { tag: "rr-det", providerId, profileId });
            await insertCallRow(catalog, schema, mDetach, {
                callId: "c-read-running-det",
                executionClass: "read",
                status: "completed",
                jobTreeState: "running",
            });
            const detRes = await catalog.detachToolsSandboxSession({
                sandboxId: mDetach.sandboxId,
                sessionId: mDetach.sid,
                ownerId: OWNER_ID,
                expectedVersion: mDetach.version,
            });
            expect(["detaching", "detached"]).toContain(detRes.binding.membershipState);
        } finally {
            await catalog.close();
        }
    });

    it("2. PENDING read row still blocks idle sweep and detach, and a person's stop ends it", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const schema = env.cmsSchema;
        const providerId = `prov-rr-pend-${crypto.randomUUID().slice(0, 6)}`;
        const profileId = "prof-rr-idle60";
        const sweepNow = new Date("2026-12-17T10:30:00.000Z");

        try {
            const m = await seedRunningShared(catalog, schema, { tag: "rr-pend", providerId, profileId });
            await insertCallRow(catalog, schema, m, {
                callId: "c-read-pending",
                executionClass: "read",
                status: "pending",
                jobTreeState: "running",
            });

            // Idle sweep skips it
            const sweepRes = await catalog.sweepStoppableToolsSandboxes({
                providerIds: [providerId],
                profileIdleTimeouts: [{ providerId, profileId, idleTimeoutSeconds: 60 }],
                limit: 16,
                now: sweepNow,
            });
            expect(sweepRes.stoppedSandboxIds).not.toContain(m.sandboxId);
            expect((await catalog.getToolsSandbox(m.sandboxId)).computeState).toBe("running");

            // Detach refused with WORKSPACE_BUSY
            await expect(
                catalog.detachToolsSandboxSession({
                    sandboxId: m.sandboxId,
                    sessionId: m.sid,
                    ownerId: OWNER_ID,
                    expectedVersion: m.version,
                }),
            ).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });

            // A person's stop is never refused, and names what it ends.
            const stop = await catalog.requestToolsSandboxComputeStop({ sandboxId: m.sandboxId, expectedVersion: m.version, ownerId: OWNER_ID });
            expect([stop.sandbox.computeState, stop.endedCalls.map((c) => c.callId)]).toEqual(["stopping", ["c-read-pending"]]);
        } finally {
            await catalog.close();
        }
    });

    it("3. completed WRITE row with job_tree_state='running' still blocks idle sweep and detach, and a person's stop ends it", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const schema = env.cmsSchema;
        const providerId = `prov-rr-write-${crypto.randomUUID().slice(0, 6)}`;
        const profileId = "prof-rr-idle60";
        const sweepNow = new Date("2026-12-17T10:30:00.000Z");

        try {
            const m = await seedRunningShared(catalog, schema, { tag: "rr-write", providerId, profileId });
            await insertCallRow(catalog, schema, m, {
                callId: "c-write-running",
                executionClass: "write",
                status: "completed",
                jobTreeState: "running",
            });

            // Idle sweep skips it
            const sweepRes = await catalog.sweepStoppableToolsSandboxes({
                providerIds: [providerId],
                profileIdleTimeouts: [{ providerId, profileId, idleTimeoutSeconds: 60 }],
                limit: 16,
                now: sweepNow,
            });
            expect(sweepRes.stoppedSandboxIds).not.toContain(m.sandboxId);
            expect((await catalog.getToolsSandbox(m.sandboxId)).computeState).toBe("running");

            // Detach refused with WORKSPACE_BUSY
            await expect(
                catalog.detachToolsSandboxSession({
                    sandboxId: m.sandboxId,
                    sessionId: m.sid,
                    ownerId: OWNER_ID,
                    expectedVersion: m.version,
                }),
            ).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });

            // A person's stop is never refused, and names what it ends.
            const stop = await catalog.requestToolsSandboxComputeStop({ sandboxId: m.sandboxId, expectedVersion: m.version, ownerId: OWNER_ID });
            expect([stop.sandbox.computeState, stop.endedCalls.map((c) => c.callId)]).toEqual(["stopping", ["c-write-running"]]);
        } finally {
            await catalog.close();
        }
    });
});
