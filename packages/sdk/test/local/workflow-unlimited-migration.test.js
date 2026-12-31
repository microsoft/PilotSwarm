import { describe, it, expect } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { testTime, useSuiteEnv } from "../helpers/local-env.js";
import { schemaSnapshot, snapshotDifferences } from "../helpers/schema-snapshot.js";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { runMigrations } from "../../src/pg-migrator.ts";
import { workflowUnlimitedRunsMigration } from "../../src/migrations/workflow-unlimited-runs-0118.ts";

const getEnv = useSuiteEnv(import.meta.url);
const SEED = 0x63_6d_73;

function pgPoolConfig(connectionString) {
    const parsed = new URL(connectionString);
    const sslMode = (parsed.searchParams.get("sslmode") ?? "").toLowerCase();
    const relaxSsl = sslMode === "require" || sslMode === "prefer";
    if (relaxSsl) parsed.searchParams.delete("sslmode");
    return {
        connectionString: parsed.toString(),
        max: 2,
        ...(relaxSsl ? { ssl: { rejectUnauthorized: false } } : {}),
    };
}

async function expectSqlState(promise, sqlState) {
    let caught = null;
    try { await promise; } catch (error) { caught = error; }
    expect(caught, `expected SQLSTATE ${sqlState}`).not.toBeNull();
    expect(caught.code, caught.message).toBe(sqlState);
    return caught;
}

function collectPlanNodes(plan, acc = []) {
    if (!plan) return acc;
    acc.push({
        nodeType: plan["Node Type"],
        indexName: plan["Index Name"] ?? null,
        relationName: plan["Relation Name"] ?? null,
    });
    if (Array.isArray(plan.Plans)) {
        for (const child of plan.Plans) collectPlanNodes(child, acc);
    }
    return acc;
}

function expectIndexScan(explainRows, expectedIndexName, label) {
    const rootPlan = explainRows[0]?.["QUERY PLAN"]?.[0]?.Plan;
    expect(rootPlan, `${label}: EXPLAIN JSON plan must be present`).toBeDefined();
    const nodes = collectPlanNodes(rootPlan);
    const indexNode = nodes.find(
        (n) => n.indexName === expectedIndexName
            && (n.nodeType === "Index Scan" || n.nodeType === "Index Only Scan" || n.nodeType === "Bitmap Index Scan"),
    );
    expect(indexNode, `${label}: expected Index Scan on ${expectedIndexName}, got ${JSON.stringify(nodes)}`).toBeDefined();
    const seqNode = nodes.find((n) => n.nodeType === "Seq Scan");
    expect(seqNode, `${label}: unexpected Seq Scan in ${JSON.stringify(nodes)}`).toBeUndefined();
}

