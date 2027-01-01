/**
 * Row 9 on a disposable PostgreSQL: the share lifecycle across a no-sharing period, and every read a non-owner has while
 * the identity says no sharing.
 *
 * One persisted schema, four "deployments" (reseal + a new catalog's initialize(), as a restart does):
 *   A0. x allowed: bob and carol get grants on alice's x1, a public canvas link on slot 1, a canvas KV record and an event.
 *   P1. x private: every record stays (grants, link, KV record, events); bob is refused by the paged management list, the
 *       portal's event, canvas-live and canvas-KV doors (ownership enforcement off), the SDK canvas-KV read and the link;
 *       alice reads all of it. Alice revokes carol's grant while private: the revoke takes effect.
 *   A1. x allowed again: bob's kept grant and the old link work again; carol's revoked grant does not come back. The link
 *       on slot 1 is replaced: the new token works, the old one does not. A fresh grant (dave) and a fresh link (slot 2) work.
 *   P2. x private again: no link works and bob is refused; alice still reads.
 *   A2. x allowed again: the replaced link stays replaced (new works, old does not), carol stays revoked, bob, dave and the
 *       fresh link work.
 * Control: alice's "default" tree d1 keeps its grant and link throughout.
 *
 * Synthetic values only. Nothing is faked but the portal's transport edge (it delegates to the real catalog).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv, ensureTestCatalogSchema } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import {
    registerIdentity, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests, ambientProvider,
} from "../../src/identity-registry.ts";
import { evaluateSessionAccess } from "../../api/src/session-authz.js";
import { readCanvasKv, writeCanvasKv } from "../../src/canvas-kv.ts";
import { PilotSwarmManagementClient } from "../../src/management-client.ts";
import { PortalRuntime } from "../../../app/web/runtime.js";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const tag = () => randomUUID().replace(/-/g, "").slice(0, 10);

function deploy(ids) {
    resetIdentityRegistryForTests();
    for (const [id, sharing] of Object.entries(ids)) {
        registerIdentity({ id, label: id.toUpperCase(), provider: ambientProvider(), default: id === "default", policy: { sharing } });
    }
    declareNoInteractionPolicy();
    sealIdentityRegistry({ env: {} });
}

async function caught(call) {
    try { await call(); return null; } catch (error) { return error; }
}

describe("row 9: the share lifecycle across a no-sharing period, and every non-owner read while it lasts", () => {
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
        await ensureTestCatalogSchema(schema, { store: getEnv().store });
        const catalog = await PgSessionCatalog.create(getEnv().store, schema);
        catalogs.push(catalog);
        await catalog.initialize();
        return catalog;
    }

    it("re-enable restores kept grants and links; revocation and link replacement made meanwhile hold; non-owner reads refused while private", { timeout: 180_000 }, async () => {
        const schema = `idlife_${tag()}`;
        schemas.push(schema);
        const S = `"${schema}"`;
        const user = (name) => ({ provider: "test", subject: `${name}-${tag()}` });
        const alice = user("alice"), bob = user("bob"), carol = user("carol"), dave = user("dave");
        const token = (name) => `hash-${name}-${tag()}`;
        const grantees = async (id) => (await pool.query(
            `SELECT u.subject FROM ${S}.session_shares sh JOIN ${S}.users u ON u.user_id = sh.user_id
              WHERE sh.session_id = $1 ORDER BY u.subject`, [id])).rows.map((r) => r.subject);
        const read = async (cat, id, who) => evaluateSessionAccess("session:read", await cat.getSessionAccess(id, who), { isAdmin: false });
        const mgmtFor = (cat) => Object.assign(Object.create(PilotSwarmManagementClient.prototype), { _started: true, _catalog: cat });
        const pagedFor = async (cat, who) => (await mgmtFor(cat).listSessionsPage({ limit: 100, viewer: { ...who, systemVisible: true } }))
            .sessions.map((s) => s.sessionId);
        const kvPrincipal = (who) => ({ kind: "user", provider: who.provider, subject: who.subject, isAdmin: false });
        const kvRead = async (cat, id, who) => {
            try { return (await readCanvasKv(cat, id, 1, kvPrincipal(who), { key: "app/state" })).entries.map((e) => e.v); }
            catch (error) { return error?.code ?? String(error?.message); }
        };
        // The portal's own doors for events, canvas data and canvas KV, as a signed-in caller reaches them. Ownership
        // enforcement is off (the default here): a no-sharing tree is enforced anyway.
        const portalFor = (cat) => {
            const portal = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
            portal.transport = {
                getSessionAccess: (id, who) => cat.getSessionAccess(id, who),
                getSessionIdentities: (ids) => cat.getSessionIdentities(ids),
            };
            return portal;
        };
        const door = async (cat, method, id, who) => {
            const error = await caught(() => portalFor(cat)._authorizeCall(method, { sessionId: id, slot: 1 }, { principal: who },
                { owner: who, isAdmin: false }));
            return error ? (error.status === 404 || /not found/i.test(String(error.message)) ? "notFound" : String(error.message)) : "allowed";
        };
        const DOORS = ["getSessionEvents", "getSessionEventsBefore", "getCanvasLive", "readCanvasKv"];

        // ── A0. x allowed ────────────────────────────────────────────
        deploy({ default: "allowed", x: "allowed" });
        let catalog = await startup(schema);
        await catalog.createSession("x1", { owner: alice, ...rootBinding("x") });
        await catalog.createSession("d1", { owner: alice, ...rootBinding("default") });
        await catalog.grantSessionShare("x1", bob, "read", alice);
        await catalog.grantSessionShare("x1", carol, "read", alice);
        await catalog.grantSessionShare("d1", bob, "read", alice);
        const T1 = token("t1");
        await catalog.setCanvasShareLink("x1", 1, T1, "alice");
        const D1 = token("d1");
        await catalog.setCanvasShareLink("d1", 1, D1, "alice");
        const wrote = await writeCanvasKv(catalog, "x1", 1, kvPrincipal(alice), [{ op: "put", key: "app/state", value: { n: 1 } }]);
        expect(wrote.results[0]?.ok, JSON.stringify(wrote)).toBe(true);
        await catalog.recordEvents("x1", [{ eventType: "assistant.message", data: { content: "kept" } }]);
        expect(await catalog.resolveCanvasShareToken(T1)).toEqual({ sessionId: "x1", slot: 1 });
        for (const who of [bob, carol]) {
            expect(await read(catalog, "x1", who)).toEqual({ allowed: true });
            expect(await pagedFor(catalog, who)).toContain("x1");
            expect(await kvRead(catalog, "x1", who)).toEqual([{ n: 1 }]);
            for (const m of DOORS) expect(await door(catalog, m, "x1", who), m).toBe("allowed");
        }

        // ── P1. x private: records kept, every non-owner read refused, owner reads ──
        deploy({ default: "allowed", x: "private" });
        catalog = await startup(schema);
        expect(await grantees("x1")).toEqual([bob.subject, carol.subject].sort());
        expect(Number((await pool.query(`SELECT count(*) FROM ${S}.canvas_share_links WHERE session_id = 'x1'`)).rows[0].count)).toBe(1);
        expect((await catalog.canvasKvGet("x1", 1, "app/state"))?.key).toBe("app/state");
        expect((await catalog.getSessionEvents("x1")).some((e) => e.eventType === "assistant.message")).toBe(true);
        expect(await catalog.resolveCanvasShareToken(T1)).toBeNull();
        for (const who of [bob, carol]) {
            expect(await read(catalog, "x1", who)).toEqual({ allowed: false, notFound: true });
            expect(await pagedFor(catalog, who)).not.toContain("x1");
            expect(await kvRead(catalog, "x1", who)).toBe("FORBIDDEN");
            for (const m of DOORS) expect(await door(catalog, m, "x1", who), m).toBe("notFound");
        }
        expect(await read(catalog, "x1", alice)).toEqual({ allowed: true });
        expect(await pagedFor(catalog, alice)).toContain("x1");
        expect(await kvRead(catalog, "x1", alice)).toEqual([{ n: 1 }]);
        for (const m of DOORS) expect(await door(catalog, m, "x1", alice), m).toBe("allowed");
        // The owner revokes carol's grant while sharing is off: the revoke itself is not refused, and it takes effect.
        await catalog.revokeSessionShare("x1", carol);
        expect(await grantees("x1")).toEqual([bob.subject]);
        // No new grant or link while private.
        // Row 9b: the typed refusal of the identity's policy.
        expect((await caught(() => catalog.grantSessionShare("x1", dave, "read", alice)))?.code).toBe("SHARING_DISABLED_BY_IDENTITY_POLICY");
        expect((await caught(() => catalog.setCanvasShareLink("x1", 1, token("p1"), "alice")))?.code).toBe("SHARING_DISABLED_BY_IDENTITY_POLICY");
        // Control: the default tree is unaffected.
        expect(await read(catalog, "d1", bob)).toEqual({ allowed: true });
        expect(await catalog.resolveCanvasShareToken(D1)).toEqual({ sessionId: "d1", slot: 1 });

        // ── A1. x allowed again: kept grant and old link work; revoked grant does not return; replace and fresh ──
        deploy({ default: "allowed", x: "allowed" });
        catalog = await startup(schema);
        expect(await read(catalog, "x1", bob)).toEqual({ allowed: true });
        expect(await pagedFor(catalog, bob)).toContain("x1");
        expect(await kvRead(catalog, "x1", bob)).toEqual([{ n: 1 }]);
        expect(await catalog.resolveCanvasShareToken(T1)).toEqual({ sessionId: "x1", slot: 1 });
        expect(await read(catalog, "x1", carol)).toEqual({ allowed: false, notFound: true });
        expect(await pagedFor(catalog, carol)).not.toContain("x1");
        // Replace the link on the same slot: the new token works, the old one does not.
        const T2 = token("t2");
        await catalog.setCanvasShareLink("x1", 1, T2, "alice");
        expect(await catalog.resolveCanvasShareToken(T2)).toEqual({ sessionId: "x1", slot: 1 });
        expect(await catalog.resolveCanvasShareToken(T1)).toBeNull();
        // A fresh grant and a fresh link on another slot work.
        await catalog.grantSessionShare("x1", dave, "read", alice);
        expect(await read(catalog, "x1", dave)).toEqual({ allowed: true });
        const T3 = token("t3");
        await catalog.setCanvasShareLink("x1", 2, T3, "alice");
        expect(await catalog.resolveCanvasShareToken(T3)).toEqual({ sessionId: "x1", slot: 2 });

        // ── P2. private again: no link works, non-owners refused, owner reads ──
        deploy({ default: "allowed", x: "private" });
        catalog = await startup(schema);
        for (const t of [T1, T2, T3]) expect(await catalog.resolveCanvasShareToken(t)).toBeNull();
        for (const who of [bob, carol, dave]) {
            expect(await read(catalog, "x1", who)).toEqual({ allowed: false, notFound: true });
            for (const m of DOORS) expect(await door(catalog, m, "x1", who), m).toBe("notFound");
        }
        expect(await read(catalog, "x1", alice)).toEqual({ allowed: true });

        // ── A2. allowed again: the replacement and the revocation still hold ──
        deploy({ default: "allowed", x: "allowed" });
        catalog = await startup(schema);
        expect(await catalog.resolveCanvasShareToken(T2)).toEqual({ sessionId: "x1", slot: 1 });
        expect(await catalog.resolveCanvasShareToken(T1)).toBeNull();
        expect(await catalog.resolveCanvasShareToken(T3)).toEqual({ sessionId: "x1", slot: 2 });
        expect(await grantees("x1")).toEqual([bob.subject, dave.subject].sort());
        for (const who of [bob, dave]) expect(await read(catalog, "x1", who)).toEqual({ allowed: true });
        expect(await read(catalog, "x1", carol)).toEqual({ allowed: false, notFound: true });
        // Control throughout.
        expect(await read(catalog, "d1", bob)).toEqual({ allowed: true });
        expect(await catalog.resolveCanvasShareToken(D1)).toEqual({ sessionId: "d1", slot: 1 });
    });
});
