/**
 * Row 9b on a disposable PostgreSQL: why a session cannot be shared. One server decision (sessionSharingFor) reaches every
 * surface an authorized viewer has: the session detail, the plain and paged list items, and the typed refusal of each
 * sharing door (shared visibility, a new or widened grant, a new or renewed public canvas link). The refusal writes
 * nothing; narrowing to private and revocation stay open; an unresolved identity gets IDENTITY_UNAVAILABLE, never a reason.
 *
 * Synthetic values only. Nothing is faked but the orchestration store's status reads (the duroxide client edge): real
 * migrations, catalog, triggers, registry and management client.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv, ensureTestCatalogSchema } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import {
    registerIdentity, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests, ambientProvider,
} from "../../src/identity-registry.ts";
import { SharingDisabledError } from "../../src/identity-sessions.ts";
import { PilotSwarmManagementClient } from "../../src/management-client.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const tag = () => randomUUID().replace(/-/g, "").slice(0, 10);
const CODE = "SHARING_DISABLED_BY_IDENTITY_POLICY";
const R1 = "Sharing is off for this example identity.";
const R2 = "Sharing stays off here: a new wording.";
const LEGACY = "This session\u2019s identity policy does not allow sharing.";

/** `x` is the identity under test; `reason` undefined registers the legacy fallback. `y` is registered unless omitted. */
function deploy({ x, reason, y = true }) {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Shared", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "x", label: "X Label", provider: ambientProvider(),
        policy: { sharing: x, ...(reason !== undefined ? { sharingDisabledReason: reason } : {}) } });
    if (y) registerIdentity({ id: "y", label: "Y Label", provider: ambientProvider(), policy: { sharing: "allowed" } });
    declareNoInteractionPolicy();
    sealIdentityRegistry({ env: {} });
}

const disabled = (reason) => ({ allowed: false, reasonCode: CODE, reason });

async function caught(fn) {
    try { await fn(); } catch (error) { return error; }
    throw new Error("expected a refusal");
}