describe("migration 0118: workflow_unlimited_runs", () => {
    it("registers 0118 with 6 autocommit steps and quote-escapes the schema identifier", () => {
        const plain = CMS_MIGRATIONS("shape_check").find((m) => m.version === "0118");
        expect(plain, "migration 0118 must be registered").toBeDefined();
        expect(plain.name).toBe("workflow_unlimited_runs");
        expect(plain.sql).toBeUndefined();
        expect(Array.isArray(plain.steps)).toBe(true);
        expect(plain.steps).toHaveLength(6);

        // Step 0: columns + NOT VALID check under 5s lock_timeout, no VALIDATE inside step 0.
        expect(plain.steps[0]).toMatch(/SET LOCAL lock_timeout = '5s'/);
        expect(plain.steps[0]).toContain("pruned_executions BIGINT NOT NULL DEFAULT 0");
        expect(plain.steps[0]).toContain("pruned_ordinal_floors TEXT NOT NULL DEFAULT '{}'");
        expect(plain.steps[0]).toContain("rerun_frozen BOOLEAN NOT NULL DEFAULT FALSE");
        expect(plain.steps[0]).toContain("workflow_runs_pruned_executions_check");
        expect(plain.steps[0]).toMatch(/CHECK\s*\(\s*pruned_executions >= 0\s*\)\s*NOT VALID/);
        expect(plain.steps[0]).toContain("unlinked_predecessor_id TEXT");
        expect(plain.steps[0]).not.toMatch(/VALIDATE CONSTRAINT/);

        // Step 1: VALIDATE CONSTRAINT under 5s lock_timeout.
        expect(plain.steps[1]).toMatch(/SET LOCAL lock_timeout = '5s'/);
        expect(plain.steps[1]).toMatch(/ALTER TABLE "shape_check"\.workflow_runs\s+VALIDATE CONSTRAINT workflow_runs_pruned_executions_check/);

        // Steps 2-3: dropInvalidIndex + partial CONCURRENTLY index on predecessor_id.
        expect(plain.steps[2]).toMatch(/SET LOCAL lock_timeout = '5s'/);
        expect(plain.steps[2]).toMatch(/NOT i\.indisvalid[\s\S]*workflow_node_executions_by_predecessor/);
        expect(plain.steps[3]).toMatch(/CREATE INDEX CONCURRENTLY IF NOT EXISTS workflow_node_executions_by_predecessor/);
        expect(plain.steps[3]).toMatch(/WHERE predecessor_id IS NOT NULL/);
        expect(plain.steps[3]).not.toMatch(/\bBEGIN\b/i);

        // Steps 4-5: dropInvalidIndex + CONCURRENTLY index on workflow_test_interceptions(node_execution_id).
        expect(plain.steps[4]).toMatch(/SET LOCAL lock_timeout = '5s'/);
        expect(plain.steps[4]).toMatch(/NOT i\.indisvalid[\s\S]*workflow_test_interceptions_by_node/);
        expect(plain.steps[5]).toMatch(/CREATE INDEX CONCURRENTLY IF NOT EXISTS workflow_test_interceptions_by_node/);
        expect(plain.steps[5]).toMatch(/\(\s*node_execution_id\s*\)/);
        expect(plain.steps[5]).not.toMatch(/\bBEGIN\b/i);

        // Quote-escaping on pilot"swarm.
        const quoted = CMS_MIGRATIONS('pilot"swarm').find((m) => m.version === "0118");
        expect(quoted).toBeDefined();
        const combined = quoted.steps.join("\n");
        expect(combined).toContain('"pilot""swarm".');
        expect(combined).not.toContain('"pilot"swarm"');
    });

    it("applies cleanly, re-applies idempotently, handles quoted schemas, validates indexes, and serves EXPLAIN Index Scans", { timeout: testTime.ms(180_000) }, async () => {
        const pool = new pg.Pool(pgPoolConfig(getEnv().store));
        const tag = randomUUID().replace(/-/g, "").slice(0, 10);
        const upgraded = `wf0118_${tag}_u`;
        const fresh = `wf0118_${tag}_f`;
        const doubleQuoted = `pilot"swarm_${tag}`;
        const singleQuoted = `pilot'swarm_${tag}`;
        const qIdent = (name) => `"${name.replace(/"/g, '""')}"`;
        const query = (sql, params) => pool.query(sql, params);

        try {
            const m118 = CMS_MIGRATIONS(upgraded).find((m) => m.version === "0118");
            expect(m118, "migration 0118 must be registered").toBeDefined();

            // 1. Clean upgrade from < 0118 to <= 0118, idempotent re-apply, and fresh parity.
            await runMigrations(pool, upgraded, CMS_MIGRATIONS(upgraded).filter((m) => m.version < "0118"), SEED);
            const applied = await runMigrations(pool, upgraded, CMS_MIGRATIONS(upgraded).filter((m) => m.version <= "0118"), SEED);
            expect(applied).toEqual(["0118"]);

            const afterUpgrade = await schemaSnapshot(query, upgraded);
            expect(m118.steps).toEqual(workflowUnlimitedRunsMigration(upgraded));
            for (const stepSql of workflowUnlimitedRunsMigration(upgraded)) {
                await query(stepSql);
            }
            expect(snapshotDifferences(afterUpgrade, await schemaSnapshot(query, upgraded))).toEqual({});

            await runMigrations(pool, fresh, CMS_MIGRATIONS(fresh).filter((m) => m.version <= "0118"), SEED);
            const catalog = ({ data, ...rest }) => rest;
            expect(snapshotDifferences(catalog(afterUpgrade), catalog(await schemaSnapshot(query, fresh)))).toEqual({});

            // 2. Verify columns, validated CHECK constraint, and valid indexes.
            const runCols = await query(
                `SELECT column_name, data_type, is_nullable, column_default
                   FROM information_schema.columns
                  WHERE table_schema = $1
                    AND table_name = 'workflow_runs'
                    AND column_name IN ('pruned_executions', 'pruned_ordinal_floors', 'rerun_frozen')
                  ORDER BY column_name`,
                [upgraded],
            );
            expect(runCols.rows).toEqual([
                { column_name: "pruned_executions", data_type: "bigint", is_nullable: "NO", column_default: "0" },
                { column_name: "pruned_ordinal_floors", data_type: "text", is_nullable: "NO", column_default: "'{}'::text" },
                { column_name: "rerun_frozen", data_type: "boolean", is_nullable: "NO", column_default: "false" },
            ]);

            const nodeCol = await query(
                `SELECT column_name, data_type, is_nullable
                   FROM information_schema.columns
                  WHERE table_schema = $1
                    AND table_name = 'workflow_node_executions'
                    AND column_name = 'unlinked_predecessor_id'`,
                [upgraded],
            );
            expect(nodeCol.rows).toEqual([
                { column_name: "unlinked_predecessor_id", data_type: "text", is_nullable: "YES" },
            ]);

            const checkInfo = await query(
                `SELECT c.conname, c.convalidated, pg_get_constraintdef(c.oid) AS def
                   FROM pg_constraint c
                  WHERE c.conrelid = to_regclass(format('%I.%I', $1::text, 'workflow_runs'))
                    AND c.conname = 'workflow_runs_pruned_executions_check'`,
                [upgraded],
            );
            expect(checkInfo.rows).toHaveLength(1);
            expect(checkInfo.rows[0].convalidated).toBe(true);
            expect(checkInfo.rows[0].def).toMatch(/pruned_executions >= 0/);

            const idxInfo = await query(
                `SELECT x.relname AS index_name, i.indisvalid, i.indisready, pg_get_indexdef(i.indexrelid) AS def
                   FROM pg_index i
                   JOIN pg_class x ON x.oid = i.indexrelid
                   JOIN pg_namespace n ON n.oid = x.relnamespace
                  WHERE n.nspname = $1
                    AND x.relname IN ('workflow_node_executions_by_predecessor', 'workflow_test_interceptions_by_node')
                  ORDER BY x.relname`,
                [upgraded],
            );
            expect(idxInfo.rows.map((r) => ({ index_name: r.index_name, indisvalid: r.indisvalid, indisready: r.indisready }))).toEqual([
                { index_name: "workflow_node_executions_by_predecessor", indisvalid: true, indisready: true },
                { index_name: "workflow_test_interceptions_by_node", indisvalid: true, indisready: true },
            ]);
            expect(idxInfo.rows[0].def).toMatch(/\(predecessor_id\) WHERE \(predecessor_id IS NOT NULL\)/);
            expect(idxInfo.rows[1].def).toMatch(/\(node_execution_id\)/);

            // 3. Apply all steps twice on schemas with double quotes and single quotes in their names.
            for (const special of [doubleQuoted, singleQuoted]) {
                const qs = qIdent(special);
                await query(`CREATE SCHEMA ${qs}`);
                await query(`CREATE TABLE ${qs}.workflow_runs (run_id TEXT PRIMARY KEY)`);
                await query(`CREATE TABLE ${qs}.workflow_node_executions (node_execution_id TEXT PRIMARY KEY, predecessor_id TEXT)`);
                await query(`CREATE TABLE ${qs}.workflow_test_interceptions (interception_id TEXT PRIMARY KEY, node_execution_id TEXT NOT NULL)`);
                const specialM116 = CMS_MIGRATIONS(special).find((m) => m.version === "0118");
                for (const stepSql of specialM116.steps) await query(stepSql);
                for (const stepSql of specialM116.steps) await query(stepSql);

                const specialIdx = await query(
                    `SELECT x.relname AS index_name, i.indisvalid
                       FROM pg_index i
                       JOIN pg_class x ON x.oid = i.indexrelid
                       JOIN pg_namespace n ON n.oid = x.relnamespace
                      WHERE n.nspname = $1
                        AND x.relname IN ('workflow_node_executions_by_predecessor', 'workflow_test_interceptions_by_node')
                      ORDER BY x.relname`,
                    [special],
                );
                expect(specialIdx.rows).toEqual([
                    { index_name: "workflow_node_executions_by_predecessor", indisvalid: true },
                    { index_name: "workflow_test_interceptions_by_node", indisvalid: true },
                ]);
            }

            // 4. Seed rows, verify defaults and CHECK constraint rejection of pruned_executions < 0.
            const s = qIdent(upgraded);
            const wfId = `wf-${tag}`;
            const runId = `run-${tag}`;
            await query(
                `INSERT INTO ${s}.workflow_definitions (workflow_session_id, api_version, state, current_revision, published_revision, published_yaml_sha256, published_ir_sha256)
                 VALUES ($1, 'pilotswarm.dev/v1', 'published', 1, 1, 'yh', 'ih')`,
                [wfId],
            );
            await query(
                `INSERT INTO ${s}.workflow_revisions (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, ir, ir_sha256, actor)
                 VALUES ($1, 1, 'y', 'yh', true, '[]', '{}', 'ih', '{}')`,
                [wfId],
            );
            await query(
                `INSERT INTO ${s}.workflow_runs (run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256, inputs, controller_instance_id, status, start_operation_id)
                 VALUES ($1, $2, 'live', 1, 'yh', 'ih', '{}', $3, 'running', 'op-1')`,
                [runId, wfId, `session-${wfId}`],
            );
            const runDefaults = await query(
                `SELECT pruned_executions, pruned_ordinal_floors, rerun_frozen FROM ${s}.workflow_runs WHERE run_id = $1`,
                [runId],
            );
            expect(runDefaults.rows).toEqual([
                { pruned_executions: "0", pruned_ordinal_floors: "{}", rerun_frozen: false },
            ]);

            await expectSqlState(
                query(`UPDATE ${s}.workflow_runs SET pruned_executions = -1 WHERE run_id = $1`, [runId]),
                "23514",
            );
            await query(`UPDATE ${s}.workflow_runs SET pruned_executions = 42, rerun_frozen = TRUE WHERE run_id = $1`, [runId]);

            const nx1 = `nx-1-${tag}`;
            const nx2 = `nx-2-${tag}`;
            await query(
                `INSERT INTO ${s}.workflow_node_executions
                    (node_execution_id, run_id, scope_id, node_id, ordinal, node_type, predecessor_id, input, input_sha256, state, outcome, result_kind, output, winner, completed_at)
                 VALUES
                    ($1, $3, 'root', 'step', 1, 'script', NULL, '{}', 'h1', 'completed', 'next', 'business', '{}', 'effect', now()),
                    ($2, $3, 'root', 'step', 2, 'script', $1,   '{}', 'h2', 'completed', 'done', 'business', '{}', 'effect', now())`,
                [nx1, nx2, runId],
            );
            const nodeDefault = await query(
                `SELECT unlinked_predecessor_id FROM ${s}.workflow_node_executions WHERE node_execution_id = $1`,
                [nx2],
            );
            expect(nodeDefault.rows).toEqual([{ unlinked_predecessor_id: null }]);

            await query(
                `INSERT INTO ${s}.workflow_test_interceptions
                    (interception_id, run_id, node_execution_id, operation, tool, arguments, arguments_sha256, state, virtual_at, created_at)
                 VALUES
                    ($1, $2, $3, 'tool.call', 'echo', '{}', 'ah', 'awaiting_parent', now(), now())`,
                [`int-1-${tag}`, runId, nx1],
            );
            await query(`ANALYZE ${s}.workflow_node_executions`);
            await query(`ANALYZE ${s}.workflow_test_interceptions`);

            // 5. EXPLAIN proofs using SET LOCAL enable_seqscan = off inside a transaction so tiny tables prove index usability.
            const client = await pool.connect();
            try {
                await client.query("BEGIN");
                await client.query("SET LOCAL enable_seqscan = off");

                const riPredPlan = await client.query(
                    `EXPLAIN (FORMAT JSON) SELECT 1 FROM ${s}.workflow_node_executions WHERE predecessor_id = $1 FOR KEY SHARE`,
                    [nx1],
                );
                expectIndexScan(riPredPlan.rows, "workflow_node_executions_by_predecessor", "RI check on workflow_node_executions(predecessor_id)");

                const unlinkPredPlan = await client.query(
                    `EXPLAIN (FORMAT JSON)
                     UPDATE ${s}.workflow_node_executions
                        SET unlinked_predecessor_id = COALESCE(unlinked_predecessor_id, predecessor_id),
                            predecessor_id = NULL
                      WHERE predecessor_id = ANY($1::text[])
                        AND NOT (node_execution_id = ANY($1::text[]))`,
                    [[nx1]],
                );
                expectIndexScan(unlinkPredPlan.rows, "workflow_node_executions_by_predecessor", "Unlink UPDATE on workflow_node_executions(predecessor_id)");

                const riIntPlan = await client.query(
                    `EXPLAIN (FORMAT JSON) SELECT 1 FROM ${s}.workflow_test_interceptions WHERE node_execution_id = $1 FOR KEY SHARE`,
                    [nx1],
                );
                expectIndexScan(riIntPlan.rows, "workflow_test_interceptions_by_node", "RI check on workflow_test_interceptions(node_execution_id)");

                const delIntPlan = await client.query(
                    `EXPLAIN (FORMAT JSON) DELETE FROM ${s}.workflow_test_interceptions WHERE node_execution_id = ANY($1::text[])`,
                    [[nx1]],
                );
                expectIndexScan(delIntPlan.rows, "workflow_test_interceptions_by_node", "DELETE on workflow_test_interceptions(node_execution_id)");

                await client.query("ROLLBACK");
            } finally {
                client.release();
            }
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS ${qIdent(upgraded)} CASCADE`);
            await pool.query(`DROP SCHEMA IF EXISTS ${qIdent(fresh)} CASCADE`);
            await pool.query(`DROP SCHEMA IF EXISTS ${qIdent(doubleQuoted)} CASCADE`);
            await pool.query(`DROP SCHEMA IF EXISTS ${qIdent(singleQuoted)} CASCADE`);
            await pool.end();
        }
    });
});
