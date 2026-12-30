import { describe, it, expect } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { schemaSnapshot, snapshotDifferences } from "../helpers/schema-snapshot.js";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { runMigrations } from "../../src/pg-migrator.ts";

const getEnv = useSuiteEnv(import.meta.url);
const CMS_LOCK_SEED = 0x63_6d_73;
const SYSTEM_REF = "pilotswarm/tools-sandbox-cleanup";
const TIMEOUT = 180_000;

function qId(schema) {
    return `"${String(schema).replace(/"/g, '""')}"`;
}

function pgPoolConfig(connectionString) {
    const parsed = new URL(connectionString);
    const sslMode = (parsed.searchParams.get("sslmode") ?? "").toLowerCase();
    const relaxSsl = sslMode === "require" || sslMode === "prefer";
    if (relaxSsl) parsed.searchParams.delete("sslmode");
    return {
        connectionString: parsed.toString(),
        max: 4,
        ...(relaxSsl ? { ssl: { rejectUnauthorized: false } } : {}),
    };
}

async function expectSqlState(promise, sqlState, messagePattern) {
    let caught = null;
    try {
        await promise;
    } catch (error) {
        caught = error;
    }
    expect(caught, `expected SQLSTATE ${sqlState}`).not.toBeNull();
    expect(caught.code, caught.message).toBe(sqlState);
    if (messagePattern) expect(caught.message).toMatch(messagePattern);
    return caught;
}

async function seedWorkflowDefinitionAndRun(pool, schema, {
    workflowSessionId,
    parentSessionId,
    runId,
    status = "running",
    pausedFrom = null,
    systemRef = null,
    systemVersion = systemRef ? "1.0.0" : null,
    systemYamlSha256 = systemRef ? "yamlsha" : null,
    systemManagerLifetimeId = systemRef ? "lt-mgr-1" : null,
}) {
    const s = qId(schema);
    await pool.query(
        `INSERT INTO ${s}.workflow_definitions
            (workflow_session_id, parent_session_id, api_version, semver, state, current_revision,
             published_revision, published_yaml_sha256, published_ir_sha256, published_at, notify_parent)
         VALUES ($1, $2, 'pilotswarm.dev/v1', '1.0.0', 'published', 1, 1, 'yamlsha', 'irsha', now(), TRUE)`,
        [workflowSessionId, parentSessionId],
    );
    await pool.query(
        `INSERT INTO ${s}.workflow_revisions
            (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, name, semver, ir, ir_sha256, actor)
         VALUES ($1, 1, 'apiVersion: pilotswarm.dev/v1', 'yamlsha', TRUE, '[]', 'cleanup', '1.0.0', '{}', 'irsha', '{"kind":"system"}')`,
        [workflowSessionId],
    );
    const finishedAt = ["completed", "failed", "cancelled", "stopped"].includes(status) ? new Date().toISOString() : null;
    await pool.query(
        `INSERT INTO ${s}.workflow_runs
            (run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256, inputs,
             controller_instance_id, status, paused_from, finished_at, start_operation_id, kv, kv_revision,
             system_ref, system_version, system_yaml_sha256, system_manager_lifetime_id)
         VALUES ($1, $2, 'live', 1, 'yamlsha', 'irsha', '{}', $3, $4, $5, $6, $7, '{}', 1, $8, $9, $10, $11)`,
        [
            runId, workflowSessionId, `ctrl-${runId}`, status, pausedFrom, finishedAt, `op-${runId}`,
            systemRef, systemVersion, systemYamlSha256, systemManagerLifetimeId,
        ],
    );
}

