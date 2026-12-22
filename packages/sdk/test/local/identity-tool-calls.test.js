import { describe, it, expect } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { runMigrations } from "../../src/pg-migrator.ts";
import { identityTokenStoreMigration } from "../../src/migrations/identity-token-store-0115.ts";
import { createPgIdentityToolCallStore } from "../../src/identity-tool-audit.ts";

const getEnv = useSuiteEnv(import.meta.url);
const SEED = 0x63_6d_73;
const ALICE = { provider: "entra", subject: "oid-alice" };
const BOB = { provider: "entra", subject: "oid-bob" };

// The tool-call audit on PostgreSQL (HorizonDB runs the same CMS_MIGRATIONS through PgSessionCatalog).
describe("migration 0115: identity_tool_calls, one audit table for every tool call made as the user", () => {
    it("has the audit table's shape and indexes, and the store writes, settles once and reads per owner", { timeout: 240000 }, async () => {
        const pool = new pg.Pool({ connectionString: getEnv().store, max: 3 });
        const schema = `itc_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        const role = `itc_rt_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
        try {
            await runMigrations(pool, schema, CMS_MIGRATIONS(schema), SEED);
            await pool.query(`BEGIN; ${identityTokenStoreMigration(schema)} COMMIT;`); // idempotent re-run
            const tables = (await pool.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = $1
                AND table_name LIKE '%identity_tool%' ORDER BY table_name`, [schema])).rows.map(r => r.table_name);
            expect(tables).toEqual(["identity_tool_calls"]);

            const cols = (await pool.query(`SELECT column_name, is_nullable FROM information_schema.columns WHERE table_schema = $1
                AND table_name = 'identity_tool_calls' ORDER BY ordinal_position`, [schema])).rows;
            expect(cols.map(c => c.column_name)).toEqual(["call_id", "owner_provider", "owner_subject", "root_session_id", "session_id",
                "run_id", "node_execution_id", "step", "tool", "resource", "outcome", "started_at", "ended_at", "base_url"]);
            const nullable = Object.fromEntries(cols.map(c => [c.column_name, c.is_nullable === "YES"]));
            expect([nullable.session_id, nullable.run_id, nullable.node_execution_id, nullable.step]).toEqual([false, true, true, true]);
            expect(cols.filter(c => /token|arg|result|header|secret|grant/i.test(c.column_name))).toEqual([]);

            const idx = (await pool.query(`SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = 'identity_tool_calls'`, [schema]))
                .rows.map(r => r.indexdef.replace(/^.* USING btree /, ""));
            for (const want of ["(session_id)", "(root_session_id)", "(run_id)"]) expect(idx).toContain(want);
            const rls = (await pool.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = $1 AND c.relname = 'identity_tool_calls'`, [schema])).rows[0];
            expect(rls).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

            const store = createPgIdentityToolCallStore({ pool, schema });
            const chat = { owner: ALICE, rootSessionId: "root-a", sessionId: "chat-a", tool: "example_rest", resource: "example-api" };
            const id = await store.recordAttempt({ ...chat, outcome: "attempt" });
            expect((await store.listCalls(ALICE, { sessionId: "chat-a" }))[0].outcome).toBe("attempt");
            await store.settle(id, ALICE, "ok");
            await store.settle(id, ALICE, "HTTP_500"); // settled once
            await store.recordAttempt({ ...chat, outcome: "IDENTITY_TOKEN_APPROVAL_DENIED" });
            await store.recordAttempt({ owner: ALICE, rootSessionId: "root-a", sessionId: "wf-a", runId: "run-1", nodeExecutionId: "n-1",
                step: 1, tool: "example_query", resource: "other-api", outcome: "attempt" });
            const own = await store.listCalls(ALICE, { sessionId: "chat-a" }); // newest first
            expect(own.map(r => [r.outcome, r.runId, r.step, r.endedAt !== null])).toEqual([["IDENTITY_TOKEN_APPROVAL_DENIED", null, null, true],
                ["ok", null, null, true]]);
            expect((await store.listCalls(ALICE, { runId: "run-1" })).map(r => [r.sessionId, r.step, r.tool])).toEqual([["wf-a", 1, "example_query"]]);
            expect(await store.listCalls(BOB)).toEqual([]); // row security: another owner sees nothing
            await store.settle(id, BOB, "ok"); // and cannot settle (no row visible)
            expect((await store.listCalls(ALICE, { sessionId: "chat-a" })).find(r => r.callId === id).outcome).toBe("ok");
            // One tree of the owner, newest first, bounded; another tree and another owner's row in this tree are not read.
            await store.recordAttempt({ ...chat, rootSessionId: "root-b", sessionId: "chat-b", outcome: "ok" });
            await store.recordAttempt({ ...chat, owner: BOB, outcome: "ok" });
            expect((await store.listCalls(ALICE, { rootSessionId: "root-a" })).map(r => [r.sessionId, r.outcome]))
                .toEqual([["wf-a", "attempt"], ["chat-a", "IDENTITY_TOKEN_APPROVAL_DENIED"], ["chat-a", "ok"]]);
            expect((await store.listCalls(ALICE, { rootSessionId: "root-a", limit: 1 })).map(r => r.sessionId)).toEqual(["wf-a"]);
            expect((await store.listCalls(ALICE, { rootSessionId: "root-b" })).map(r => r.sessionId)).toEqual(["chat-b"]);
            expect((await store.listCalls(BOB, { rootSessionId: "root-a" })).map(r => r.owner)).toEqual([BOB]);

            // Row security for a login that does not bypass it: insert yes; read and settle only as the named owner;
            // no delete; only outcome and ended_at change on settle.
            await pool.query(`CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOBYPASSRLS`);
            // A CREATEROLE login that is not superuser (PostgreSQL 16+) may not SET ROLE to a role it made until it is a member.
            await pool.query(`GRANT "${role}" TO CURRENT_USER`);
            await pool.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"; GRANT SELECT, INSERT, UPDATE, DELETE ON "${schema}".identity_tool_calls TO "${role}"`);
            const c = await pool.connect();
            try {
                const asRole = async (ownerKey, sql, params) => {
                    await c.query("BEGIN");
                    try {
                        await c.query(`SET LOCAL ROLE "${role}"`);
                        if (ownerKey) await c.query("SELECT set_config('pilotswarm.identity_audit_owner', $1, true)", [ownerKey]);
                        const r = await c.query(sql, params);
                        await c.query("COMMIT");
                        return r;
                    } catch (err) { await c.query("ROLLBACK"); throw err; }
                };
                const T = `"${schema}".identity_tool_calls`;
                const rid = randomUUID();
                await asRole(null, `INSERT INTO ${T} (call_id, owner_provider, owner_subject, root_session_id, session_id, tool, resource)
                    VALUES ($1, 'entra', 'oid-alice', 'root-a', 'child-a', 'example_rest', 'example-api')`, [rid]);
                expect((await asRole(null, `SELECT count(*)::int AS n FROM ${T}`)).rows[0].n).toBe(0);
                expect((await asRole("entra\u0001oid-bob", `SELECT count(*)::int AS n FROM ${T} WHERE call_id = $1`, [rid])).rows[0].n).toBe(0);
                expect((await asRole("entra\u0001oid-alice", `SELECT count(*)::int AS n FROM ${T} WHERE session_id = 'child-a'`)).rows[0].n).toBe(1);
                expect((await asRole("entra\u0001oid-bob", `UPDATE ${T} SET outcome = 'ok', ended_at = now() WHERE call_id = $1`, [rid])).rowCount).toBe(0);
                await expect(asRole("entra\u0001oid-alice", `UPDATE ${T} SET outcome = 'ok', ended_at = now(), session_id = 'victim' WHERE call_id = $1`, [rid]))
                    .rejects.toThrow(/only outcome and ended_at/);
                expect((await asRole("entra\u0001oid-alice", `UPDATE ${T} SET outcome = 'ok', ended_at = now() WHERE call_id = $1`, [rid])).rowCount).toBe(1);
                expect((await asRole("entra\u0001oid-alice", `UPDATE ${T} SET outcome = 'HTTP_500', ended_at = now() WHERE call_id = $1`, [rid])).rowCount).toBe(0);
                expect((await asRole("entra\u0001oid-alice", `DELETE FROM ${T} WHERE call_id = $1`, [rid])).rowCount).toBe(0);
            } finally {
                c.release();
            }
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
            await pool.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => undefined);
            await pool.end();
        }
    });
});

