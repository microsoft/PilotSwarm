/**
 * Job 9d (IB-M2): Prevent blocked sandboxes from starving the idle sweep (Real PG16).
 *
 * Proves:
 *   1. 16 blocked running sandboxes with the oldest activity (4 running background job,
 *      4 pending call, 4 write that was cut and still runs, 4 save of a portal that reports)
 *      plus 3 free idle sandboxes with newer activity (all past idle timeout):
 *      - ONE sweep with limit=16 moves ALL 3 free sandboxes to 'stopping'.
 *      - All 16 blocked sandboxes stay 'running'.
 *      - A second sweep is a no-op (0 stopped).
 *   2. With 5,000+ historical completed/exited rows in managed_tool_calls, verifies the
 *      candidate query completes cleanly and uses indexes on managed_tool_calls
 *      (idx_managed_tool_calls_sandbox_active + idx_managed_tool_calls_sandbox_updated_at).
 */
import "../helpers/tools-sandbox-on.js";
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
    ToolsSandboxCleanupProcessor,
    ToolsSandboxManagementService,
    ToolsSandboxProviderRegistry,
} from "../../dist/index.js";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";

const TIMEOUT = 60_000;
const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "aad", subject: "user-job9d", displayName: "Job 9d User" };

describe("Job 9d (IB-M2): Blocked sandboxes must not starve sweepStoppableToolsSandboxes (Real PG16)", () => {
    it("16 oldest blocked sandboxes + 3 newer free idle sandboxes: one sweep (limit=16) stops all 3 free ones, leaves 16 running, and second sweep is a no-op", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const schema = env.cmsSchema;
        const s = `"${schema}"`;
        const providerId = `prov-j9d-${crypto.randomUUID().slice(0, 6)}`;
        const profileId = "prof-j9d-idle60";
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

        const cleanup = new ToolsSandboxCleanupProcessor({
            catalog,
            getProvider: (pid) => (pid === providerId ? stubProvider : null),
            listLocalProviderIds: () => [providerId],
        });

        try {
            const baseTime = new Date("2026-12-16T10:00:00.000Z");
            const sweepNow = new Date("2026-12-16T10:30:00.000Z"); // well past 60s idle timeout for all 19

            const createRunningShared = async (idx, activityOffsetSec) => {
                const tag = `j9d-${idx}-${crypto.randomUUID().slice(0, 6)}`;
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
                const actTs = new Date(baseTime.getTime() + activityOffsetSec * 1_000);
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
                return { sandboxId: sb.sandboxId, sid, lifetimeId: bind.lifetimeId, allocId, actTs };
            };

            const blockedIds = [];
            const freeIds = [];

            // Create 16 blocked sandboxes with OLDER timestamps (offsets 0..15s):
            //   0..3:  completed write with job_tree_state = 'running' (long build)
            //   4..7:  pending call row
            //   8..11: a write that was cut, and whose command still runs
            //   12..15: a save outside the pod
            for (let i = 0; i < 16; i += 1) {
                const m = await createRunningShared(i, i);
                blockedIds.push(m.sandboxId);
                if (i < 4) {
                    await catalog.pool.query(
                        `INSERT INTO ${s}.managed_tool_calls (
                            sandbox_id, lifetime_id, role, call_id, session_id, turn_id, source_call_id,
                            tool_name, execution_class, arguments_canonical, input_hash, pinned_context,
                            pinned_context_digest, original_allocation_id, original_start_id,
                            original_lease_epoch, status, job_tree_state, created_at, updated_at
                         ) VALUES ($1,$2,'agent',$3,$4,'t1','sc1','bash','write','{}','ih','{}'::jsonb,'pcd',$5,'st-1',1,'completed','running',$6,$6)`,
                        [m.sandboxId, m.lifetimeId, `c-run-${i}`, m.sid, m.allocId, m.actTs],
                    );
                } else if (i < 8) {
                    await catalog.pool.query(
                        `INSERT INTO ${s}.managed_tool_calls (
                            sandbox_id, lifetime_id, role, call_id, session_id, turn_id, source_call_id,
                            tool_name, execution_class, arguments_canonical, input_hash, pinned_context,
                            pinned_context_digest, original_allocation_id, original_start_id,
                            original_lease_epoch, status, job_tree_state, created_at, updated_at
                         ) VALUES ($1,$2,'agent',$3,$4,'t1','sc1','bash','write','{}','ih','{}'::jsonb,'pcd',$5,'st-1',1,'pending','running',$6,$6)`,
                        [m.sandboxId, m.lifetimeId, `c-pend-${i}`, m.sid, m.allocId, m.actTs],
                    );
                } else if (i < 12) {
                    await catalog.pool.query(
                        `INSERT INTO ${s}.managed_tool_calls (
                            sandbox_id, lifetime_id, role, call_id, session_id, turn_id, source_call_id,
                            tool_name, execution_class, arguments_canonical, input_hash, pinned_context,
                            pinned_context_digest, original_allocation_id, original_start_id,
                            original_lease_epoch, status, job_tree_state, created_at, updated_at
                         ) VALUES ($1,$2,'agent',$3,$4,'t1','sc1','bash','write','{}','ih','{}'::jsonb,'pcd',$5,'st-1',1,'failed','running',$6,$6)`,
                        [m.sandboxId, m.lifetimeId, `c-cut-${i}`, m.sid, m.allocId, m.actTs],
                    );
                } else {
                    await catalog.pool.query(
                        `INSERT INTO ${s}.checkout_writer_leases (
                            checkout_ref, sandbox_id, session_id, lifetime_id, role, holder_id,
                            call_id, allocation_id, start_id, lease_epoch, lease_state
                         ) VALUES ($1,$2,$3,$4,'control',$5,$6,NULL,NULL,1,'active')`,
                        [`chk-j9d-${i}-${crypto.randomUUID().slice(0, 6)}`, m.sandboxId, m.sid, m.lifetimeId, `portal-j9d|c-lease-${i}`, `c-lease-${i}`],
                    );
                }
            }

            // Create 3 FREE idle sandboxes with NEWER timestamps (offsets 100..102s, still 28+ min before sweepNow).
            // Seed 5,000 historical completed/exited managed_tool_calls rows across these sandboxes to check scale & index use.
            const freeMembers = [];
            for (let j = 0; j < 3; j += 1) {
                const m = await createRunningShared(100 + j, 100 + j);
                freeIds.push(m.sandboxId);
                freeMembers.push(m);
            }
            // Bulk-insert 5,000 historical completed/exited rows across the 3 free sandboxes.
            await catalog.pool.query(
                `INSERT INTO ${s}.managed_tool_calls (
                    sandbox_id, lifetime_id, role, call_id, session_id, turn_id, source_call_id,
                    tool_name, execution_class, arguments_canonical, input_hash, pinned_context,
                    pinned_context_digest, original_allocation_id, original_start_id,
                    original_lease_epoch, status, job_tree_state, created_at, updated_at
                 )
                 SELECT
                    CASE (g % 3) WHEN 0 THEN $1 WHEN 1 THEN $2 ELSE $3 END,
                    CASE (g % 3) WHEN 0 THEN $4 WHEN 1 THEN $5 ELSE $6 END,
                    'agent',
                    'c-hist-' || g::text,
                    CASE (g % 3) WHEN 0 THEN $7 WHEN 1 THEN $8 ELSE $9 END,
                    't-hist',
                    'sc-hist-' || g::text,
                    'read_file',
                    'read',
                    '{}',
                    'ih-hist',
                    '{}'::jsonb,
                    'pcd-hist',
                    CASE (g % 3) WHEN 0 THEN $10 WHEN 1 THEN $11 ELSE $12 END,
                    'st-1',
                    1,
                    'completed',
                    'exited',
                    $13::timestamptz,
                    $13::timestamptz
                   FROM generate_series(1, 5000) AS g`,
                [
                    freeMembers[0].sandboxId, freeMembers[1].sandboxId, freeMembers[2].sandboxId,
                    freeMembers[0].lifetimeId, freeMembers[1].lifetimeId, freeMembers[2].lifetimeId,
                    freeMembers[0].sid, freeMembers[1].sid, freeMembers[2].sid,
                    freeMembers[0].allocId, freeMembers[1].allocId, freeMembers[2].allocId,
                    baseTime,
                ],
            );
            await catalog.pool.query(`ANALYZE ${s}.tools_sandboxes, ${s}.session_sandbox_bindings, ${s}.managed_tool_calls, ${s}.checkout_writer_leases, ${s}.tools_sandbox_cleanup`);

            // Check real PG16 EXPLAIN (ANALYZE, BUFFERS) on the exact candidate query over 5,000+ managed_tool_calls rows.
            const { rows: planRows } = await catalog.pool.query(
                `EXPLAIN (ANALYZE, BUFFERS)
                 WITH ref_time AS (
                    SELECT COALESCE($4::timestamptz, now()) AS ts
                 )
                 SELECT sb.*
                   FROM ${s}.tools_sandboxes sb, ref_time rt
                  WHERE sb.provider_id = ANY($1::text[])
                    AND sb.compute_state = 'running'
                    AND sb.allocation_id IS NOT NULL
                    AND NOT EXISTS (
                        SELECT 1
                          FROM ${s}.session_sandbox_bindings b
                         WHERE b.sandbox_id = sb.sandbox_id
                           AND b.membership_state = 'detaching'
                    )
                    AND NOT EXISTS (
                        SELECT 1
                          FROM ${s}.managed_tool_calls c
                          JOIN ${s}.session_sandbox_bindings b
                            ON b.sandbox_id = c.sandbox_id
                           AND b.lifetime_id = c.lifetime_id
                         WHERE c.sandbox_id = sb.sandbox_id
                           AND (c.status = 'pending' OR c.job_tree_state <> 'exited')
                           AND b.membership_state IN ('active', 'detaching')
                           AND c.cancel_requested_at IS NULL
                           AND (c.status = 'pending' OR (c.execution_class = 'write' AND c.job_tree_state = 'running'))
                    )
                    AND NOT EXISTS (
                        SELECT 1
                          FROM ${s}.checkout_writer_leases l
                         WHERE l.sandbox_id = sb.sandbox_id
                           AND l.allocation_id IS NULL
                           AND l.updated_at >= now() - interval '45 seconds'
                    )
                    AND NOT EXISTS (
                        SELECT 1
                          FROM ${s}.tools_sandbox_cleanup cu
                         WHERE cu.sandbox_id = sb.sandbox_id
                           AND cu.status IN ('pending', 'in_progress')
                    )
                    AND (
                        (sb.lifetime = 'dedicated' AND EXISTS (
                            SELECT 1
                              FROM ${s}.session_sandbox_bindings b
                              JOIN ${s}.sessions sess
                                ON sess.session_id = b.session_id
                               AND sess.lifetime_id = b.lifetime_id
                             WHERE b.sandbox_id = sb.sandbox_id
                               AND b.membership_state = 'active'
                               AND sess.deleted_at IS NULL
                               AND sess.state IN ('completed', 'cancelled', 'failed')
                        ))
                        OR EXISTS (
                            SELECT 1
                              FROM jsonb_to_recordset($2::jsonb)
                                AS t(provider_id TEXT, profile_id TEXT, idle_timeout_seconds INTEGER)
                             WHERE t.provider_id = sb.provider_id
                               AND t.profile_id = sb.profile_id
                               AND t.idle_timeout_seconds >= 60
                               AND GREATEST(
                                       COALESCE(sb.last_activity_at, sb.updated_at),
                                       COALESCE(
                                           (SELECT MAX(m.updated_at)
                                              FROM ${s}.managed_tool_calls m
                                             WHERE m.sandbox_id = sb.sandbox_id
                                               AND NOT (m.role = 'control' AND m.execution_class = 'read')),
                                           COALESCE(sb.last_activity_at, sb.updated_at)
                                       )
                                   ) + (t.idle_timeout_seconds * interval '1 second') <= rt.ts
                        )
                    )
                  ORDER BY COALESCE(sb.last_activity_at, sb.updated_at) ASC, sb.sandbox_id ASC
                  LIMIT $3
                  FOR UPDATE OF sb SKIP LOCKED`,
                [
                    [providerId],
                    JSON.stringify([{ provider_id: providerId, profile_id: profileId, idle_timeout_seconds: 60 }]),
                    16,
                    sweepNow,
                ],
            );
            const planText = planRows.map((r) => r["QUERY PLAN"]).join("\n");
            expect(planText, "Must NOT Seq Scan managed_tool_calls").not.toContain("Seq Scan on managed_tool_calls");
            expect(planText, "Must use partial index idx_managed_tool_calls_sandbox_active").toContain("idx_managed_tool_calls_sandbox_active");
            expect(planText, "Must use index idx_managed_tool_calls_sandbox_updated_at").toContain("idx_managed_tool_calls_sandbox_updated_at");

            // ONE sweep with limit=16 MUST reach and stop ALL 3 free sandboxes despite the 16 older blocked ones!
            const sweep1 = await cleanup.sweepIdleSandboxes({ limit: 16, now: sweepNow });
            expect(sweep1.stoppedSandboxIds.sort()).toEqual([...freeIds].sort());

            // Verify all 3 free sandboxes are 'stopping' and all 16 blocked sandboxes stayed 'running'.
            for (const id of freeIds) {
                expect((await catalog.getToolsSandbox(id))?.computeState).toBe("stopping");
            }
            for (const id of blockedIds) {
                expect((await catalog.getToolsSandbox(id))?.computeState).toBe("running");
            }

            // Second sweep MUST be a no-op (0 stopped).
            const sweep2 = await cleanup.sweepIdleSandboxes({ limit: 16, now: sweepNow });
            expect(sweep2.stoppedSandboxIds).toEqual([]);
        } finally {
            await catalog.close();
        }
    });

    it("D9c-m1 (PG16): leftover pending & running-job rows from an already-revoked member (upgraded DB from earlier head) do NOT block manual stop or idle stop", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const schema = env.cmsSchema;
        const s = `"${schema}"`;
        const providerId = `prov-d9cm1-${crypto.randomUUID().slice(0, 6)}`;
        const profileId = "prof-d9cm1-idle60";
        const profileRevision = "r1";
        const PRINCIPAL = { subject: "user-job9d", provider: "aad", email: "user-job9d@example.invalid" };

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

            const setupUpgradedShared = async (tag) => {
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
                // Simulate member A already revoked on an earlier head with leftover pending + running rows!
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
                     ) VALUES
                        ($1,$2,'agent','c-leftover-pend',$3,'t1','sc1','bash','write','{}','ih1','{}'::jsonb,'pcd1',$4,'st-1',1,'pending','running',$5,$5),
                        ($1,$2,'agent','c-leftover-job',$3,'t1','sc2','bash','write','{}','ih2','{}'::jsonb,'pcd2',$4,'st-1',1,'completed','running',$5,$5)`,
                    [sb.sandboxId, bindA.lifetimeId, sidA, allocId, oldTs],
                );
                return sb.sandboxId;
            };

            // 1. Manual stop succeeds despite already-revoked member A's leftover pending & running-job rows.
            const sbManualId = await setupUpgradedShared(`d9cm1-man-${crypto.randomUUID().slice(0, 6)}`);
            const sbManual = await catalog.getToolsSandbox(sbManualId);
            const manualRes = await mgmt.stopToolsSandboxCompute(PRINCIPAL, {
                sandboxId: sbManualId, version: sbManual.version,
            });
            expect(manualRes.state).toBe("stopping");

            // 2. Idle stop fires despite already-revoked member A's leftover pending & running-job rows.
            const sbIdleId = await setupUpgradedShared(`d9cm1-idl-${crypto.randomUUID().slice(0, 6)}`);
            const idleRes = await cleanup.sweepIdleSandboxes({ limit: 16, now: sweepNow });
            expect(idleRes.stoppedSandboxIds).toContain(sbIdleId);
            expect((await catalog.getToolsSandbox(sbIdleId))?.computeState).toBe("stopping");
        } finally {
            await catalog.close();
        }
    });
});