describe("migration 0119: tools_sandbox_cleanup_workflow control row, marker, attestation, singleton index, and delete guard", () => {
    it("registers 0119 with autocommit steps, escapes quoted schemas, upgrades idempotently, and matches fresh install", { timeout: TIMEOUT }, async () => {
        const quotedMigs = CMS_MIGRATIONS('pilot"swarm');
        const m119Quoted = quotedMigs.find((m) => m.version === "0119");
        expect(m119Quoted, "migration 0119 must be registered").toBeDefined();
        expect(m119Quoted.name).toBe("tools_sandbox_cleanup_workflow");
        expect(Array.isArray(m119Quoted.steps) && m119Quoted.steps.length > 0).toBe(true);
        const joinedQuoted = m119Quoted.steps.join("\n");
        expect(joinedQuoted).toContain('"pilot""swarm".');
        expect(joinedQuoted).not.toContain('"pilot"swarm"');
        expect(joinedQuoted).toMatch(/SET LOCAL lock_timeout/i);

        const pool = new pg.Pool(pgPoolConfig(getEnv().store));
        const tag = randomUUID().replaceAll("-", "").slice(0, 10);
        const upgraded = `syswf0119_${tag}_u`;
        const fresh = `syswf0119_${tag}_f`;
        const quotedSchema = `syswf0119_q"${tag}`;
        const query = (sql, params) => pool.query(sql, params);

        try {
            // Upgrade from 0117 -> 0119.
            await runMigrations(
                pool,
                upgraded,
                CMS_MIGRATIONS(upgraded).filter((m) => m.version <= "0117"),
                CMS_LOCK_SEED,
            );
            const applied = await runMigrations(
                pool,
                upgraded,
                CMS_MIGRATIONS(upgraded).filter((m) => m.version <= "0119"),
                CMS_LOCK_SEED,
            );
            expect(applied).toContain("0119");

            const afterUpgrade = await schemaSnapshot(query, upgraded);

            // Re-running every step directly is idempotent and leaves catalog state identical.
            const m119 = CMS_MIGRATIONS(upgraded).find((m) => m.version === "0119");
            for (const step of m119.steps) {
                await pool.query(step);
            }
            const afterRerun = await schemaSnapshot(query, upgraded);
            expect(snapshotDifferences(afterUpgrade, afterRerun)).toEqual({});

            // Fresh install up to 0119 matches upgraded catalog shape.
            await runMigrations(
                pool,
                fresh,
                CMS_MIGRATIONS(fresh).filter((m) => m.version <= "0119"),
                CMS_LOCK_SEED,
            );
            const freshSnap = await schemaSnapshot(query, fresh);
            const { data: _d1, ...upgradedCatalog } = afterUpgrade;
            const { data: _d2, ...freshCatalog } = freshSnap;
            expect(snapshotDifferences(upgradedCatalog, freshCatalog)).toEqual({});

            // Quote-bearing schema executes migration 0119 steps cleanly and idempotently.
            const qs = qId(quotedSchema);
            await pool.query(`CREATE SCHEMA ${qs}`);
            await pool.query(`CREATE TABLE ${qs}.sessions (session_id TEXT PRIMARY KEY, parent_session_id TEXT, is_system BOOLEAN DEFAULT FALSE, group_id TEXT, root_session_id TEXT, visibility TEXT DEFAULT 'private', session_kind TEXT NOT NULL DEFAULT 'agent', creation_config JSONB, lifetime_id TEXT NOT NULL DEFAULT gen_random_uuid()::text, state TEXT DEFAULT 'pending', deleted_at TIMESTAMPTZ, updated_at TIMESTAMPTZ DEFAULT now())`);
            await pool.query(`CREATE TABLE ${qs}.session_workflow_definitions (owner_session_id TEXT, deleted_at TIMESTAMPTZ, deleted_by TEXT, updated_at TIMESTAMPTZ)`);
            await pool.query(`CREATE TABLE ${qs}.workflow_runs (run_id TEXT PRIMARY KEY, workflow_session_id TEXT, mode TEXT NOT NULL DEFAULT 'live', status TEXT NOT NULL DEFAULT 'admitted', paused_from TEXT, terminal_error TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ, finished_at TIMESTAMPTZ)`);
            await pool.query(`CREATE TABLE ${qs}.workflow_node_executions (run_id TEXT, state TEXT, outcome TEXT, result_kind TEXT, error TEXT, output TEXT, winner TEXT, completed_at TIMESTAMPTZ)`);
            await pool.query(`CREATE TABLE ${qs}.session_sandbox_bindings (session_id TEXT, lifetime_id TEXT, kind TEXT, sandbox_id TEXT, membership_state TEXT, PRIMARY KEY (session_id, lifetime_id))`);
            await pool.query(`CREATE TABLE ${qs}.session_metric_summaries (session_id TEXT PRIMARY KEY, parent_session_id TEXT, updated_at TIMESTAMPTZ DEFAULT now())`);
            await pool.query(`CREATE FUNCTION ${qs}.workflow_record_terminal_outcome(TEXT) RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN END $$`);
            const m119Q = CMS_MIGRATIONS(quotedSchema).find((m) => m.version === "0119");
            for (const step of m119Q.steps) {
                await pool.query(step);
            }
            for (const step of m119Q.steps) {
                await pool.query(step);
            }
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(upgraded)} CASCADE`).catch(() => {});
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(fresh)} CASCADE`).catch(() => {});
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(quotedSchema)} CASCADE`).catch(() => {});
            await pool.end();
        }
    });

    it("enforces rev-3 control row, immutable marker and attestation, singleton active-run index, active-run delete guard, and owner-ended cascade", { timeout: TIMEOUT }, async () => {
        const pool = new pg.Pool(pgPoolConfig(getEnv().store));
        const tag = randomUUID().replaceAll("-", "").slice(0, 10);
        const schema = `syswf0119_beh_${tag}`;
        const s = qId(schema);

        try {
            await runMigrations(
                pool,
                schema,
                CMS_MIGRATIONS(schema).filter((m) => m.version <= "0119"),
                CMS_LOCK_SEED,
            );

            // 1. system_workflow_control has exactly the rev-3 Control row columns (no manager_lifetime_id, no actor).
            const { rows: ctrlCols } = await pool.query(
                `SELECT column_name
                   FROM information_schema.columns
                  WHERE table_schema = $1
                    AND table_name = 'system_workflow_control'
                  ORDER BY ordinal_position`,
                [schema],
            );
            expect(ctrlCols.map((r) => r.column_name)).toEqual([
                "ref",
                "min_version",
                "min_version_sha256",
                "hold_kind",
                "hold_run_id",
                "hold_lifetime_id",
                "hold_at",
                "last_pass",
                "pass_count",
                "providerless_pass_count",
            ]);

            // Valid control row insert without hold; counters default to 0.
            const passSummary = {
                at: "2026-12-19T00:00:00.000Z",
                observed: 0,
                stopped: 0,
                claimed: 1,
                completed: 1,
                failed: 0,
                deferred: 0,
                workerHasProvider: true,
                openOver5m: 0,
                oldestOpenSeconds: null,
            };
            await pool.query(
                `INSERT INTO ${s}.system_workflow_control
                    (ref, min_version, min_version_sha256, last_pass)
                 VALUES ($1, '1.0.0', 'abc123', $2::jsonb)`,
                [SYSTEM_REF, JSON.stringify(passSummary)],
            );
            const { rows: [ctrlInit] } = await pool.query(
                `SELECT pass_count, providerless_pass_count FROM ${s}.system_workflow_control WHERE ref = $1`,
                [SYSTEM_REF],
            );
            expect(Number(ctrlInit.pass_count)).toBe(0);
            expect(Number(ctrlInit.providerless_pass_count)).toBe(0);

            // Negative counter, partial hold, and invalid hold_kind are refused.
            await expectSqlState(
                pool.query(`UPDATE ${s}.system_workflow_control SET pass_count = -1 WHERE ref = $1`, [SYSTEM_REF]),
                "23514",
            );
            await expectSqlState(
                pool.query(`UPDATE ${s}.system_workflow_control SET providerless_pass_count = -1 WHERE ref = $1`, [SYSTEM_REF]),
                "23514",
            );
            await expectSqlState(
                pool.query(`UPDATE ${s}.system_workflow_control SET hold_kind = 'stop' WHERE ref = $1`, [SYSTEM_REF]),
                "23514",
            );
            await expectSqlState(
                pool.query(
                    `UPDATE ${s}.system_workflow_control
                        SET hold_kind = 'pause', hold_run_id = 'r1', hold_lifetime_id = 'lt-mgr-1', hold_at = now()
                      WHERE ref = $1`,
                    [SYSTEM_REF],
                ),
                "23514",
            );
            // Complete hold and counter bump succeed.
            await pool.query(
                `UPDATE ${s}.system_workflow_control
                    SET hold_kind = 'stop', hold_run_id = 'r1', hold_lifetime_id = 'lt-mgr-1', hold_at = now(),
                        pass_count = pass_count + 3, providerless_pass_count = providerless_pass_count + 1
                  WHERE ref = $1`,
                [SYSTEM_REF],
            );

            // 2. Seed a system parent (Sandbox Manager) and Workflow sessions.
            const managerId = `mgr-${tag}`;
            const wf1Id = `wf-marked-1-${tag}`;
            const wf2Id = `wf-marked-2-${tag}`;
            const wf3Id = `wf-marked-3-${tag}`;
            const wfOtherRefId = `wf-other-ref-${tag}`;
            const unmarkedWfId = `wf-plain-${tag}`;
            const run1Id = `run-marked-1-${tag}`;
            const run2Id = `run-marked-2-${tag}`;
            const run3Id = `run-marked-3-${tag}`;
            const runOtherRefId = `run-other-ref-${tag}`;
            const unmarkedRunId = `run-plain-${tag}`;

            await pool.query(
                `SELECT ${s}.cms_create_session($1, NULL, NULL, NULL, TRUE, 'sandbox-manager', NULL, NULL, NULL, NULL)`,
                [managerId],
            );

            // Marked Workflow sessions created via 4-arg cms_create_workflow_session.
            for (const [id, ref] of [
                [wf1Id, SYSTEM_REF],
                [wf2Id, SYSTEM_REF],
                [wf3Id, SYSTEM_REF],
                [wfOtherRefId, "pilotswarm/other-system-workflow"],
            ]) {
                const { rows: [c] } = await pool.query(
                    `SELECT ${s}.cms_create_workflow_session($1, $2, '{}'::jsonb, $3) AS created`,
                    [id, managerId, ref],
                );
                expect(c.created).toBe(true);
            }

            // Unmarked Workflow session created via legacy 3-arg cms_create_workflow_session.
            const { rows: [cPlain] } = await pool.query(
                `SELECT ${s}.cms_create_workflow_session($1, $2, '{}'::jsonb) AS created`,
                [unmarkedWfId, managerId],
            );
            expect(cPlain.created).toBe(true);

            // 3. Partial attestation on workflow_runs is refused.
            await expectSqlState(
                seedWorkflowDefinitionAndRun(pool, schema, {
                    workflowSessionId: wf1Id,
                    parentSessionId: managerId,
                    runId: `bad-att-${tag}`,
                    systemRef: SYSTEM_REF,
                    systemVersion: null,
                    systemYamlSha256: "yamlsha",
                    systemManagerLifetimeId: "lt-mgr-1",
                }),
                "23514",
            );
            // Clean up definition/revision from the failed run insert above.
            await pool.query(`DELETE FROM ${s}.workflow_revisions WHERE workflow_session_id = $1`, [wf1Id]);
            await pool.query(`DELETE FROM ${s}.workflow_definitions WHERE workflow_session_id = $1`, [wf1Id]);

            // Admit run1 (active marked live run) and unmarkedRun.
            await seedWorkflowDefinitionAndRun(pool, schema, {
                workflowSessionId: wf1Id,
                parentSessionId: managerId,
                runId: run1Id,
                status: "running",
                systemRef: SYSTEM_REF,
            });
            await seedWorkflowDefinitionAndRun(pool, schema, {
                workflowSessionId: unmarkedWfId,
                parentSessionId: managerId,
                runId: unmarkedRunId,
                status: "running",
                systemRef: null,
            });

            // 4. Immutability of sessions.system_ref.
            await expectSqlState(
                pool.query(`UPDATE ${s}.sessions SET system_ref = NULL WHERE session_id = $1`, [wf1Id]),
                "23514",
                /SYSTEM_WORKFLOW_LOCKED/,
            );
            await expectSqlState(
                pool.query(`UPDATE ${s}.sessions SET system_ref = 'pilotswarm/other' WHERE session_id = $1`, [wf1Id]),
                "23514",
                /SYSTEM_WORKFLOW_LOCKED/,
            );
            await expectSqlState(
                pool.query(`UPDATE ${s}.sessions SET system_ref = $2 WHERE session_id = $1`, [unmarkedWfId, SYSTEM_REF]),
                "23514",
                /SYSTEM_WORKFLOW_LOCKED/,
            );
            await expectSqlState(
                pool.query(
                    `INSERT INTO ${s}.sessions (session_id, session_kind, system_ref)
                     VALUES ($1, 'agent', $2)`,
                    [`agent-bad-${tag}`, SYSTEM_REF],
                ),
                "23514",
            );
            await pool.query(`UPDATE ${s}.sessions SET state = 'running', updated_at = now() WHERE session_id = $1`, [wf1Id]);

            // 5. Immutability of workflow_runs marker and all three attestation columns.
            for (const [col, val] of [
                ["system_ref", null],
                ["system_ref", "pilotswarm/other"],
                ["system_version", "2.0.0"],
                ["system_yaml_sha256", "other-sha"],
                ["system_manager_lifetime_id", "lt-mgr-2"],
            ]) {
                await expectSqlState(
                    pool.query(`UPDATE ${s}.workflow_runs SET ${col} = $2 WHERE run_id = $1`, [run1Id, val]),
                    "23514",
                    /SYSTEM_WORKFLOW_LOCKED/,
                );
            }
            await expectSqlState(
                pool.query(
                    `UPDATE ${s}.workflow_runs
                        SET system_ref = $2, system_version = '1.0.0', system_yaml_sha256 = 'yamlsha', system_manager_lifetime_id = 'lt-mgr-1'
                      WHERE run_id = $1`,
                    [unmarkedRunId, SYSTEM_REF],
                ),
                "23514",
                /SYSTEM_WORKFLOW_LOCKED/,
            );
            await pool.query(`UPDATE ${s}.workflow_runs SET updated_at = now() WHERE run_id = $1`, [run1Id]);

            // 6. Partial unique index workflow_runs_one_active_system:
            //    a second active live run for the same system_ref fails (including while run1 is paused).
            await expectSqlState(
                seedWorkflowDefinitionAndRun(pool, schema, {
                    workflowSessionId: wf2Id,
                    parentSessionId: managerId,
                    runId: run2Id,
                    status: "admitted",
                    systemRef: SYSTEM_REF,
                }),
                "23505",
            );
            await pool.query(`DELETE FROM ${s}.workflow_revisions WHERE workflow_session_id = $1`, [wf2Id]);
            await pool.query(`DELETE FROM ${s}.workflow_definitions WHERE workflow_session_id = $1`, [wf2Id]);

            // Still blocked while run1 is paused.
            await pool.query(
                `UPDATE ${s}.workflow_runs SET status = 'paused', paused_from = 'running' WHERE run_id = $1`,
                [run1Id],
            );
            await expectSqlState(
                seedWorkflowDefinitionAndRun(pool, schema, {
                    workflowSessionId: wf2Id,
                    parentSessionId: managerId,
                    runId: run2Id,
                    status: "admitted",
                    systemRef: SYSTEM_REF,
                }),
                "23505",
            );
            await pool.query(`DELETE FROM ${s}.workflow_revisions WHERE workflow_session_id = $1`, [wf2Id]);
            await pool.query(`DELETE FROM ${s}.workflow_definitions WHERE workflow_session_id = $1`, [wf2Id]);

            // A different system_ref can still have its own active live run concurrently.
            await seedWorkflowDefinitionAndRun(pool, schema, {
                workflowSessionId: wfOtherRefId,
                parentSessionId: managerId,
                runId: runOtherRefId,
                status: "running",
                systemRef: "pilotswarm/other-system-workflow",
            });

            // 7. Soft-delete guard: refused while marked run is active (paused or running), allowed after it ends!
            await expectSqlState(
                pool.query(`UPDATE ${s}.sessions SET deleted_at = now() WHERE session_id = $1`, [wf1Id]),
                "23514",
                /SYSTEM_WORKFLOW_LOCKED/,
            );
            await expectSqlState(
                pool.query(`SELECT ${s}.cms_soft_delete_session($1)`, [wf1Id]),
                "23514",
                /SYSTEM_WORKFLOW_LOCKED/,
            );
            const { rows: [stillLive] } = await pool.query(
                `SELECT deleted_at FROM ${s}.sessions WHERE session_id = $1`,
                [wf1Id],
            );
            expect(stillLive.deleted_at).toBeNull();

            // End run1 -> soft delete of wf1 is now allowed even while managerId is still live (Sweeper path),
            // AND a new active marked run (run2) can now be admitted for SYSTEM_REF!
            await pool.query(
                `UPDATE ${s}.workflow_runs
                    SET status = 'completed', paused_from = NULL, finished_at = now(), updated_at = now()
                  WHERE run_id = $1`,
                [run1Id],
            );
            await pool.query(`SELECT ${s}.cms_soft_delete_session($1)`, [wf1Id]);
            const { rows: [wf1After] } = await pool.query(
                `SELECT deleted_at FROM ${s}.sessions WHERE session_id = $1`,
                [wf1Id],
            );
            expect(wf1After.deleted_at).not.toBeNull();

            // Now run2 succeeds on the partial unique index!
            await seedWorkflowDefinitionAndRun(pool, schema, {
                workflowSessionId: wf2Id,
                parentSessionId: managerId,
                runId: run2Id,
                status: "running",
                systemRef: SYSTEM_REF,
            });

            // Unmarked Workflow session can still be soft-deleted directly while active.
            await pool.query(`SELECT ${s}.cms_soft_delete_session($1)`, [unmarkedWfId]);
            const { rows: [unmarkedAfter] } = await pool.query(
                `SELECT deleted_at FROM ${s}.sessions WHERE session_id = $1`,
                [unmarkedWfId],
            );
            expect(unmarkedAfter.deleted_at).not.toBeNull();

            // 8. Owner-ended cascade: archiving the live manager cancels active marked run2 FIRST,
            //    so soft-deleting wf2 succeeds without tripping the guard, and the control row stays intact.
            await pool.query(
                `SELECT ${s}.cms_archive_system_session_for_restart($1, 'cancelled', 'restart')`,
                [managerId],
            );
            const { rows: [cascaded] } = await pool.query(
                `SELECT s.deleted_at, d.state AS def_state, r.status AS run_status
                   FROM ${s}.sessions s
                   JOIN ${s}.workflow_definitions d ON d.workflow_session_id = s.session_id
                   JOIN ${s}.workflow_runs r ON r.workflow_session_id = s.session_id
                  WHERE s.session_id = $1`,
                [wf2Id],
            );
            expect(cascaded.deleted_at).not.toBeNull();
            expect(cascaded.def_state).toBe("deleted");
            expect(cascaded.run_status).toBe("cancelled");

            // After manager archive cancels run2, a subsequent run3 can be admitted on a fresh manager lifetime.
            await seedWorkflowDefinitionAndRun(pool, schema, {
                workflowSessionId: wf3Id,
                parentSessionId: managerId,
                runId: run3Id,
                status: "admitted",
                systemRef: SYSTEM_REF,
                systemManagerLifetimeId: "lt-mgr-2",
            });

            // Control row survives manager archival untouched.
            const { rows: [ctrlAfter] } = await pool.query(
                `SELECT ref, min_version, hold_kind, last_pass, pass_count, providerless_pass_count
                   FROM ${s}.system_workflow_control
                  WHERE ref = $1`,
                [SYSTEM_REF],
            );
            expect(ctrlAfter.ref).toBe(SYSTEM_REF);
            expect(ctrlAfter.min_version).toBe("1.0.0");
            expect(ctrlAfter.hold_kind).toBe("stop");
            expect(ctrlAfter.last_pass).toEqual(passSummary);
            expect(Number(ctrlAfter.pass_count)).toBe(3);
            expect(Number(ctrlAfter.providerless_pass_count)).toBe(1);
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(schema)} CASCADE`).catch(() => {});
            await pool.end();
        }
    });

    it("round-3 fix (a): manager archive cascade cancels active running (with pending visit) and paused marked runs before soft-deleting their sessions, while direct soft delete stays refused", { timeout: TIMEOUT }, async () => {
        const pool = new pg.Pool(pgPoolConfig(getEnv().store));
        const tag = randomUUID().replaceAll("-", "").slice(0, 10);
        const schema = `syswf0119_casc_${tag}`;
        const s = qId(schema);

        try {
            await runMigrations(
                pool,
                schema,
                CMS_MIGRATIONS(schema).filter((m) => m.version <= "0119"),
                CMS_LOCK_SEED,
            );

            await pool.query(
                `INSERT INTO ${s}.system_workflow_control (ref, min_version, min_version_sha256)
                 VALUES ($1, '1.0.0', 'yamlsha')`,
                [SYSTEM_REF],
            );

            // Case 1: active running marked run with a pending workflow_node_executions row.
            const mgr1 = `mgr-run-${tag}`;
            const wf1 = `wf-run-${tag}`;
            const run1 = `run-active-${tag}`;
            const exec1 = `exec-${tag}`;
            await pool.query(
                `SELECT ${s}.cms_create_session($1, NULL, NULL, NULL, TRUE, 'sandbox-manager', NULL, NULL, NULL, NULL)`,
                [mgr1],
            );
            await pool.query(
                `SELECT ${s}.cms_create_workflow_session($1, $2, '{}'::jsonb, $3)`,
                [wf1, mgr1, SYSTEM_REF],
            );
            await seedWorkflowDefinitionAndRun(pool, schema, {
                workflowSessionId: wf1,
                parentSessionId: mgr1,
                runId: run1,
                status: "running",
                systemRef: SYSTEM_REF,
            });
            await pool.query(
                `INSERT INTO ${s}.workflow_node_executions
                    (node_execution_id, run_id, scope_id, node_id, ordinal, node_type,
                     input, input_sha256, state, kv_revision)
                 VALUES ($1, $2, 'root', 'pass', 1, 'script', '{}', 'inpsha', 'pending', 1)`,
                [exec1, run1],
            );

            // Direct soft delete while active is refused.
            await expectSqlState(
                pool.query(`UPDATE ${s}.sessions SET deleted_at = now() WHERE session_id = $1`, [wf1]),
                "23514",
                /SYSTEM_WORKFLOW_LOCKED/,
            );

            // Archiving the manager cancels the active run + pending visit first, then soft-deletes the session.
            await pool.query(
                `SELECT ${s}.cms_archive_system_session_for_restart($1, 'completed', 'manager restart')`,
                [mgr1],
            );
            const { rows: [after1] } = await pool.query(
                `SELECT s.deleted_at, d.state AS def_state, r.status AS run_status, r.finished_at,
                        n.state AS node_state, n.outcome AS node_outcome, n.winner AS node_winner
                   FROM ${s}.sessions s
                   JOIN ${s}.workflow_definitions d ON d.workflow_session_id = s.session_id
                   JOIN ${s}.workflow_runs r ON r.workflow_session_id = s.session_id
                   JOIN ${s}.workflow_node_executions n ON n.run_id = r.run_id
                  WHERE s.session_id = $1`,
                [wf1],
            );
            expect(after1.deleted_at).not.toBeNull();
            expect(after1.def_state).toBe("deleted");
            expect(after1.run_status).toBe("cancelled");
            expect(after1.finished_at).not.toBeNull();
            expect(after1.node_state).toBe("completed");
            expect(after1.node_outcome).toBe("cancelled");
            expect(after1.node_winner).toBe("delete");

            // Case 2: active paused marked run under a manager archived with disposition 'failed' (hard_delete).
            const mgr2 = `mgr-paused-${tag}`;
            const wf2 = `wf-paused-${tag}`;
            const run2 = `run-paused-${tag}`;
            await pool.query(
                `SELECT ${s}.cms_create_session($1, NULL, NULL, NULL, TRUE, 'sandbox-manager', NULL, NULL, NULL, NULL)`,
                [mgr2],
            );
            await pool.query(
                `SELECT ${s}.cms_create_workflow_session($1, $2, '{}'::jsonb, $3)`,
                [wf2, mgr2, SYSTEM_REF],
            );
            await seedWorkflowDefinitionAndRun(pool, schema, {
                workflowSessionId: wf2,
                parentSessionId: mgr2,
                runId: run2,
                status: "paused",
                pausedFrom: "running",
                systemRef: SYSTEM_REF,
            });

            // Direct soft delete while paused is refused.
            await expectSqlState(
                pool.query(`SELECT ${s}.cms_soft_delete_session($1)`, [wf2]),
                "23514",
                /SYSTEM_WORKFLOW_LOCKED/,
            );

            // Manager archive cancels paused run (clearing paused_from) and soft-deletes wf2.
            await pool.query(
                `SELECT ${s}.cms_archive_system_session_for_restart($1, 'failed', 'hard delete')`,
                [mgr2],
            );
            const { rows: [after2] } = await pool.query(
                `SELECT s.deleted_at, d.state AS def_state, r.status AS run_status, r.paused_from, r.finished_at
                   FROM ${s}.sessions s
                   JOIN ${s}.workflow_definitions d ON d.workflow_session_id = s.session_id
                   JOIN ${s}.workflow_runs r ON r.workflow_session_id = s.session_id
                  WHERE s.session_id = $1`,
                [wf2],
            );
            expect(after2.deleted_at).not.toBeNull();
            expect(after2.def_state).toBe("deleted");
            expect(after2.run_status).toBe("cancelled");
            expect(after2.paused_from).toBeNull();
            expect(after2.finished_at).not.toBeNull();

            // Control row survives both manager archives.
            const { rows: ctrlRows } = await pool.query(
                `SELECT ref FROM ${s}.system_workflow_control WHERE ref = $1`,
                [SYSTEM_REF],
            );
            expect(ctrlRows).toHaveLength(1);
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(schema)} CASCADE`).catch(() => {});
            await pool.end();
        }
    });
});

describe("migration 0121: tools_sandbox_cleanup_guard_text static delete-guard refusal", () => {
    const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

    it("registers 0121, escapes quoted schemas, upgrades 0119 -> 0121 idempotently, and matches fresh install", { timeout: TIMEOUT }, async () => {
        const quotedMigs = CMS_MIGRATIONS('pilot"swarm');
        const m121Quoted = quotedMigs.find((m) => m.version === "0121");
        expect(m121Quoted, "migration 0121 must be registered").toBeDefined();
        expect(m121Quoted.name).toBe("tools_sandbox_cleanup_guard_text");
        expect(typeof m121Quoted.sql).toBe("string");
        expect(m121Quoted.sql).toContain('"pilot""swarm".');
        expect(m121Quoted.sql).not.toContain('"pilot"swarm"');
        expect(m121Quoted.sql).toMatch(/SET LOCAL lock_timeout/i);

        const pool = new pg.Pool(pgPoolConfig(getEnv().store));
        const tag = randomUUID().replaceAll("-", "").slice(0, 10);
        const upgraded = `syswf0121_${tag}_u`;
        const fresh = `syswf0121_${tag}_f`;
        const quotedSchema = `syswf0121_q"${tag}`;
        const query = (sql, params) => pool.query(sql, params);

        try {
            await runMigrations(
                pool,
                upgraded,
                CMS_MIGRATIONS(upgraded).filter((m) => m.version <= "0119"),
                CMS_LOCK_SEED,
            );
            const applied = await runMigrations(
                pool,
                upgraded,
                CMS_MIGRATIONS(upgraded).filter((m) => m.version <= "0121"),
                CMS_LOCK_SEED,
            );
            expect(applied).toContain("0121");

            const afterUpgrade = await schemaSnapshot(query, upgraded);

            // Re-running 0121 SQL directly is idempotent and leaves catalog state identical.
            const m121 = CMS_MIGRATIONS(upgraded).find((m) => m.version === "0121");
            await pool.query(m121.sql);
            const afterRerun = await schemaSnapshot(query, upgraded);
            expect(snapshotDifferences(afterUpgrade, afterRerun)).toEqual({});

            // Fresh install up to 0121 matches upgraded catalog shape.
            await runMigrations(
                pool,
                fresh,
                CMS_MIGRATIONS(fresh).filter((m) => m.version <= "0121"),
                CMS_LOCK_SEED,
            );
            const freshSnap = await schemaSnapshot(query, fresh);
            const { data: _d1, ...upgradedCatalog } = afterUpgrade;
            const { data: _d2, ...freshCatalog } = freshSnap;
            expect(snapshotDifferences(upgradedCatalog, freshCatalog)).toEqual({});

            // Quote-bearing schema executes 0119 + 0121 cleanly and idempotently.
            const qs = qId(quotedSchema);
            await pool.query(`CREATE SCHEMA ${qs}`);
            await pool.query(`CREATE TABLE ${qs}.sessions (session_id TEXT PRIMARY KEY, parent_session_id TEXT, is_system BOOLEAN DEFAULT FALSE, group_id TEXT, root_session_id TEXT, visibility TEXT DEFAULT 'private', session_kind TEXT NOT NULL DEFAULT 'agent', creation_config JSONB, lifetime_id TEXT NOT NULL DEFAULT gen_random_uuid()::text, state TEXT DEFAULT 'pending', deleted_at TIMESTAMPTZ, updated_at TIMESTAMPTZ DEFAULT now())`);
            await pool.query(`CREATE TABLE ${qs}.session_workflow_definitions (owner_session_id TEXT, deleted_at TIMESTAMPTZ, deleted_by TEXT, updated_at TIMESTAMPTZ)`);
            await pool.query(`CREATE TABLE ${qs}.workflow_runs (run_id TEXT PRIMARY KEY, workflow_session_id TEXT, mode TEXT NOT NULL DEFAULT 'live', status TEXT NOT NULL DEFAULT 'admitted', paused_from TEXT, terminal_error TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ, finished_at TIMESTAMPTZ)`);
            await pool.query(`CREATE TABLE ${qs}.workflow_node_executions (run_id TEXT, state TEXT, outcome TEXT, result_kind TEXT, error TEXT, output TEXT, winner TEXT, completed_at TIMESTAMPTZ)`);
            await pool.query(`CREATE TABLE ${qs}.session_sandbox_bindings (session_id TEXT, lifetime_id TEXT, kind TEXT, sandbox_id TEXT, membership_state TEXT, PRIMARY KEY (session_id, lifetime_id))`);
            await pool.query(`CREATE TABLE ${qs}.session_metric_summaries (session_id TEXT PRIMARY KEY, parent_session_id TEXT, updated_at TIMESTAMPTZ DEFAULT now())`);
            await pool.query(`CREATE FUNCTION ${qs}.workflow_record_terminal_outcome(TEXT) RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN END $$`);
            const m119Q = CMS_MIGRATIONS(quotedSchema).find((m) => m.version === "0119");
            for (const step of m119Q.steps) {
                await pool.query(step);
            }
            const m121Q = CMS_MIGRATIONS(quotedSchema).find((m) => m.version === "0121");
            await pool.query(m121Q.sql);
            await pool.query(m121Q.sql);
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(upgraded)} CASCADE`).catch(() => {});
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(fresh)} CASCADE`).catch(() => {});
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(quotedSchema)} CASCADE`).catch(() => {});
            await pool.end();
        }
    });

    it("refuses active marked-session soft-delete with static id-free error text and still allows delete after run ends", { timeout: TIMEOUT }, async () => {
        const pool = new pg.Pool(pgPoolConfig(getEnv().store));
        const tag = randomUUID().replaceAll("-", "").slice(0, 10);
        const schema = `syswf0121_beh_${tag}`;
        const s = qId(schema);

        try {
            await runMigrations(
                pool,
                schema,
                CMS_MIGRATIONS(schema).filter((m) => m.version <= "0121"),
                CMS_LOCK_SEED,
            );

            const managerId = randomUUID();
            const wfId = randomUUID();
            const runId = randomUUID();
            const expectedMessage =
                "SYSTEM_WORKFLOW_LOCKED: cannot soft-delete marked system workflow session while its marked run is active";

            await pool.query(
                `SELECT ${s}.cms_create_session($1, NULL, NULL, NULL, TRUE, 'sandbox-manager', NULL, NULL, NULL, NULL)`,
                [managerId],
            );
            await pool.query(
                `SELECT ${s}.cms_create_workflow_session($1, $2, '{}'::jsonb, $3)`,
                [wfId, managerId, SYSTEM_REF],
            );
            await seedWorkflowDefinitionAndRun(pool, schema, {
                workflowSessionId: wfId,
                parentSessionId: managerId,
                runId,
                status: "running",
                systemRef: SYSTEM_REF,
            });

            // Direct soft-delete while running refuses with static id-free message.
            const directErr = await expectSqlState(
                pool.query(`UPDATE ${s}.sessions SET deleted_at = now() WHERE session_id = $1`, [wfId]),
                "23514",
                /SYSTEM_WORKFLOW_LOCKED/,
            );
            expect(directErr.message).toBe(expectedMessage);
            expect(directErr.message).not.toContain(wfId);
            expect(directErr.message).not.toContain(managerId);
            expect(directErr.message).not.toContain(runId);
            expect(directErr.message).not.toMatch(UUID_RE);

            // cms_soft_delete_session while paused also refuses with static id-free message.
            await pool.query(
                `UPDATE ${s}.workflow_runs SET status = 'paused', paused_from = 'running' WHERE run_id = $1`,
                [runId],
            );
            const procErr = await expectSqlState(
                pool.query(`SELECT ${s}.cms_soft_delete_session($1)`, [wfId]),
                "23514",
                /SYSTEM_WORKFLOW_LOCKED/,
            );
            expect(procErr.message).toBe(expectedMessage);
            expect(procErr.message).not.toContain(wfId);
            expect(procErr.message).not.toMatch(UUID_RE);

            // Ending the run permits soft-delete.
            await pool.query(
                `UPDATE ${s}.workflow_runs
                    SET status = 'completed', paused_from = NULL, finished_at = now(), updated_at = now()
                  WHERE run_id = $1`,
                [runId],
            );
            await pool.query(`SELECT ${s}.cms_soft_delete_session($1)`, [wfId]);
            const { rows: [after] } = await pool.query(
                `SELECT deleted_at FROM ${s}.sessions WHERE session_id = $1`,
                [wfId],
            );
            expect(after.deleted_at).not.toBeNull();
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(schema)} CASCADE`).catch(() => {});
            await pool.end();
        }
    });
});