describe("row 9b: one typed sharing decision across detail, lists and refusals", () => {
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

    async function fixture() {
        const schema = `id9b_${tag()}`;
        schemas.push(schema);
        await ensureTestCatalogSchema(schema, { store: getEnv().store });
        const catalog = await PgSessionCatalog.create(getEnv().store, schema);
        catalogs.push(catalog);
        await catalog.initialize();
        const S = `"${schema}"`;
        const alice = { provider: "test", subject: `alice-${tag()}` };
        const bob = { provider: "test", subject: `bob-${tag()}` };
        const carol = { provider: "test", subject: `carol-${tag()}` };
        for (const who of [alice, bob, carol]) {
            await pool.query(`INSERT INTO ${S}.users (provider, subject) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [who.provider, who.subject]);
        }
        // The duroxide client is the external edge: no orchestration status is known for these rows.
        const mgmt = Object.assign(Object.create(PilotSwarmManagementClient.prototype), {
            _started: true, _catalog: catalog,
            _duroxideClient: { getInstanceInfo: async () => null, getStatus: async () => null },
        });
        const state = async (id) => ({
            visibility: (await pool.query(`SELECT visibility FROM ${S}.sessions WHERE session_id = $1`, [id])).rows[0].visibility,
            shares: (await pool.query(`SELECT u.subject, sh.access FROM ${S}.session_shares sh JOIN ${S}.users u ON u.user_id = sh.user_id
                                         WHERE sh.session_id = $1 ORDER BY u.subject`, [id])).rows,
            links: (await pool.query(`SELECT slot, token_hash FROM ${S}.canvas_share_links WHERE session_id = $1 ORDER BY slot`, [id])).rows,
        });
        /** The decision as each read surface shows it to the owner. */
        const reads = async (id) => {
            const detail = await mgmt.getSession(id);
            const page = await mgmt.listSessionsPage({ viewer: alice, limit: 200 });
            const plain = await mgmt.listSessions();
            const visible = await mgmt.listSessionsVisible({ ...alice, systemVisible: true });
            return [detail, page.sessions.find((s) => s.sessionId === id), plain.find((s) => s.sessionId === id), visible.find((s) => s.sessionId === id)];
        };
        return { catalog, mgmt, alice, bob, carol, state, reads };
    }

    /** Every refusal door, each through the real catalog: returns the errors and checks nothing was written. */
    async function refuseAll(f, id, { bobHasRead }) {
        const before = await f.state(id);
        const errors = [
            await caught(() => f.catalog.setSessionVisibility(id, "shared_read")),
            await caught(() => f.catalog.setSessionVisibility(id, "shared_write")),
            await caught(() => f.catalog.grantSessionShare(id, f.carol, "read", f.alice)),
            // Expand: bob's retained read grant to write (or a new one when he has none).
            await caught(() => f.catalog.grantSessionShare(id, f.bob, "write", f.alice)),
            // A new link (slot 2) and a renewal of the retained one (slot 1).
            await caught(() => f.catalog.setCanvasShareLink(id, 2, `hash-new-${tag()}`, "alice")),
            await caught(() => f.catalog.setCanvasShareLink(id, 1, `hash-renew-${tag()}`, "alice")),
        ];
        expect(await f.state(id)).toEqual(before);
        if (bobHasRead) expect(before.shares).toEqual([{ subject: f.bob.subject, access: "read" }]);
        return errors;
    }

    it("A1: detail, every list item and every refusal carry the byte-identical decision; a reason-only change updates all", { timeout: 180_000 }, async () => {
        deploy({ x: "private", reason: R1 });
        const f = await fixture();
        await f.catalog.createSession("x1", { owner: f.alice, ...rootBinding("x") });
        await f.catalog.createSession("x1c", { owner: f.alice, parentSessionId: "x1" });
        await f.catalog.createSession("d1", { owner: f.alice, ...rootBinding("default") });

        for (const id of ["x1", "x1c"]) {
            const views = await f.reads(id);
            for (const view of views) expect(JSON.stringify(view.sharing)).toBe(JSON.stringify(disabled(R1)));
            for (const error of await refuseAll(f, id, { bobHasRead: false })) {
                expect(error).toBeInstanceOf(SharingDisabledError);
                expect(error.status).toBe(403);
                expect(error.code).toBe(CODE);
                expect(error.message).toBe(R1);
                expect(error.identityId).toBe("x");
                expect(error.identityLabel).toBe("X Label");
                expect(JSON.stringify(error.sharing)).toBe(JSON.stringify(views[0].sharing));
            }
        }
        // The shareable identity: { allowed: true } everywhere, and the doors are open.
        for (const view of await f.reads("d1")) expect(view.sharing).toEqual({ allowed: true });

        // Only the configured reason changes (a restart with new wording): every read and every refusal follow it.
        deploy({ x: "private", reason: R2 });
        for (const view of await f.reads("x1")) expect(JSON.stringify(view.sharing)).toBe(JSON.stringify(disabled(R2)));
        for (const error of await refuseAll(f, "x1", { bobHasRead: false })) expect(JSON.stringify(error.sharing)).toBe(JSON.stringify(disabled(R2)));
        // No configured reason: the legacy text.
        deploy({ x: "private" });
        for (const view of await f.reads("x1")) expect(view.sharing).toEqual(disabled(LEGACY));
    });

    it("A1: a manually private session of a shareable identity is { allowed: true }: visibility is not policy", { timeout: 120_000 }, async () => {
        deploy({ x: "allowed" });
        const f = await fixture();
        await f.catalog.createSession("x1", { owner: f.alice, ...rootBinding("x") });
        expect((await f.state("x1")).visibility).toBe("private");
        const views = await f.reads("x1");
        // The list items carry visibility (the detail view does not); it stays private.
        for (const view of views.slice(1)) expect(view.visibility).toBe("private");
        for (const view of views) {
            expect(view.sharing).toEqual({ allowed: true });
            expect(view.identityId).toBe("x");
            expect(view.identityLabel).toBe("X Label");
        }
        await f.catalog.setSessionVisibility("x1", "shared_read");
        await f.catalog.grantSessionShare("x1", f.bob, "read", f.alice);
        expect((await f.state("x1")).visibility).toBe("shared_read");
    });

    it("A1: an unresolved stored identity is IDENTITY_UNAVAILABLE with no reason, and its reads carry no decision", { timeout: 120_000 }, async () => {
        deploy({ x: "allowed" });
        const f = await fixture();
        await f.catalog.createSession("y1", { owner: f.alice, ...rootBinding("y") });
        deploy({ x: "allowed", y: false });
        const before = await f.state("y1");
        for (const op of [
            () => f.catalog.setSessionVisibility("y1", "shared_read"),
            () => f.catalog.grantSessionShare("y1", f.bob, "read", f.alice),
            () => f.catalog.setCanvasShareLink("y1", 1, `hash-${tag()}`, "alice"),
        ]) {
            const error = await caught(op);
            expect(error.code).toBe("IDENTITY_UNAVAILABLE");
            expect(error.status).toBe(409);
            expect(error).not.toBeInstanceOf(SharingDisabledError);
            expect(error.sharing).toBeUndefined();
            expect(error.message).not.toMatch(/sharing/i);
        }
        expect(await f.state("y1")).toEqual(before);
        const detail = await f.mgmt.getSession("y1");
        expect(detail.sharing).toBeUndefined();
        expect(detail.identityId).toBeUndefined();
    });

    it("A2/A3: tightened after the list was read: the click gets the current reason, nothing is written; narrowing and revocation stay open", { timeout: 180_000 }, async () => {
        deploy({ x: "allowed" });
        const f = await fixture();
        await f.catalog.createSession("x1", { owner: f.alice, ...rootBinding("x") });
        await f.catalog.grantSessionShare("x1", f.bob, "read", f.alice);
        await f.catalog.setSessionVisibility("x1", "shared_read");
        await f.catalog.setCanvasShareLink("x1", 1, `hash-old-${tag()}`, "alice");
        const listed = (await f.mgmt.listSessionsPage({ viewer: f.alice, limit: 200 })).sessions.find((s) => s.sessionId === "x1");
        expect(listed.sharing).toEqual({ allowed: true });

        // The policy tightens between the list and the click.
        deploy({ x: "private", reason: R1 });
        for (const error of await refuseAll(f, "x1", { bobHasRead: true })) {
            expect(error).toBeInstanceOf(SharingDisabledError);
            expect(error.sharing).toEqual(disabled(R1));
        }
        // Owner cleanup: the retained shared visibility narrows to private, the retained grant and link are removed.
        await f.catalog.setSessionVisibility("x1", "private");
        await f.catalog.revokeSessionShare("x1", f.bob);
        expect(await f.catalog.removeCanvasShareLink("x1", 1)).toBe(true);
        expect(await f.state("x1")).toEqual({ visibility: "private", shares: [], links: [] });
        // Narrowing an already private session is a no-op, never a refusal.
        await f.catalog.setSessionVisibility("x1", "private");
    });

    it("A3: flag off (the implicit default only): every session reads { allowed: true } and the doors work as before", { timeout: 120_000 }, async () => {
        resetIdentityRegistryForTests();
        sealIdentityRegistry({ env: {} });
        const f = await fixture();
        await f.catalog.createSession("d1", { owner: f.alice, ...rootBinding() });
        for (const view of await f.reads("d1")) expect(view.sharing).toEqual({ allowed: true });
        await f.catalog.setSessionVisibility("d1", "shared_read");
        await f.catalog.grantSessionShare("d1", f.bob, "read", f.alice);
        await f.catalog.setCanvasShareLink("d1", 1, `hash-${tag()}`, "alice");
        expect(await f.state("d1")).toMatchObject({ visibility: "shared_read", shares: [{ subject: f.bob.subject, access: "read" }] });
    });
});
