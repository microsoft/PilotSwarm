/**
 * Identity names on a disposable PostgreSQL (CMS 0114): Workflow runs carry their session's name, provider pin and owner
 * pair, and group listings apply each stored name's current registered visibility.
 *
 * The rules this file tested for the interim migration 0117 (sentinel backfill, old writers' sentinel rows, pin once)
 * are gone: CMS 0114 stores exact registered names only and refuses a root without one; identity-main-upgrade.test.js
 * covers the storage rules and the one-time upgrade from main.
 *
 * Synthetic values only.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv, ensureTestCatalogSchema } from "../helpers/local-env.js";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { runMigrations } from "../../src/pg-migrator.ts";
import { PgSessionCatalog } from "../../src/cms.ts";
import { PilotSwarmManagementClient } from "../../src/management-client.ts";
import {
    registerIdentity, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests, ambientProvider,
} from "../../src/identity-registry.ts";

import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const SEED = 0x63_6d_73;
const tag = () => randomUUID().replace(/-/g, "").slice(0, 10);

describe("migration 0114: identity names on Workflow runs and in group listings", () => {
    let pool;
    const schemas = [];
    const newSchema = () => { const name = `idn_${tag()}`; schemas.push(name); return name; };

    beforeAll(() => { pool = new pg.Pool({ connectionString: getEnv().store, max: 4 }); });
    afterAll(async () => {
        resetIdentityRegistryForTests();
        for (const schema of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
        await pool.end();
    });

    it("Workflow runs carry their session's name, pin and owner pair, copied at insert and immutable", { timeout: 120_000 }, async () => {
        const schema = newSchema();
        await runMigrations(pool, schema, CMS_MIGRATIONS(schema), SEED);
        const cols = (await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'workflow_runs'`, [schema])).rows.map((r) => r.column_name);
        expect(cols).toEqual(expect.arrayContaining(["identity", "identity_binding", "identity_provider", "identity_subject"]));
        const trig = (await pool.query(`SELECT tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = $1 AND c.relname = 'workflow_runs' AND NOT t.tgisinternal`, [schema])).rows.map((r) => r.tgname);
        expect(trig).toContain("cms_workflow_runs_identity_biu");
        const outbox = (await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'workflow_outbox'`, [schema])).rows.map((r) => r.column_name);
        expect(outbox).toContain("admission_fingerprint");
    });

    it("IDR-GRP-1 a group's count, its scoped page and its members apply each identity's current registered visibility, for the owner and a nonowner", { timeout: 120_000 }, async () => {
        const configure = (withGhost) => {
            resetIdentityRegistryForTests();
            registerIdentity({ id: "team", label: "Team", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
            registerIdentity({ id: "solo", label: "Solo", provider: ambientProvider(), policy: { sharing: "private" } });
            if (withGhost) registerIdentity({ id: "ghost", label: "Ghost", provider: ambientProvider(), policy: { sharing: "allowed" } });
            declareNoInteractionPolicy();
            sealIdentityRegistry({ env: {} });
        };
        configure(true);
        const schema = newSchema();
        await ensureTestCatalogSchema(schema, { store: getEnv().store });
        const catalog = await PgSessionCatalog.create(getEnv().store, schema);
        try {
            await catalog.initialize();
            const alice = { provider: "test", subject: `alice-${tag()}` };
            const bob = { provider: "test", subject: `bob-${tag()}` };
            // Every row is ACL-readable (shared_read) and placed: open (t1), private (s1), and a name that is no longer
            // registered (g1, written while "ghost" was registered).
            await catalog.createSession("t1", { owner: alice, ...rootBinding("team"), visibility: "shared_read" });
            await catalog.createSession("s1", { owner: alice, ...rootBinding("solo"), visibility: "shared_read" });
            await catalog.createSession("g1", { owner: alice, ...rootBinding("ghost"), visibility: "shared_read" });
            configure(false);
            const mgmt = Object.create(PilotSwarmManagementClient.prototype);
            mgmt._started = true;
            mgmt._catalog = catalog;
            const observe = async (who, groupId) => {
                await catalog.createSessionGroup({ groupId, title: groupId, owner: who });
                const viewer = { provider: who.provider, subject: who.subject, isAdmin: false };
                await catalog.placeSessionsInGroup(viewer, ["t1", "s1", "g1"], groupId);
                const placement = { provider: who.provider, subject: who.subject };
                const count = (await catalog.listSessionGroups(viewer)).find((g) => g.groupId === groupId)?.memberCount;
                const page = (await mgmt.listSessionsPage({ limit: 50, viewer: placement, placement })).sessions
                    .filter((row) => row.viewerGroupId === groupId).map((row) => row.sessionId).sort();
                const members = (await mgmt.listGroupSessions(groupId, placement)).map((row) => row.sessionId).sort();
                const catalogMembers = (await catalog.listGroupSessions(groupId, placement)).map((row) => row.sessionId).sort();
                return { count, page, members, catalogMembers };
            };
            expect(await observe(bob, "g-bob")).toEqual({ count: 1, page: ["t1"], members: ["t1"], catalogMembers: ["t1"] });
            expect(await observe(alice, "g-alice")).toEqual({ count: 2, page: ["s1", "t1"], members: ["s1", "t1"], catalogMembers: ["s1", "t1"] });
        } finally { await catalog.close(); resetIdentityRegistryForTests(); }
    });
});
