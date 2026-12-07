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
describe("migration 0120: owner grants and audit for script owner-tool calls", () => {
    it("grants are voided by a tree or owner revoke and by withdrawal; audit rows are written before the call and settled once", { timeout: 240000 }, async () => {
        const pool = new pg.Pool({ connectionString: getEnv().store, max: 2 });
        const schema = `wf0120_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        const s = `"${schema}"`;
        try {
            await runMigrations(pool, schema, CMS_MIGRATIONS(schema), SEED);
            await pool.query(`BEGIN; ${identityScriptToolsMigration(schema)} COMMIT;`); // idempotent re-run
            const store = createPgIdentityScriptToolStore({ pool, schema });
            const key = { owner: ALICE, rootSessionId: "root-a", workflowSessionId: "wf-a", revision: 2, irSha256: "ir-1", tool: "ado_rest", resource: "ado" };

            expect(await store.approval(key)).toBeNull();
            const g1 = await store.setGrant(key, true);
            expect(await store.approval(key)).toEqual({ origin: `grant:${g1.grantId}` });
            for (const other of [{ revision: 3 }, { irSha256: "ir-2" }, { rootSessionId: "root-b" }, { owner: { ...ALICE, subject: "oid-bob" } }, { tool: "kusto" }]) {
                expect(await store.approval({ ...key, ...other })).toBeNull();
            }

            // Tree revoke: the tree's generation moves on; the old grant is void, even if asked again.
            await pool.query(`INSERT INTO ${s}.sessions (session_id, model, is_system, state) VALUES ('root-a', 'm', FALSE, 'idle')`);
            await pool.query(`INSERT INTO ${s}.identity_token_generations (root_session_id, generation, updated_at) VALUES ('root-a', 1, now())
                ON CONFLICT (root_session_id) DO UPDATE SET generation = ${s}.identity_token_generations.generation + 1`);
            expect(await store.approval(key)).toBeNull();
            const g2 = await store.setGrant(key, true);
            expect(await store.approval(key)).toEqual({ origin: `grant:${g2.grantId}` });

            // Owner revoke: the owner's generation moves on.
            await pool.query(`INSERT INTO ${s}.identity_token_owner_generations (owner_provider, owner_subject, generation, revoke_seq, revoked_at)
                VALUES ($1, $2, 1, 1, now())`, [ALICE.provider, ALICE.subject]);
            expect(await store.approval(key)).toBeNull();
            const g3 = await store.setGrant(key, true);
            expect(await store.approval(key)).toEqual({ origin: `grant:${g3.grantId}` });

            // Withdrawal by the owner.
            expect(await store.setGrant(key, false)).toEqual({ grantId: g3.grantId });
            expect(await store.approval(key)).toBeNull();

            // Audit: an attempt row first, settled once; a refusal row is closed when written. No argument, result or token column.
            const base = { owner: ALICE, rootSessionId: "root-a", workflowSessionId: "wf-a", runId: "run-1", nodeExecutionId: "n-1", step: 1, tool: "ado_rest", resource: "ado" };
            const id = await store.recordAttempt({ ...base, origin: `grant:${g3.grantId}`, outcome: "attempt" });
            expect((await store.listCalls("run-1"))[0].outcome).toBe("attempt");
            await store.settle(id, "ok");
            await store.settle(id, "error");
            await store.recordAttempt({ ...base, origin: null, outcome: "IDENTITY_GRANT_REQUIRED" });
            const rows = await store.listCalls("run-1");
            expect(rows.map(r => [r.outcome, r.origin])).toEqual([["ok", `grant:${g3.grantId}`], [expect.any(String), null]]);
            const cols = (await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1
                AND table_name IN ('workflow_identity_tool_calls', 'workflow_identity_tool_grants')`, [schema])).rows.map(r => r.column_name);
            expect(cols.filter(c => /token|arg|result|header|secret/i.test(c))).toEqual([]);
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
            await pool.end();
        }
    });
});
