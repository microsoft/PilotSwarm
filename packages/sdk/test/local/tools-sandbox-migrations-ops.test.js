/**
 * Real-PG16 operational test suite for the migrations review and the delete UX:
 *   - MG-m1: verifyToolsSandboxBackfill runs full scan ONLY in the process that just
 *            applied 0115 (or when fullScan:true is explicitly requested); subsequent
 *            worker starts check ONLY the 0115 completion marker (0 scan on sessions /
 *            session_sandbox_bindings), and a missing marker on a migrated schema refuses
 *            startup with SANDBOX_BINDING_MISSING.
 *   - MG-m3: 0115 steps 1, 3, 5, 6, 10a, 10b are conditional on catalog state so reruns
 *            NEVER retake ACCESS EXCLUSIVE on `sessions` while live readers hold ACCESS SHARE;
 *            interrupted 0115 runs resume cleanly.
 *   - MG-M1: 0115_diff.md explicitly documents that pre-0115 (main) binaries do not check
 *            min_compatible_version and rollout is stop-all (workers + portals upgraded
 *            before enabling any profile).
 *   - Lab SANDBOX_IN_USE: deleting a Shared sandbox while only deleted sessions waiting
 *            for session cleanup remain throws 409 SANDBOX_IN_USE with retryable: true
 *            and a clear message; a sandbox with any live member stays retryable: false.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
    PgSessionCatalog,
    PilotSwarmWorker,
    ToolsSandboxProviderRegistry,
    isToolsSandboxError,
} from "../../dist/index.js";
import { runMigrations } from "../../dist/pg-migrator.js";
import { CMS_MIGRATIONS } from "../../dist/cms-migrations.js";
import { runCmsMigrations } from "../../dist/cms-migrator.js";
import { toolsSandboxLifetimeMigration } from "../../dist/migrations/tools-sandbox-lifetime-0115.js";
import {
    ToolsSandboxManagementService,
    CatalogToolsSandboxManagementStore,
} from "../../dist/tools-sandbox-management.js";

const STORE = process.env.DATABASE_URL || process.env.PS_TEST_DATABASE_URL || process.env.TEST_DATABASE_URL;
const TIMEOUT = 120_000;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIFF_0115_PATH = path.resolve(HERE, "../../src/migrations/0115_diff.md");

function qId(name) {
    return `"${String(name).replace(/"/g, '""')}"`;
}

function makeSchema(tag) {
    return `ps_test_mg_${tag}_${crypto.randomBytes(4).toString("hex")}`;
}

function instrumentQueries(pool) {
    const queries = [];
    const orig = pool.query.bind(pool);
    pool.query = function (...args) {
        const sql = typeof args[0] === "string" ? args[0] : (args[0]?.text ?? "");
        queries.push(sql.replace(/\s+/g, " ").trim());
        return orig(...args);
    };
    return {
        queries,
        reset: () => { queries.length = 0; },
        restore: () => { pool.query = orig; },
    };
}

describe("ToolsSandbox migrations operational fixes (MG-m1, MG-m3, MG-M1) & SANDBOX_IN_USE retryable", () => {
    const schemasToDrop = [];
    let adminPool;

    beforeAll(async () => {
        if (!STORE) throw new Error("DATABASE_URL is required");
        adminPool = new pg.Pool({ connectionString: STORE, max: 4 });
    });

    afterAll(async () => {
        for (const schema of schemasToDrop) {
            await adminPool.query(`DROP SCHEMA IF EXISTS ${qId(schema)} CASCADE`).catch(() => {});
        }
        await adminPool.end().catch(() => {});
    });

    it("MG-M1: 0115_diff.md states pre-0115 (main) binaries ignore min_compatible_version and rollout is stop-all (workers and portals)", () => {
        const text = fs.readFileSync(DIFF_0115_PATH, "utf8");
        expect(text).toMatch(/pre-0115|main/i);
        expect(text).toMatch(/stop-all/i);
        expect(text).toMatch(/worker.*portal|portal.*worker/i);
        expect(text).toMatch(/profile/i);
    });

    it("MG-m1: full backfill scan runs ONLY when this process just applied 0115; subsequent starts check marker with ZERO sessions scan, and missing marker refuses startup", { timeout: TIMEOUT }, async () => {
        const schema = makeSchema("mgm1");
        schemasToDrop.push(schema);

        // 1. Fresh DB up through 0110, seed two sessions, then upgrade with PgSessionCatalog.initialize()
        const preMigrations = CMS_MIGRATIONS(schema).filter((m) => m.version <= "0110");
        await runMigrations(adminPool, schema, preMigrations, 0x63_6D_73);
        const s1 = crypto.randomUUID();
        const s2 = crypto.randomUUID();
        await adminPool.query(`INSERT INTO ${qId(schema)}.sessions (session_id, state) VALUES ($1, 'idle'), ($2, 'completed')`, [s1, s2]);

        const upgrader = await PgSessionCatalog.create(STORE, schema);
        try {
            const spy1 = instrumentQueries(upgrader.pool);
            await upgrader.initialize();
            spy1.reset();
            const check1 = await upgrader.verifyToolsSandboxBackfill();
            spy1.restore();
            expect(check1).toEqual({ ok: true, missingLifetimeIds: 0, missingBindings: 0 });
            // The process that JUST applied 0115 ran the full verification scan!
            expect(spy1.queries.some((q) => q.includes("LEFT JOIN") && q.includes("session_sandbox_bindings"))).toBe(true);
        } finally {
            await upgrader.close();
        }

        // Verify the completion marker row exists!
        const { rows: markerRows } = await adminPool.query(
            `SELECT marker_key FROM ${qId(schema)}.tools_sandbox_migration_markers WHERE marker_key = '0115_backfill_complete'`,
        );
        expect(markerRows).toHaveLength(1);

        // 2. Subsequent worker/catalog start on already-migrated schema: ZERO scan of sessions/bindings!
        const secondStart = await PgSessionCatalog.create(STORE, schema);
        try {
            await secondStart.initialize();
            const spy2 = instrumentQueries(secondStart.pool);
            const check2 = await secondStart.verifyToolsSandboxBackfill();
            spy2.restore();
            expect(check2).toEqual({ ok: true, missingLifetimeIds: 0, missingBindings: 0 });
            expect(spy2.queries.some((q) => q.includes("LEFT JOIN") || q.includes("FROM \"" + schema + "\".sessions"))).toBe(false);
            expect(spy2.queries.some((q) => q.includes("tools_sandbox_migration_markers"))).toBe(true);
        } finally {
            await secondStart.close();
        }

        // 3. MD-M1: Schema migrated by an earlier draft (0115 recorded, bindings complete, NO marker table or row):
        //    Drop the marker table completely, then run TWO fresh starts:
        //    - Start 1 acquires migration lock, scans ONCE, verifies bindings complete, writes marker, and succeeds!
        //    - Start 2 sees the marker and performs ZERO sessions/bindings scan!
        await adminPool.query(`DROP TABLE ${qId(schema)}.tools_sandbox_migration_markers`);

        const upgradeDraft1 = await PgSessionCatalog.create(STORE, schema);
        try {
            await upgradeDraft1.initialize();
            const spyDraft1 = instrumentQueries(upgradeDraft1.pool);
            // Instrument pool.connect too because the migration-lock check runs on a dedicated checked-out client!
            const clientQueries1 = [];
            const origConnect1 = upgradeDraft1.pool.connect.bind(upgradeDraft1.pool);
            upgradeDraft1.pool.connect = function (...args) {
                if (typeof args[0] === "function") return origConnect1(...args);
                return origConnect1(...args).then((c) => {
                    const origQ = c.query.bind(c);
                    c.query = function (...qargs) {
                        const sql = typeof qargs[0] === "string" ? qargs[0] : (qargs[0]?.text ?? "");
                        clientQueries1.push(sql.replace(/\s+/g, " ").trim());
                        return origQ(...qargs);
                    };
                    return c;
                });
            };
            const checkDraft1 = await upgradeDraft1.verifyToolsSandboxBackfill();
            spyDraft1.restore();
            upgradeDraft1.pool.connect = origConnect1;
            expect(checkDraft1).toEqual({ ok: true, missingLifetimeIds: 0, missingBindings: 0 });
            const allDraft1 = [...spyDraft1.queries, ...clientQueries1];
            expect(allDraft1.some((q) => q.includes("pg_try_advisory_lock"))).toBe(true);
            expect(allDraft1.filter((q) => q.includes("LEFT JOIN") && q.includes("session_sandbox_bindings"))).toHaveLength(1);
        } finally {
            await upgradeDraft1.close();
        }

        // Marker table + row must now exist!
        const { rows: repairedMarker } = await adminPool.query(
            `SELECT marker_key FROM ${qId(schema)}.tools_sandbox_migration_markers WHERE marker_key = '0115_backfill_complete'`,
        );
        expect(repairedMarker).toHaveLength(1);

        // Start 2 on the repaired schema: ZERO sessions/bindings scan and ZERO advisory lock!
        const upgradeDraft2 = await PgSessionCatalog.create(STORE, schema);
        try {
            await upgradeDraft2.initialize();
            const spyDraft2 = instrumentQueries(upgradeDraft2.pool);
            const checkDraft2 = await upgradeDraft2.verifyToolsSandboxBackfill();
            spyDraft2.restore();
            expect(checkDraft2).toEqual({ ok: true, missingLifetimeIds: 0, missingBindings: 0 });
            expect(spyDraft2.queries.some((q) => q.includes("LEFT JOIN") || q.includes("pg_try_advisory_lock"))).toBe(false);
        } finally {
            await upgradeDraft2.close();
        }

        // 4. Marker missing + INCOMPLETE bindings (unbound session): full check refuses and NEVER writes the marker!
        await adminPool.query(`DELETE FROM ${qId(schema)}.session_sandbox_bindings WHERE session_id = $1`, [s1]);
        await adminPool.query(`DELETE FROM ${qId(schema)}.tools_sandbox_migration_markers WHERE marker_key = '0115_backfill_complete'`);
        const badWorker = new PilotSwarmWorker({
            store: STORE,
            cmsSchema: schema,
            duroxideSchema: `${schema}_dux`,
            factsSchema: `${schema}_facts`,
            workerNodeId: "mgm1-missing-marker-worker",
            disableManagementAgents: true,
        });
        schemasToDrop.push(`${schema}_dux`, `${schema}_facts`);
        await expect(badWorker.start()).rejects.toSatisfy(
            (e) => isToolsSandboxError(e) && e.code === "SANDBOX_BINDING_MISSING",
        );
        await badWorker.stop().catch(() => {});
        // Marker must STILL be absent after refused startup!
        const { rows: stillMissing } = await adminPool.query(
            `SELECT marker_key FROM ${qId(schema)}.tools_sandbox_migration_markers WHERE marker_key = '0115_backfill_complete'`,
        );
        expect(stillMissing).toHaveLength(0);
    });

    it("MG-m3: 0115 steps 1/3/5/6/10a/10b do NOT retake ACCESS EXCLUSIVE on sessions on rerun under a live reader; interrupted runs resume cleanly", { timeout: TIMEOUT }, async () => {
        const schema = makeSchema("mgm3");
        schemasToDrop.push(schema);

        // 1. Fresh DB up through 0110, seed sessions, then simulate interrupted 0115 (steps 1..5 only), then resume!
        const preMigrations = CMS_MIGRATIONS(schema).filter((m) => m.version <= "0110");
        await runMigrations(adminPool, schema, preMigrations, 0x63_6D_73);
        const preA = crypto.randomUUID();
        const preB = crypto.randomUUID();
        await adminPool.query(
            `INSERT INTO ${qId(schema)}.sessions (session_id, state, deleted_at) VALUES ($1, 'idle', NULL), ($2, 'completed', now())`,
            [preA, preB],
        );

        const steps0115 = toolsSandboxLifetimeMigration(schema);
        // Simulate crash after step 5 (before step 6..10b)
        for (let i = 0; i < 5; i += 1) {
            await adminPool.query(steps0115[i]);
        }
        // Simulate another crash after step 10a (index 9) with a new session inserted before 10b
        for (let i = 0; i < 10; i += 1) {
            await adminPool.query(steps0115[i]);
        }
        const gapSession = crypto.randomUUID();
        await adminPool.query(`INSERT INTO ${qId(schema)}.sessions (session_id, state) VALUES ($1, 'idle')`, [gapSession]);

        // Resume via runCmsMigrations -> must complete cleanly and backfill all 3 sessions + write marker!
        const applied = await runCmsMigrations(adminPool, schema);
        expect(applied).toContain("0115");

        const cat = await PgSessionCatalog.create(STORE, schema);
        try {
            await cat.initialize();
            expect(await cat.verifyToolsSandboxBackfill({ fullScan: true })).toEqual({
                ok: true,
                missingLifetimeIds: 0,
                missingBindings: 0,
            });
            for (const sid of [preA, preB, gapSession]) {
                const b = await cat.requireSessionSandboxBinding(sid);
                expect(b.kind).toBe("null");
            }
        } finally {
            await cat.close();
        }

        // 2. Rerun test under a live ACCESS SHARE reader on `sessions` AND `checkout_writer_leases`!
        //    If ANY of steps 1, 3, 5, 6, 10a or 10b attempts ACCESS EXCLUSIVE on rerun,
        //    lock_timeout fails immediately with SQLSTATE 55P03!
        const readerClient = await adminPool.connect();
        const rerunClient = await adminPool.connect();
        try {
            await readerClient.query("BEGIN");
            await readerClient.query(`SELECT 1 FROM ${qId(schema)}.sessions LIMIT 1`);
            await readerClient.query(`SELECT 1 FROM ${qId(schema)}.checkout_writer_leases LIMIT 1`);

            // Re-run steps 1 (0), 3 (2), 5 (4), 6 (5), 10a (9), 10b (10) with short lock_timeout!
            for (const idx of [0, 2, 4, 5, 9, 10]) {
                const stepSql = steps0115[idx].replace(/lock_timeout\s*=\s*'5s'/gi, "lock_timeout = '300ms'");
                await rerunClient.query(stepSql);
            }

            await readerClient.query("COMMIT");
        } finally {
            await readerClient.query("ROLLBACK").catch(() => {});
            await rerunClient.query("ROLLBACK").catch(() => {});
            readerClient.release();
            rerunClient.release();
        }
    });

    it("Lab SANDBOX_IN_USE: retryable:true when only deleted sessions waiting for cleanup remain; retryable:false when any live member exists", { timeout: TIMEOUT }, async () => {
        const schema = makeSchema("inuse");
        schemasToDrop.push(schema);

        const catalog = await PgSessionCatalog.create(STORE, schema);
        try {
            await catalog.initialize();
            const provider = {
                id: "lab-prov",
                async listProfiles() {
                    return [{
                        profileId: "prof-lab",
                        revision: "r1",
                        label: "Lab",
                        accessSummary: "isolated",
                        modes: ["dedicated", "shared"],
                        available: true,
                        programs: ["bash"],
                        supportsBackground: true,
                    }];
                },
                async acquire() { throw new Error("unused"); },
                async releaseSession() {}, async stop() {}, async release() {},
            };
            const registry = new ToolsSandboxProviderRegistry();
            registry.register(provider);
            const storeAdapter = new CatalogToolsSandboxManagementStore(catalog);
            const workspaceProvider = {
                async listRoots() { return []; },
                async ensureAttached() { return { ok: true, path: "/tmp" }; },
                async retainForSandbox() { return { ok: true, workspaceRef: "wsref-lab-1", workspace: null, folderSpecs: [] }; },
                async describeForSandbox() { return { ok: true, workspace: null, folderSpecs: [] }; },
                async releaseSandbox() { return { ok: true }; },
            };
            const service = new ToolsSandboxManagementService({
                store: storeAdapter,
                providerRegistry: registry,
                workspaceProvider,
            });
            const caller = { provider: "aad", subject: "lab-alice", displayName: "Alice", isAdmin: false, adminScope: "unrestricted", roles: ["user"] };
            const owner = { provider: "aad", subject: "lab-alice", displayName: "Alice" };
            const ownerId = "aad:lab-alice";

            const sb = await service.createToolsSandbox(caller, {
                name: "lab-shared-box",
                profileId: "prof-lab",
                idempotencyKey: "lab-ik-1",
            });
            const s1 = crypto.randomUUID();
            await catalog.createSession(s1, {
                owner,
                toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId },
            });
            // Mark an active allocation & acquire_attempted so deleting s1 enqueues pending session cleanup
            await catalog.pool.query(
                `UPDATE ${qId(schema)}.tools_sandboxes
                    SET compute_state = 'running', allocation_id = 'alloc-lab-1'
                  WHERE sandbox_id = $1`,
                [sb.sandboxId],
            );
            await catalog.pool.query(
                `UPDATE ${qId(schema)}.session_sandbox_bindings
                    SET acquire_attempted = TRUE, agent_lease_epoch = 1
                  WHERE session_id = $1`,
                [s1],
            );

            // (a) Live member still active -> SANDBOX_IN_USE with retryable: false!
            const sbBefore = await catalog.getToolsSandbox(sb.sandboxId);
            await expect(
                service.deleteToolsSandbox(caller, { sandboxId: sb.sandboxId, version: sbBefore.version }),
            ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_IN_USE" && e.retryable === false);

            // (b) Add a second live member s2, delete s1 -> 1 live + 1 deleted waiting for cleanup -> STILL retryable: false!
            const s2 = crypto.randomUUID();
            await catalog.createSession(s2, {
                owner,
                toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId },
            });
            await catalog.pool.query(
                `UPDATE ${qId(schema)}.session_sandbox_bindings
                    SET acquire_attempted = TRUE, agent_lease_epoch = 1
                  WHERE session_id = $1`,
                [s2],
            );
            await catalog.softDeleteSession(s1);
            const sbMixed = await catalog.getToolsSandbox(sb.sandboxId);
            await expect(
                service.deleteToolsSandbox(caller, { sandboxId: sb.sandboxId, version: sbMixed.version }),
            ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_IN_USE" && e.retryable === false);

            // (c) Delete the last live member s2 -> ONLY deleted sessions waiting for session cleanup remain -> retryable: true!
            await catalog.softDeleteSession(s2);
            const sbDeletedOnly = await catalog.getToolsSandbox(sb.sandboxId);
            await expect(
                service.deleteToolsSandbox(caller, { sandboxId: sb.sandboxId, version: sbDeletedOnly.version }),
            ).rejects.toSatisfy(
                (e) => isToolsSandboxError(e)
                    && e.code === "SANDBOX_IN_USE"
                    && e.retryable === true
                    && /ended session lifetime.*cleanup/i.test(e.message),
            );

            // (d) Once session cleanup rows complete (marking bindings revoked), deleteToolsSandbox succeeds!
            await catalog.pool.query(
                `UPDATE ${qId(schema)}.tools_sandbox_cleanup
                    SET status = 'completed', updated_at = now()
                  WHERE sandbox_id = $1 AND scope = 'session'`,
                [sb.sandboxId],
            );
            await catalog.pool.query(
                `UPDATE ${qId(schema)}.session_sandbox_bindings
                    SET membership_state = 'revoked', updated_at = now()
                  WHERE sandbox_id = $1 AND membership_state = 'detaching'`,
                [sb.sandboxId],
            );
            const sbReady = await catalog.getToolsSandbox(sb.sandboxId);
            const delRes = await service.deleteToolsSandbox(caller, { sandboxId: sb.sandboxId, version: sbReady.version });
            expect(["deleting", "deleted"]).toContain(delRes.state);
        } finally {
            await catalog.close();
        }
    });
});
