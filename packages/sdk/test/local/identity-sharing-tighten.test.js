/**
 * Row 9 High 3 on a disposable PostgreSQL: tightening an identity's sharing revokes, it does not hide.
 *
 * One persisted schema, three "deployments" (reseal + a new catalog's initialize(), as a restart does):
 *   1. default, x and y all allowed: grants, shared visibility and public canvas links are made on each tree.
 *   2. x private, y removed from the registry (an unresolved named identity): their grants, shared visibility and
 *      public links are gone (rows deleted, visibility reset), link reads are refused, the owner keeps full access.
 *      Before that restart, a process whose registry already says x is private refuses x's link at read time.
 *   3. x and y allowed again: nothing comes back; only a fresh owner share works.
 * Controls: the "default" tree and a legacy row ('@legacy-default', pinned to "default") keep everything throughout.
 *
 * Synthetic values only. Nothing is faked: real migrations, catalog, triggers and access predicate.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { randomUUID, createHash } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import {
    registerIdentity, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests, ambientProvider,
} from "../../src/identity-registry.ts";
import { evaluateSessionAccess } from "../../api/src/session-authz.js";
import { PortalRuntime } from "../../../app/web/runtime.js";

const getEnv = useSuiteEnv(import.meta.url);
const hashOf = (raw) => createHash("sha256").update(raw, "utf8").digest("hex");
const tag = () => randomUUID().replace(/-/g, "").slice(0, 10);

/** Ambient identities; `ids` maps each registered id to its sharing policy. */
function deploy(ids) {
    resetIdentityRegistryForTests();
    for (const [id, sharing] of Object.entries(ids)) {
        registerIdentity({ id, label: id.toUpperCase(), provider: ambientProvider(), default: id === "default", policy: { sharing } });
    }
    declareNoInteractionPolicy();
    sealIdentityRegistry({ env: {} });
}