// On PostgreSQL: the audit row keeps the base URL of the call, never a query string, and the URL is fixed once written.
describe("migration 0115: identity_tool_calls.base_url", () => {
    it("stores the base URL with the row, refuses a query or fragment, and never lets it change on settle", { timeout: 240000 }, async () => {
        const pool = new pg.Pool({ connectionString: getEnv().store, max: 2 });
        const schema = `itcu_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        try {
            const all = CMS_MIGRATIONS(schema);
            await runMigrations(pool, schema, all, SEED);
            await runMigrations(pool, schema, all, SEED); // a second start is a no-op
            const T = `"${schema}".identity_tool_calls`;
            const asAlice = async (sql, params) => {
                const c = await pool.connect();
                try {
                    await c.query("BEGIN");
                    await c.query("SELECT set_config('pilotswarm.identity_audit_owner', $1, true)", ["entra\u0001oid-alice"]);
                    const r = await c.query(sql, params);
                    await c.query("COMMIT");
                    return r;
                } catch (err) { await c.query("ROLLBACK"); throw err; } finally { c.release(); }
            };
            const ins = (url) => asAlice(`INSERT INTO ${T} (call_id, owner_provider, owner_subject, root_session_id, session_id, tool, resource, outcome, base_url)
                VALUES ($1, 'entra', 'oid-alice', 'root-a', 's-a', 'example_rest', 'example-api', 'attempt', $2)`, [randomUUID(), url]);
            const base = "https://api.example.test/contoso/Database%20Systems/items/query";
            const id = randomUUID();
            await asAlice(`INSERT INTO ${T} (call_id, owner_provider, owner_subject, root_session_id, session_id, tool, resource, outcome, base_url)
                VALUES ($1, 'entra', 'oid-alice', 'root-a', 's-a', 'example_rest', 'example-api', 'attempt', $2)`, [id, base]);
            await expect(ins(`${base}?api-version=7.1`)).rejects.toThrow(/identity_tool_calls_base_url_shape/);
            await expect(ins(`${base}#x`)).rejects.toThrow(/identity_tool_calls_base_url_shape/);
            await expect(ins(`https://h/${"a".repeat(600)}`)).rejects.toThrow(/identity_tool_calls_base_url_shape/);
            await expect(asAlice(`UPDATE ${T} SET outcome = 'ok', ended_at = now(), base_url = 'https://evil/' WHERE call_id = $1`, [id]))
                .rejects.toThrow(/only outcome and ended_at change/);
            await asAlice(`UPDATE ${T} SET outcome = 'ok', ended_at = now() WHERE call_id = $1`, [id]);
            expect((await asAlice(`SELECT base_url FROM ${T} WHERE call_id = $1`, [id])).rows[0].base_url).toBe(base);
            const store = createPgIdentityToolCallStore({ pool, schema });
            const id2 = await store.recordAttempt({ owner: ALICE, rootSessionId: "root-a", sessionId: "s-a", tool: "example_rest",
                resource: "example-api", outcome: "attempt", baseUrl: base });
            await store.settle(id2, ALICE, "ok");
            expect((await store.listCalls(ALICE)).find(r => r.callId === id2)?.baseUrl).toBe(base);
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
            await pool.end();
        }
    });
});
