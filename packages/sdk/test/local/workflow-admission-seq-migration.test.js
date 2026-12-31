import { describe, it, expect } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { testTime, useSuiteEnv } from "../helpers/local-env.js";
import { schemaSnapshot, snapshotDifferences } from "../helpers/schema-snapshot.js";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { runMigrations } from "../../src/pg-migrator.ts";
import { workflowAdmissionSeqMigration } from "../../src/migrations/workflow-admission-seq-0120.ts";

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

describe("migration 0120: workflow_admission_seq", () => {
    it("registers 0120 with 3 autocommit steps and quote-escapes the schema identifier", () => {
        const plain = CMS_MIGRATIONS("shape_check").find((m) => m.version === "0120");
        expect(plain, "migration 0120 must be registered").toBeDefined();
        expect(plain.name).toBe("workflow_admission_seq");
        expect(plain.sql).toBeUndefined();
        expect(Array.isArray(plain.steps)).toBe(true);
        expect(plain.steps).toHaveLength(3);

        // Step 0: sequence + nullable ADD COLUMN (no default in ADD) + separate SET DEFAULT under 5s lock_timeout.
        expect(plain.steps[0]).toMatch(/SET LOCAL lock_timeout = '5s'/);
        expect(plain.steps[0]).toContain('CREATE SEQUENCE IF NOT EXISTS "shape_check".workflow_node_admission_seq;');
        expect(plain.steps[0]).toMatch(/ADD COLUMN IF NOT EXISTS admission_seq BIGINT;/);
        expect(plain.steps[0]).toContain(
            `ALTER COLUMN admission_seq SET DEFAULT nextval('"shape_check".workflow_node_admission_seq'::regclass);`,
        );
        expect(plain.steps[0]).toMatch(
            /ALTER SEQUENCE "shape_check"\.workflow_node_admission_seq\s+OWNED BY "shape_check"\.workflow_node_executions\.admission_seq;/,
        );

        // Steps 1-2: dropInvalidIndex + CONCURRENTLY index on (run_id, admission_seq DESC NULLS LAST).
        expect(plain.steps[1]).toMatch(/SET LOCAL lock_timeout = '5s'/);
        expect(plain.steps[1]).toMatch(/NOT i\.indisvalid[\s\S]*workflow_node_executions_by_run_admission/);
        expect(plain.steps[2]).toMatch(/CREATE INDEX CONCURRENTLY IF NOT EXISTS workflow_node_executions_by_run_admission/);
        expect(plain.steps[2]).toMatch(/\(\s*run_id,\s*admission_seq DESC NULLS LAST\s*\)/);
        expect(plain.steps[2]).not.toMatch(/\bBEGIN\b/i);

        // Quote-escaping on pilot"swarm.
        const quoted = CMS_MIGRATIONS('pilot"swarm').find((m) => m.version === "0120");
        expect(quoted).toBeDefined();
        const combined = quoted.steps.join("\n");
        expect(combined).toContain('"pilot""swarm".');
        expect(combined).not.toContain('"pilot"swarm"');
    });

    it("applies cleanly, keeps pre-0120 rows NULL while numbering new rows strictly increasing, re-applies idempotently, handles quoted schemas, and builds a valid index", { timeout: testTime.ms(180_000) }, async () => {
        const pool = new pg.Pool(pgPoolConfig(getEnv().store));
        const tag = randomUUID().replace(/-/g, "").slice(0, 10);
        const upgraded = `wf0120_${tag}_u`;
        const fresh = `wf0120_${tag}_f`;
        const doubleQuoted = `pilot"swarm_${tag}`;
        const singleQuoted = `pilot'swarm_${tag}`;
        const qIdent = (name) => `"${name.replace(/"/g, '""')}"`;
        const query = (sql, params) => pool.query(sql, params);

        try {
            const m120 = CMS_MIGRATIONS(upgraded).find((m) => m.version === "0120");
            expect(m120, "migration 0120 must be registered").toBeDefined();

            // 1. Run all migrations < 0120 and insert pre-0120 rows BEFORE applying 0120.
            await runMigrations(pool, upgraded, CMS_MIGRATIONS(upgraded).filter((m) => m.version < "0120"), SEED);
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
            const oldNx1 = `nx-old-1-${tag}`;
            const oldNx2 = `nx-old-2-${tag}`;
            await query(
                `INSERT INTO ${s}.workflow_node_executions
                    (node_execution_id, run_id, scope_id, node_id, ordinal, node_type, predecessor_id, input, input_sha256, state, outcome, result_kind, output, winner, entered_at, completed_at)
                 VALUES
                    ($1, $3, 'root', 'step', 1, 'script', NULL, '{}', 'h1', 'completed', 'next', 'business', '{}', 'effect', '2026-01-01T00:00:01Z'::timestamptz, '2026-01-01T00:00:02Z'::timestamptz),
                    ($2, $3, 'root', 'step', 2, 'script', $1,   '{}', 'h2', 'completed', 'next', 'business', '{}', 'effect', '2026-01-01T00:00:03Z'::timestamptz, '2026-01-01T00:00:04Z'::timestamptz)`,
                [oldNx1, oldNx2, runId],
            );

            // 2. Apply 0120, check idempotent re-apply and fresh schema catalog parity.
            const applied = await runMigrations(pool, upgraded, CMS_MIGRATIONS(upgraded).filter((m) => m.version <= "0120"), SEED);
            expect(applied).toEqual(["0120"]);

            const afterUpgrade = await schemaSnapshot(query, upgraded);
            expect(m120.steps).toEqual(workflowAdmissionSeqMigration(upgraded));
            for (const stepSql of workflowAdmissionSeqMigration(upgraded)) {
                await query(stepSql);
            }
            expect(snapshotDifferences(afterUpgrade, await schemaSnapshot(query, upgraded))).toEqual({});

            await runMigrations(pool, fresh, CMS_MIGRATIONS(fresh).filter((m) => m.version <= "0120"), SEED);
            const catalog = ({ data, ...rest }) => rest;
            expect(snapshotDifferences(catalog(afterUpgrade), catalog(await schemaSnapshot(query, fresh)))).toEqual({});

            // 3. Verify column metadata, valid index, and that pre-0120 rows stayed NULL while new rows are strictly increasing.
            const colInfo = await query(
                `SELECT column_name, data_type, is_nullable, column_default
                   FROM information_schema.columns
                  WHERE table_schema = $1
                    AND table_name = 'workflow_node_executions'
                    AND column_name = 'admission_seq'`,
                [upgraded],
            );
            expect(colInfo.rows).toHaveLength(1);
            expect(colInfo.rows[0].data_type).toBe("bigint");
            expect(colInfo.rows[0].is_nullable).toBe("YES");
            expect(colInfo.rows[0].column_default).toContain("workflow_node_admission_seq");

            const idxInfo = await query(
                `SELECT x.relname AS index_name, i.indisvalid, i.indisready, pg_get_indexdef(i.indexrelid) AS def
                   FROM pg_index i
                   JOIN pg_class x ON x.oid = i.indexrelid
                   JOIN pg_namespace n ON n.oid = x.relnamespace
                  WHERE n.nspname = $1
                    AND x.relname = 'workflow_node_executions_by_run_admission'`,
                [upgraded],
            );
            expect(idxInfo.rows).toHaveLength(1);
            expect(idxInfo.rows[0].indisvalid).toBe(true);
            expect(idxInfo.rows[0].indisready).toBe(true);
            expect(idxInfo.rows[0].def).toMatch(/\(run_id, admission_seq DESC NULLS LAST\)/);

            const seqOwner = await query(
                `SELECT owner.relname AS owned_by_table, a.attname AS owned_by_column
                   FROM pg_class c
                   JOIN pg_namespace n ON n.oid = c.relnamespace
                   JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = c.oid
                    AND d.refclassid = 'pg_class'::regclass AND d.deptype = 'a'
                   JOIN pg_class owner ON owner.oid = d.refobjid
                   JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
                  WHERE n.nspname = $1
                    AND c.relname = 'workflow_node_admission_seq'`,
                [upgraded],
            );
            expect(seqOwner.rows).toEqual([
                { owned_by_table: "workflow_node_executions", owned_by_column: "admission_seq" },
            ]);

            const preRows = await query(
                `SELECT node_execution_id, admission_seq
                   FROM ${s}.workflow_node_executions
                  WHERE node_execution_id IN ($1, $2)
                  ORDER BY node_execution_id`,
                [oldNx1, oldNx2],
            );
            expect(preRows.rows).toEqual([
                { node_execution_id: oldNx1, admission_seq: null },
                { node_execution_id: oldNx2, admission_seq: null },
            ]);

            const newNx3 = `nx-new-3-${tag}`;
            const newNx4 = `nx-new-4-${tag}`;
            await query(
                `INSERT INTO ${s}.workflow_node_executions
                    (node_execution_id, run_id, scope_id, node_id, ordinal, node_type, predecessor_id, input, input_sha256, state, outcome, result_kind, output, winner, entered_at, completed_at)
                 VALUES
                    ($1, $3, 'root', 'step', 3, 'script', $4, '{}', 'h3', 'completed', 'next', 'business', '{}', 'effect', '2020-01-01T00:00:01Z'::timestamptz, '2020-01-01T00:00:02Z'::timestamptz),
                    ($2, $3, 'root', 'step', 4, 'script', $1, '{}', 'h4', 'completed', 'done', 'business', '{}', 'effect', '2019-01-01T00:00:01Z'::timestamptz, '2019-01-01T00:00:02Z'::timestamptz)`,
                [newNx3, newNx4, runId, oldNx2],
            );
            const postRows = await query(
                `SELECT node_execution_id, admission_seq
                   FROM ${s}.workflow_node_executions
                  WHERE node_execution_id IN ($1, $2)
                  ORDER BY ordinal`,
                [newNx3, newNx4],
            );
            expect(postRows.rows).toHaveLength(2);
            const seq3 = BigInt(postRows.rows[0].admission_seq);
            const seq4 = BigInt(postRows.rows[1].admission_seq);
            expect(seq3).toBeGreaterThan(0n);
            expect(seq4).toBeGreaterThan(seq3);

            // Verify DESC NULLS LAST orders new rows by admission_seq ahead of pre-0120 NULL rows (which fall back to entered_at).
            const orderedDesc = await query(
                `SELECT node_execution_id
                   FROM ${s}.workflow_node_executions
                  WHERE run_id = $1
                  ORDER BY admission_seq DESC NULLS LAST, entered_at DESC, node_execution_id DESC`,
                [runId],
            );
            expect(orderedDesc.rows.map((r) => r.node_execution_id)).toEqual([newNx4, newNx3, oldNx2, oldNx1]);

            // Verify ASC NULLS FIRST orders pre-0120 NULL rows first (by entered_at ASC), then new rows by admission_seq ASC.
            const orderedAsc = await query(
                `SELECT node_execution_id
                   FROM ${s}.workflow_node_executions
                  WHERE run_id = $1
                  ORDER BY admission_seq ASC NULLS FIRST, entered_at ASC, node_execution_id ASC`,
                [runId],
            );
            expect(orderedAsc.rows.map((r) => r.node_execution_id)).toEqual([oldNx1, oldNx2, newNx3, newNx4]);

            // 4. Verify index usability via EXPLAIN with enable_seqscan = off.
            await query(`ANALYZE ${s}.workflow_node_executions`);
            const client = await pool.connect();
            try {
                await client.query("BEGIN");
                await client.query("SET LOCAL enable_seqscan = off");
                const plan = await client.query(
                    `EXPLAIN (FORMAT JSON)
                     SELECT node_execution_id
                       FROM ${s}.workflow_node_executions
                      WHERE run_id = $1
                      ORDER BY admission_seq DESC NULLS LAST, entered_at DESC, node_execution_id DESC
                      LIMIT 500`,
                    [runId],
                );
                expectIndexScan(plan.rows, "workflow_node_executions_by_run_admission", "retention window scan on (run_id, admission_seq)");
                await client.query("ROLLBACK");
            } finally {
                client.release();
            }

            // 5. Quote-escaping on schemas with double quotes and single quotes: apply twice, verify valid index and working nextval default.
            for (const special of [doubleQuoted, singleQuoted]) {
                const qs = qIdent(special);
                await query(`CREATE SCHEMA ${qs}`);
                await query(`CREATE TABLE ${qs}.workflow_node_executions (node_execution_id TEXT PRIMARY KEY, run_id TEXT NOT NULL)`);
                await query(`INSERT INTO ${qs}.workflow_node_executions (node_execution_id, run_id) VALUES ('old-1', 'r1')`);

                const specialM118 = CMS_MIGRATIONS(special).find((m) => m.version === "0120");
                for (const stepSql of specialM118.steps) await query(stepSql);
                for (const stepSql of specialM118.steps) await query(stepSql);

                const specialIdx = await query(
                    `SELECT x.relname AS index_name, i.indisvalid
                       FROM pg_index i
                       JOIN pg_class x ON x.oid = i.indexrelid
                       JOIN pg_namespace n ON n.oid = x.relnamespace
                      WHERE n.nspname = $1
                        AND x.relname = 'workflow_node_executions_by_run_admission'`,
                    [special],
                );
                expect(specialIdx.rows).toEqual([
                    { index_name: "workflow_node_executions_by_run_admission", indisvalid: true },
                ]);

                await query(`INSERT INTO ${qs}.workflow_node_executions (node_execution_id, run_id) VALUES ('new-1', 'r1'), ('new-2', 'r1')`);
                const rows = await query(
                    `SELECT node_execution_id, admission_seq FROM ${qs}.workflow_node_executions ORDER BY node_execution_id`,
                );
                const byId = Object.fromEntries(rows.rows.map((r) => [r.node_execution_id, r.admission_seq]));
                expect(byId["old-1"]).toBeNull();
                expect(BigInt(byId["new-1"])).toBeGreaterThan(0n);
                expect(BigInt(byId["new-2"])).toBeGreaterThan(BigInt(byId["new-1"]));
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
