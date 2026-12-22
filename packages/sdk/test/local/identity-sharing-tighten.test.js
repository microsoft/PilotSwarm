/**
 * Row 9 on a disposable PostgreSQL: an identity whose policy says no sharing hides its trees from everyone but the
 * owner. It does not revoke: grants, shared visibility and public canvas links stay stored, give no read while the policy
 * says no, and apply again when it allows sharing (the share lifecycle is unchanged).
 *
 * One persisted schema, three "deployments" (reseal + a new catalog's initialize(), as a restart does):
 *   1. default, x and y all allowed: grants, shared visibility and public canvas links are made on each tree.
 *   2. x private, y removed from the registry (an unresolved named identity): the rows are still there, but every read
 *      a non-owner has is refused (access snapshot, visible-id filter, the plain and paged session lists, the agent
 *      session list, the canvas link at the catalog and the portal, and the portal with ownership enforcement off);
 *      no new share, link or shared visibility is taken, also at create; the owner keeps full access.
 *   3. x and y allowed again: the old grants, visibility and links apply again.
 * Controls: the "default" tree keeps everything throughout. A legacy row ('@legacy-default', an old writer's create) is
 * unresolved under 3a-1 (a sentinel name never resolves, whatever its pin): private and unshareable throughout (BC2).
 *
 * Synthetic values only. Nothing is faked but the portal's transport edge: real migrations, catalog, triggers, access
 * predicate, management client listing, agent tool and portal decision.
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
import { PilotSwarmManagementClient } from "../../src/management-client.ts";
import { createInspectTools } from "../../src/inspect-tools.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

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

describe("row 9: a no-sharing identity hides its grants, shared visibility and public canvas links from every non-owner read", () => {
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

    it("allowed -> private/unresolved -> allowed across restarts: hidden, not revoked; owner and controls unaffected", { timeout: 180_000 }, async () => {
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
        await catalog.createSession("d1", { owner: alice, ...rootBinding("default") });
        await catalog.createSession("x1", { owner: alice, ...rootBinding("x") });
        await catalog.createSession("x1c", { owner: alice, parentSessionId: "x1" });
        await catalog.createSession("y1", { owner: alice, ...rootBinding("y") });
        // A legacy row: an old writer's create (no identity request) is stored as '@legacy-default'.
        await pool.query(`SELECT ${S}.cms_create_session($1, NULL, NULL, NULL, FALSE, NULL, NULL, NULL)`, ["L1"]);
        expect((await pool.query(`SELECT identity FROM ${S}.sessions WHERE session_id = 'L1'`)).rows[0].identity).toBe("@legacy-default");
        // Its owner is alice (an old writer recorded the owner separately), so the test can tell "private" from "refused to all".
        await pool.query(`INSERT INTO ${S}.session_owners (session_id, user_id)
            SELECT 'L1', user_id FROM ${S}.users WHERE provider = $1 AND subject = $2`, [alice.provider, alice.subject]);
        expect(Number((await pool.query(`SELECT count(*) FROM ${S}.session_owners WHERE session_id = 'L1'`)).rows[0].count)).toBe(1);

        const tokens = {};
        for (const id of ["d1", "x1", "x1c", "y1"]) {
            await catalog.grantSessionShare(id, bob, "write", alice);
            await catalog.setSessionVisibility(id, "shared_read");
            tokens[id] = token(id);
            await catalog.setCanvasShareLink(id, 1, tokens[id], "alice");
            expect(await catalog.resolveCanvasShareToken(tokens[id])).toEqual({ sessionId: id, slot: 1 });
            expect(await read(catalog, id, bob)).toEqual({ allowed: true });
            expect(await read(catalog, id, carol)).toEqual({ allowed: true });
        }

        // 3a-1 (BC2): the legacy row is unresolved, so it is unshareable from the start: no grant, no link is taken
        // (IDENTITY_UNAVAILABLE, as for any unresolved identity), and no non-owner reads it; its owner alice does (private).
        const legacyRefused = async (cat) => {
            await expect(cat.grantSessionShare("L1", bob, "write", alice)).rejects.toMatchObject({ code: "IDENTITY_UNAVAILABLE", status: 409 });
            await expect(cat.setCanvasShareLink("L1", 1, token("L1"), "alice")).rejects.toMatchObject({ code: "IDENTITY_UNAVAILABLE", status: 409 });
            expect(await shares("L1")).toEqual([]);
            expect(await links("L1")).toBe(0);
            for (const who of [bob, carol]) {
                expect(await read(cat, "L1", who)).toEqual({ allowed: false, notFound: true, identity: true });
                expect(await cat.filterVisibleSessionIds(["L1"], who, true)).toEqual([]);
            }
            expect(await read(cat, "L1", alice)).toEqual({ allowed: true });
        };
        await legacyRefused(catalog);

        // Read time: a process whose sealed registry already says x is private, and no longer registers y, refuses
        // their links and old grants before any restart (the rows are still there: only the current policy decides).
        deploy({ default: "allowed", x: "private" });
        expect(await catalog.resolveCanvasShareToken(tokens.x1)).toBeNull();
        expect(await catalog.resolveCanvasShareToken(tokens.x1c)).toBeNull();
        expect(await catalog.resolveCanvasShareToken(tokens.y1)).toBeNull();
        for (const id of ["x1", "y1"]) {
            // x is private (its policy); y is no longer registered, so y1 is unresolved and private by the identity rule.
            const hidden = id === "y1" ? { allowed: false, notFound: true, identity: true } : { allowed: false, notFound: true };
            expect(await shares(id)).toEqual([{ subject: bob.subject, access: "write" }]);
            expect(await read(catalog, id, bob)).toEqual(hidden);
            expect(await read(catalog, id, carol)).toEqual(hidden);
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

        // Every read a non-owner has: the plain list (management client, as the portal and MCP list), the agent's session
        // list, and the portal's decision with ownership enforcement off (no dark launch for a no-sharing tree).
        const mgmtFor = (cat) => Object.assign(Object.create(PilotSwarmManagementClient.prototype), { _started: true, _catalog: cat });
        const listedBy = async (cat, who) => (await mgmtFor(cat).listSessionsVisible({ ...who, systemVisible: true })).map((v) => v.sessionId);
        const agentListedBy = async (cat, who) => {
            const tools = createInspectTools({ catalog: cat, agentIdentity: "agent-tuner",
                resolveViewer: () => ({ ...who, isAdmin: false, isSystemPrincipal: false }) });
            const result = await tools.find((t) => t.name === "list_all_sessions").handler({ limit: 500 });
            return result.sessions.map((row) => row.sessionId);
        };
        const portalRead = async (cat, id, who) => {
            const portal = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
            portal.transport = {};
            try {
                portal._decideSessionAccess("getSession", "session:read", await cat.getSessionAccess(id, who), id,
                    { principal: who }, { isAdmin: false, effectiveEnforce: false });
                return "served";
            } catch (error) {
                return error?.status === 404 || /not found/i.test(String(error?.message)) ? "notFound" : String(error?.message);
            }
        };
        // Grants and visibility are kept on the tree's root (a child's share or visibility change writes its root).
        const rootOf = (id) => (id === "x1c" ? "x1" : id);
        const hidden = async (cat, id) => {
            // The rows stay: nothing is revoked.
            expect(await shares(rootOf(id))).toEqual([{ subject: bob.subject, access: "write" }]);
            expect(await visibility(rootOf(id))).toBe("shared_read");
            expect(await links(id)).toBe(1);
            // Every non-owner read is refused.
            expect(await cat.resolveCanvasShareToken(tokens[id])).toBeNull();
            for (const who of [bob, carol]) {
                // y1 is unresolved (y no longer registered): hidden by the identity rule; x is hidden by its private policy.
                expect(await read(cat, id, who)).toEqual(id === "y1" ? { allowed: false, notFound: true, identity: true } : { allowed: false, notFound: true });
                expect(await cat.filterVisibleSessionIds([id], who, true)).toEqual([]);
                expect(await listedBy(cat, who)).not.toContain(id);
                expect(await agentListedBy(cat, who)).not.toContain(id);
                expect(await portalRead(cat, id, who)).toBe("notFound");
            }
            // The owner keeps full access throughout. The portal's lists never show an identity the registry no longer
            // lists (y), owner included (identityRowShownTo, unchanged); the owner still reads it and the agent list shows it.
            expect(await read(cat, id, alice)).toEqual({ allowed: true });
            expect(await write(cat, id, alice)).toEqual({ allowed: true });
            if (id !== "y1") expect(await listedBy(cat, alice)).toContain(id);
            expect(await agentListedBy(cat, alice)).toContain(id);
            expect(await portalRead(cat, id, alice)).toBe("served");
        };
        const intact = async (cat, id) => {
            expect(await shares(rootOf(id))).toEqual([{ subject: bob.subject, access: "write" }]);
            expect(await visibility(rootOf(id))).toBe("shared_read");
            expect(await links(id)).toBe(1);
            expect(await cat.resolveCanvasShareToken(tokens[id])).toEqual({ sessionId: id, slot: 1 });
            expect(await read(cat, id, bob)).toEqual({ allowed: true });
            expect(await write(cat, id, bob)).toEqual({ allowed: true });
            expect(await read(cat, id, carol)).toEqual({ allowed: true });
            expect(await listedBy(cat, bob)).toContain(id);
            expect(await agentListedBy(cat, bob)).toContain(id);
        };

        // ── 2. restart: x private, y no longer registered (unresolved named identity) ──
        deploy({ default: "allowed", x: "private" });
        catalog = await startup(schema);
        for (const id of ["x1", "x1c", "y1"]) await hidden(catalog, id);
        // No new share on the unresolved identity, through the catalog or a raw write.
        // Row 9b: an unresolved identity is IDENTITY_UNAVAILABLE (409), never a policy reason.
        await expect(catalog.grantSessionShare("y1", carol, "read", alice)).rejects.toMatchObject({ code: "IDENTITY_UNAVAILABLE", status: 409 });
        await expect(catalog.setCanvasShareLink("y1", 2, token("y1b"), "alice")).rejects.toMatchObject({ code: "IDENTITY_UNAVAILABLE", status: 409 });
        const carolId = (await pool.query(`SELECT user_id FROM ${S}.users WHERE subject = $1`, [carol.subject])).rows[0].user_id;
        await expect(pool.query(`INSERT INTO ${S}.session_shares (session_id, user_id, access) VALUES ('y1', $1, 'read')`, [carolId]))
            .rejects.toThrow(/IDENTITY_SESSION_DENIED/);
        // No shared visibility at create either: a new root of x, and a new child of x1, are stored private.
        await catalog.createSession("x2", { owner: alice, ...rootBinding("x"), visibility: "shared_read" });
        await catalog.createSession("x1d", { owner: alice, parentSessionId: "x1", visibility: "shared_write" });
        expect(await visibility("x2")).toBe("private");
        expect(await visibility("x1d")).toBe("private");
        for (const id of ["x2", "x1d"]) expect(await read(catalog, id, carol)).toEqual({ allowed: false, notFound: true });
        // Controls: the allowed identity's tree keeps everything; the legacy row stays refused (unresolved, BC2).
        await intact(catalog, "d1");
        await legacyRefused(catalog);

        // ── 3. restart: x and y allowed again; the old grants, visibility and links apply again ──
        deploy({ default: "allowed", x: "allowed", y: "allowed" });
        catalog = await startup(schema);
        for (const id of ["x1", "x1c", "y1"]) await intact(catalog, id);
        await intact(catalog, "d1");
        await legacyRefused(catalog);
    });
});