describe("migration 0122: tools_sandbox_cleanup_run_generation monotonic control-row run_generation", () => {
    it("registers 0122 with autocommit steps, escapes quoted schemas, upgrades 0121 -> 0122 idempotently, preserves existing rows at default 0, and matches fresh install", { timeout: TIMEOUT }, async () => {
        const quotedMigs = CMS_MIGRATIONS('pilot"swarm');
        const m122Quoted = quotedMigs.find((m) => m.version === "0122");
        expect(m122Quoted, "migration 0122 must be registered").toBeDefined();
        expect(m122Quoted.name).toBe("tools_sandbox_cleanup_run_generation");
        expect(Array.isArray(m122Quoted.steps) && m122Quoted.steps.length > 0).toBe(true);
        const joinedQuoted = m122Quoted.steps.join("\n");
        expect(joinedQuoted).toContain('"pilot""swarm".');
        expect(joinedQuoted).not.toContain('"pilot"swarm"');
        expect(joinedQuoted).toMatch(/SET LOCAL lock_timeout/i);
        expect(joinedQuoted).toMatch(/ADD COLUMN IF NOT EXISTS\s+run_generation\s+BIGINT\s+NOT NULL\s+DEFAULT 0/i);

        const pool = new pg.Pool(pgPoolConfig(getEnv().store));
        const tag = randomUUID().replaceAll("-", "").slice(0, 10);
        const upgraded = `syswf0122_${tag}_u`;
        const fresh = `syswf0122_${tag}_f`;
        const quotedSchema = `syswf0122_q"${tag}`;
        const query = (sql, params) => pool.query(sql, params);

        try {
            // Upgrade from 0121 -> 0122 with an existing control row present before 0122 runs.
            await runMigrations(
                pool,
                upgraded,
                CMS_MIGRATIONS(upgraded).filter((m) => m.version <= "0121"),
                CMS_LOCK_SEED,
            );
            const su = qId(upgraded);
            await pool.query(
                `INSERT INTO ${su}.system_workflow_control (ref, min_version, min_version_sha256)
                 VALUES ($1, '1.0.1', 'sha-pre-0122')`,
                [SYSTEM_REF],
            );

            const applied = await runMigrations(
                pool,
                upgraded,
                CMS_MIGRATIONS(upgraded).filter((m) => m.version <= "0122"),
                CMS_LOCK_SEED,
            );
            expect(applied).toContain("0122");

            // Existing control row receives default run_generation = 0, and negative values are rejected.
            const { rows: [preRow] } = await pool.query(
                `SELECT run_generation FROM ${su}.system_workflow_control WHERE ref = $1`,
                [SYSTEM_REF],
            );
            expect(Number(preRow.run_generation)).toBe(0);
            await expectSqlState(
                pool.query(
                    `UPDATE ${su}.system_workflow_control SET run_generation = -1 WHERE ref = $1`,
                    [SYSTEM_REF],
                ),
                "23514",
            );

            const afterUpgrade = await schemaSnapshot(query, upgraded);

            // Re-running every step directly is idempotent and leaves catalog state identical.
            const m122 = CMS_MIGRATIONS(upgraded).find((m) => m.version === "0122");
            for (const step of m122.steps) {
                await pool.query(step);
            }
            const afterRerun = await schemaSnapshot(query, upgraded);
            expect(snapshotDifferences(afterUpgrade, afterRerun)).toEqual({});

            // Fresh install up to 0122 matches upgraded catalog shape.
            await runMigrations(
                pool,
                fresh,
                CMS_MIGRATIONS(fresh).filter((m) => m.version <= "0122"),
                CMS_LOCK_SEED,
            );
            const freshSnap = await schemaSnapshot(query, fresh);
            const { data: _d1, ...upgradedCatalog } = afterUpgrade;
            const { data: _d2, ...freshCatalog } = freshSnap;
            expect(snapshotDifferences(upgradedCatalog, freshCatalog)).toEqual({});

            // Quote-bearing schema executes 0119 + 0121 + 0122 cleanly and idempotently.
            const qs = qId(quotedSchema);
            await pool.query(`CREATE SCHEMA ${qs}`);
            await pool.query(`CREATE TABLE ${qs}.sessions (session_id TEXT PRIMARY KEY, parent_session_id TEXT, is_system BOOLEAN DEFAULT FALSE, group_id TEXT, root_session_id TEXT, visibility TEXT DEFAULT 'private', session_kind TEXT NOT NULL DEFAULT 'agent', creation_config JSONB, lifetime_id TEXT NOT NULL DEFAULT gen_random_uuid()::text, state TEXT DEFAULT 'pending', deleted_at TIMESTAMPTZ, updated_at TIMESTAMPTZ DEFAULT now())`);
            await pool.query(`CREATE TABLE ${qs}.session_workflow_definitions (owner_session_id TEXT, deleted_at TIMESTAMPTZ, deleted_by TEXT, updated_at TIMESTAMPTZ)`);
            await pool.query(`CREATE TABLE ${qs}.workflow_runs (run_id TEXT PRIMARY KEY, workflow_session_id TEXT, mode TEXT NOT NULL DEFAULT 'live', status TEXT NOT NULL DEFAULT 'admitted', paused_from TEXT, terminal_error TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ, finished_at TIMESTAMPTZ)`);
            await pool.query(`CREATE TABLE ${qs}.workflow_node_executions (run_id TEXT, state TEXT, outcome TEXT, result_kind TEXT, error TEXT, output TEXT, winner TEXT, completed_at TIMESTAMPTZ)`);
            await pool.query(`CREATE TABLE ${qs}.session_sandbox_bindings (session_id TEXT, lifetime_id TEXT, kind TEXT, sandbox_id TEXT, membership_state TEXT, PRIMARY KEY (session_id, lifetime_id))`);
            await pool.query(`CREATE TABLE ${qs}.session_metric_summaries (session_id TEXT PRIMARY KEY, parent_session_id TEXT, updated_at TIMESTAMPTZ DEFAULT now())`);
            await pool.query(`CREATE FUNCTION ${qs}.workflow_record_terminal_outcome(TEXT) RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN END $$`);
            for (const step of CMS_MIGRATIONS(quotedSchema).find((m) => m.version === "0119").steps) {
                await pool.query(step);
            }
            await pool.query(CMS_MIGRATIONS(quotedSchema).find((m) => m.version === "0121").sql);
            const m122Q = CMS_MIGRATIONS(quotedSchema).find((m) => m.version === "0122");
            for (const step of m122Q.steps) {
                await pool.query(step);
            }
            for (const step of m122Q.steps) {
                await pool.query(step);
            }
            await pool.query(
                `INSERT INTO ${qs}.system_workflow_control (ref, min_version, min_version_sha256)
                 VALUES ($1, '1.0.1', 'sha-quoted')`,
                [SYSTEM_REF],
            );
            const { rows: [quotedRow] } = await pool.query(
                `SELECT run_generation FROM ${qs}.system_workflow_control WHERE ref = $1`,
                [SYSTEM_REF],
            );
            expect(Number(quotedRow.run_generation)).toBe(0);
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(upgraded)} CASCADE`).catch(() => {});
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(fresh)} CASCADE`).catch(() => {});
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(quotedSchema)} CASCADE`).catch(() => {});
            await pool.end();
        }
    });
});