describe("row 9 High 3: tightening sharing revokes grants, shared visibility and public canvas links", () => {
    let pool;
    const schemas = [];
    const catalogs = [];
    beforeAll(() => { pool = new pg.Pool({ connectionString: getEnv().store, max: 4 }); });
    afterAll(async () => {
        resetIdentityRegistryForTests();
        for (const c of catalogs) await c.close?.().catch(() => {});
        for (const schema of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
        await pool.end();
    });

    async function startup(schema) {
        const catalog = await PgSessionCatalog.create(getEnv().store, schema);
        catalogs.push(catalog);
        await catalog.initialize();
        return catalog;
    }

    it("allowed -> private/unresolved -> allowed across restarts: revoked, not hidden; owner and controls unaffected", { timeout: 180_000 }, async () => {
        const schema = `idtgt_${tag()}`;
        schemas.push(schema);
        const S = `"${schema}"`;
        const alice = { provider: "test", subject: `alice-${tag()}` };
        const bob = { provider: "test", subject: `bob-${tag()}` };
        const carol = { provider: "test", subject: `carol-${tag()}` };
        const token = (id) => `hash-${id}-${tag()}`;
        const shares = async (id) => (await pool.query(
            `SELECT u.subject, sh.access FROM ${S}.session_shares sh JOIN ${S}.users u ON u.user_id = sh.user_id
              WHERE sh.session_id = $1 ORDER BY u.subject`, [id])).rows;
        const visibility = async (id) => (await pool.query(`SELECT visibility FROM ${S}.sessions WHERE session_id = $1`, [id])).rows[0].visibility;
        const links = async (id) => Number((await pool.query(`SELECT count(*) FROM ${S}.canvas_share_links WHERE session_id = $1`, [id])).rows[0].count);
        const read = async (catalog, id, who) => evaluateSessionAccess("session:read", await catalog.getSessionAccess(id, who), { isAdmin: false });
        const write = async (catalog, id, who) => evaluateSessionAccess("session:write", await catalog.getSessionAccess(id, who), { isAdmin: false });

        // ── 1. everything allowed ───────────────────────────────────
        deploy({ default: "allowed", x: "allowed", y: "allowed" });
        let catalog = await startup(schema);
        for (const who of [bob, carol]) {
            await pool.query(`INSERT INTO ${S}.users (provider, subject) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [who.provider, who.subject]);
        }
        await catalog.createSession("d1", { owner: alice, identityId: "default" });
        await catalog.createSession("x1", { owner: alice, identityId: "x" });
        await catalog.createSession("x1c", { owner: alice, parentSessionId: "x1" });
        await catalog.createSession("y1", { owner: alice, identityId: "y" });
        // A legacy row: an old writer's create (no identity request) is stored as '@legacy-default'.
        await pool.query(`SELECT ${S}.cms_create_session($1, NULL, NULL, NULL, FALSE, NULL, NULL, NULL)`, ["L1"]);
        expect((await pool.query(`SELECT identity FROM ${S}.sessions WHERE session_id = 'L1'`)).rows[0].identity).toBe("@legacy-default");

        const tokens = {};
        for (const id of ["d1", "x1", "x1c", "y1", "L1"]) {
            await catalog.grantSessionShare(id, bob, "write", alice);
            await catalog.setSessionVisibility(id, "shared_read");
            tokens[id] = token(id);
            await catalog.setCanvasShareLink(id, 1, tokens[id], "alice");
            expect(await catalog.resolveCanvasShareToken(tokens[id])).toEqual({ sessionId: id, slot: 1 });
            expect(await read(catalog, id, bob)).toEqual({ allowed: true });
            expect(await read(catalog, id, carol)).toEqual({ allowed: true });
        }

        // Read time: a process whose sealed registry already says x is private, and no longer registers y, refuses
        // their links and old grants before any restart (the rows are still there: only the current policy decides).
        deploy({ default: "allowed", x: "private" });
        expect(await catalog.resolveCanvasShareToken(tokens.x1)).toBeNull();
        expect(await catalog.resolveCanvasShareToken(tokens.x1c)).toBeNull();
        expect(await catalog.resolveCanvasShareToken(tokens.y1)).toBeNull();
        for (const id of ["x1", "y1"]) {
            expect(await shares(id)).toEqual([{ subject: bob.subject, access: "write" }]);
            expect(await read(catalog, id, bob)).toEqual({ allowed: false, notFound: true });
            expect(await read(catalog, id, carol)).toEqual({ allowed: false, notFound: true });
            expect(await catalog.filterVisibleSessionIds([id], bob, true)).toEqual([]);
            expect(await read(catalog, id, alice)).toEqual({ allowed: true });
        }
        expect(await catalog.resolveCanvasShareToken(tokens.d1)).toEqual({ sessionId: "d1", slot: 1 });
        // The portal's share doors check too, whatever the transport's hash lookup answers (the faked edge: a remote
        // or older catalog that still returns the link's scope). Identities come from the real catalog.
        const portal = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
        portal.start = async () => {};
        const linkCatalog = catalog;
        const scopeFor = { "raw-x1": { sessionId: "x1", slot: 1 }, "raw-d1": { sessionId: "d1", slot: 1 } };
        let asked = null;
        portal.transport = {
            getSessionAccess: (id, who) => linkCatalog.getSessionAccess(id, who),
            getSessionIdentities: (ids) => linkCatalog.getSessionIdentities(ids),
            resolveCanvasShareTokenHash: async (hash) => { asked = hash; return scopeFor[asked === hashOf("raw-x1") ? "raw-x1" : "raw-d1"]; },
        };
        expect(await portal.resolveCanvasShareToken("raw-x1")).toBeNull();
        expect(asked).toBe(hashOf("raw-x1"));
        expect(await portal.resolveCanvasShareToken("raw-d1")).toEqual({ sessionId: "d1", slot: 1 });

        const revoked = async (cat, id) => {
            expect(await shares(id)).toEqual([]);
            expect(await visibility(id)).toBe("private");
            expect(await links(id)).toBe(0);
            expect(await cat.resolveCanvasShareToken(tokens[id])).toBeNull();
            expect(await read(cat, id, bob)).toEqual({ allowed: false, notFound: true });
            expect(await read(cat, id, carol)).toEqual({ allowed: false, notFound: true });
            expect(await cat.filterVisibleSessionIds([id], bob, true)).toEqual([]);
            // The owner keeps full access throughout.
            expect(await read(cat, id, alice)).toEqual({ allowed: true });
            expect(await write(cat, id, alice)).toEqual({ allowed: true });
        };
        const intact = async (cat, id) => {
            expect(await shares(id)).toEqual([{ subject: bob.subject, access: "write" }]);
            expect(await visibility(id)).toBe("shared_read");
            expect(await links(id)).toBe(1);
            expect(await cat.resolveCanvasShareToken(tokens[id])).toEqual({ sessionId: id, slot: 1 });
            expect(await read(cat, id, bob)).toEqual({ allowed: true });
            expect(await write(cat, id, bob)).toEqual({ allowed: true });
            expect(await read(cat, id, carol)).toEqual({ allowed: true });
        };

        // ── 2. restart: x private, y no longer registered (unresolved named identity) ──
        deploy({ default: "allowed", x: "private" });
        catalog = await startup(schema);
        for (const id of ["x1", "x1c", "y1"]) await revoked(catalog, id);
        // No new share on the unresolved identity, through the catalog or a raw write.
        await expect(catalog.grantSessionShare("y1", carol, "read", alice)).rejects.toThrow(/cannot be shared/);
        await expect(catalog.setCanvasShareLink("y1", 2, token("y1b"), "alice")).rejects.toThrow(/cannot be shared/);
        const carolId = (await pool.query(`SELECT user_id FROM ${S}.users WHERE subject = $1`, [carol.subject])).rows[0].user_id;
        await expect(pool.query(`INSERT INTO ${S}.session_shares (session_id, user_id, access) VALUES ('y1', $1, 'read')`, [carolId]))
            .rejects.toThrow(/IDENTITY_SESSION_DENIED/);
        // Controls: the allowed identity's tree and the legacy pinned row keep everything.
        await intact(catalog, "d1");
        await intact(catalog, "L1");

        // ── 3. restart: x and y allowed again; nothing returns, only a fresh owner share works ──
        deploy({ default: "allowed", x: "allowed", y: "allowed" });
        catalog = await startup(schema);
        for (const id of ["x1", "x1c", "y1"]) await revoked(catalog, id);
        await intact(catalog, "d1");
        await intact(catalog, "L1");
        await catalog.grantSessionShare("x1", bob, "read", alice);
        expect(await read(catalog, "x1", bob)).toEqual({ allowed: true });
        expect(await read(catalog, "x1", carol)).toEqual({ allowed: false, notFound: true });
        const fresh = token("x1-fresh");
        await catalog.setCanvasShareLink("x1", 1, fresh, "alice");
        expect(await catalog.resolveCanvasShareToken(fresh)).toEqual({ sessionId: "x1", slot: 1 });
        expect(await catalog.resolveCanvasShareToken(tokens.x1)).toBeNull();
    });
});
