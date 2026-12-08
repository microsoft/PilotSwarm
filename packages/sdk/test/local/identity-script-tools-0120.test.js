import { describe, it, expect } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { runMigrations } from "../../src/pg-migrator.ts";
import { identityScriptToolsMigration } from "../../src/migrations/identity-script-tools-0120.ts";
import { createPgIdentityScriptToolStore } from "../../src/workflow/identity-script-store.ts";

const getEnv = useSuiteEnv(import.meta.url);
const SEED = 0x63_6d_73;
const ALICE = { provider: "entra", subject: "oid-alice" };

// WF-SCRIPT-TOOLS on PostgreSQL (HorizonDB runs the same CMS_MIGRATIONS through PgSessionCatalog).
describe("migration 0120: audit of script owner-tool calls", () => {
    it("creates only the audit table (no grants table); rows are written before the call and settled once", { timeout: 240000 }, async () => {
        const pool = new pg.Pool({ connectionString: getEnv().store, max: 2 });
        const schema = `wf0120_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        try {
            await runMigrations(pool, schema, CMS_MIGRATIONS(schema), SEED);
            await pool.query(`BEGIN; ${identityScriptToolsMigration(schema)} COMMIT;`); // idempotent re-run
            const tables = (await pool.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = $1
                AND table_name LIKE 'workflow_identity_tool%' ORDER BY table_name`, [schema])).rows.map(r => r.table_name);
            expect(tables).toEqual(["workflow_identity_tool_calls"]);

            const store = createPgIdentityScriptToolStore({ pool, schema });
            expect("setGrant" in store).toBe(false);
            expect("approval" in store).toBe(false);
            const base = { owner: ALICE, rootSessionId: "root-a", workflowSessionId: "wf-a", runId: "run-1", nodeExecutionId: "n-1", step: 1, tool: "ado_rest", resource: "ado" };
            const id = await store.recordAttempt({ ...base, outcome: "attempt" });
            expect((await store.listCalls("run-1"))[0].outcome).toBe("attempt");
            await store.settle(id, "ok");
            await store.settle(id, "error");
            await store.recordAttempt({ ...base, outcome: "IDENTITY_TOKEN_APPROVAL_DENIED" });
            const rows = await store.listCalls("run-1");
            expect(rows.map(r => r.outcome)).toEqual(["ok", "IDENTITY_TOKEN_APPROVAL_DENIED"]);
            const cols = (await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1
                AND table_name = 'workflow_identity_tool_calls'`, [schema])).rows.map(r => r.column_name);
            expect(cols.filter(c => /token|arg|result|header|secret|grant|origin/i.test(c))).toEqual([]);
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
            await pool.end();
        }
    });
});
