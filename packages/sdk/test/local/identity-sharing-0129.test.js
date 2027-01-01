/**
 * Row 9 on a disposable PostgreSQL: sharing per session identity (migration 0130 and the catalog).
 *
 * Two ambient identities, "default" and "x", swap their policy.sharing across a restart (a reseal followed by a new
 * catalog's initialize(), which records the sealed settings in identity_sharing). Only an enabled, authorized share
 * works. A disabled identity: no grant row is written (TypeScript refusal and the database guard behind it, which a raw
 * write meets too), no visibility change, and its old grants and shared visibility give no visibility or reads. The owner
 * and the owner's own tree keep their access.
 *
 * Synthetic values only.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv, ensureTestCatalogSchema } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import {
    registerIdentity, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests, ambientProvider,
    ownerTokenBrokerProvider,
} from "../../src/identity-registry.ts";
import { checkSessionInteraction } from "../../src/identity-sessions.ts";
import { evaluateSessionAccess } from "../../api/src/session-authz.js";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const tag = () => randomUUID().replace(/-/g, "").slice(0, 10);

function deploy(privateId) {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true,
        policy: { sharing: privateId === "default" ? "private" : "allowed" } });
    registerIdentity({ id: "x", label: "X", provider: ambientProvider(),
        policy: { sharing: privateId === "x" ? "private" : "allowed" } });
    declareNoInteractionPolicy();
    sealIdentityRegistry({ env: {} });
}

describe("row 9: sharing follows each identity's registered policy", () => {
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

    /** A "restart": a new catalog on the same schema, initialized under the current sealed registry. */
    async function startup(schema) {
        await ensureTestCatalogSchema(schema, { store: getEnv().store });
        const catalog = await PgSessionCatalog.create(getEnv().store, schema);
        catalogs.push(catalog);
        await catalog.initialize();
        return catalog;
    }

    it("two identities swap sharing across a restart; only an enabled, authorized share works", { timeout: 180_000 }, async () => {
        const schema = `idshr_${tag()}`;
        schemas.push(schema);
        const S = `"${schema}"`;
        const alice = { provider: "test", subject: `alice-${tag()}` };
        const bob = { provider: "test", subject: `bob-${tag()}` };
        const carol = { provider: "test", subject: `carol-${tag()}` };
        const shareRows = async (sessionId) => (await pool.query(
            `SELECT u.subject, sh.access FROM ${S}.session_shares sh JOIN ${S}.users u ON u.user_id = sh.user_id
              WHERE sh.session_id = $1 ORDER BY u.subject`, [sessionId])).rows;
        const read = async (catalog, sessionId, who) => evaluateSessionAccess("session:read",
            await catalog.getSessionAccess(sessionId, who), { isAdmin: false });
        const sharing = async () => (await pool.query(
            `SELECT identity, sharing FROM ${S}.identity_sharing WHERE identity IN ('default', 'x') ORDER BY identity`)).rows;
        // A raw write that bypasses the catalog: only the database guard stands in its way.
        const rawShare = async (sessionId, who) => {
            const { rows } = await pool.query(`SELECT user_id FROM ${S}.users WHERE provider = $1 AND subject = $2`, [who.provider, who.subject]);
            expect(rows.length).toBe(1);
            return pool.query(`INSERT INTO ${S}.session_shares (session_id, user_id, access) VALUES ($1, $2, 'read')`, [sessionId, rows[0].user_id]);
        };

        // ── Phase 1: default allowed, x private ─────────────────────
        deploy("x");
        let catalog = await startup(schema);
        expect(await sharing()).toEqual([{ identity: "default", sharing: "allowed" }, { identity: "x", sharing: "private" }]);
        for (const who of [bob, carol]) {
            await pool.query(`INSERT INTO ${S}.users (provider, subject) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [who.provider, who.subject]);
        }
        await catalog.createSession("d1", { owner: alice, ...rootBinding("default") });
        await catalog.createSession("d1c", { owner: alice, parentSessionId: "d1" });
        await catalog.createSession("x1", { owner: alice, ...rootBinding("x") });
        await catalog.createSession("x1c", { owner: alice, parentSessionId: "x1" });

        // Allowed: an authorized share works and gives a read.
        await catalog.grantSessionShare("d1", bob, "read", alice);
        expect(await shareRows("d1")).toEqual([{ subject: bob.subject, access: "read" }]);
        expect(await read(catalog, "d1", bob)).toEqual({ allowed: true });
        expect((await catalog.filterVisibleSessionIds(["d1", "d1c"], bob, true)).sort()).toEqual(["d1", "d1c"]);
        // An unauthorized viewer (no grant) sees nothing.
        expect(await read(catalog, "d1", carol)).toEqual({ allowed: false, notFound: true });

        // Private: refused before a row is written, and the database guard refuses a raw write too.
        // Row 9b: the typed refusal of the identity's policy (its legacy reason: none is configured here).
        await expect(catalog.grantSessionShare("x1", bob, "read", alice)).rejects.toMatchObject({ code: "SHARING_DISABLED_BY_IDENTITY_POLICY", status: 403, message: "This session\u2019s identity policy does not allow sharing." });
        await expect(catalog.setSessionVisibility("x1", "shared_read")).rejects.toMatchObject({ code: "SHARING_DISABLED_BY_IDENTITY_POLICY", status: 403, message: "This session\u2019s identity policy does not allow sharing." });
        await expect(rawShare("x1", bob)).rejects.toThrow(/IDENTITY_SESSION_DENIED/);
        await expect(pool.query(`UPDATE ${S}.sessions SET visibility = 'shared_read' WHERE session_id = 'x1'`))
            .rejects.toThrow(/IDENTITY_SESSION_DENIED/);
        expect(await shareRows("x1")).toEqual([]);
        // The owner and the owner's own tree keep their access.
        expect(await read(catalog, "x1", alice)).toEqual({ allowed: true });
        expect(await read(catalog, "x1c", alice)).toEqual({ allowed: true });
        expect((await catalog.filterVisibleSessionIds(["x1", "x1c"], alice, true)).sort()).toEqual(["x1", "x1c"]);

        // ── Phase 2 (restart): default private, x allowed ───────────
        deploy("default");
        catalog = await startup(schema);
        expect(await sharing()).toEqual([{ identity: "default", sharing: "private" }, { identity: "x", sharing: "allowed" }]);

        // Disabled: bob's old grant on d1 gives no visibility or read, on the root or its child.
        expect(await shareRows("d1")).toEqual([{ subject: bob.subject, access: "read" }]);
        const old = await catalog.getSessionAccess("d1", bob);
        expect(old.viewerShareAccess).toBe(null);
        expect(old.sharing).toBe("private");
        expect(await read(catalog, "d1", bob)).toEqual({ allowed: false, notFound: true });
        expect(await read(catalog, "d1c", bob)).toEqual({ allowed: false, notFound: true });
        expect(await catalog.filterVisibleSessionIds(["d1", "d1c"], bob, true)).toEqual([]);
        // No new grant: neither through the catalog nor a raw write.
        await expect(catalog.grantSessionShare("d1", carol, "read", alice)).rejects.toMatchObject({ code: "SHARING_DISABLED_BY_IDENTITY_POLICY", identityId: "default" });
        await expect(rawShare("d1", carol)).rejects.toThrow(/IDENTITY_SESSION_DENIED/);
        expect(await shareRows("d1")).toEqual([{ subject: bob.subject, access: "read" }]);
        // The owner and the owner's tree are unaffected.
        expect(await read(catalog, "d1", alice)).toEqual({ allowed: true });
        expect(await read(catalog, "d1c", alice)).toEqual({ allowed: true });

        // Enabled now: x1 can be shared by its owner, and the grant gives a read; others still see nothing.
        await catalog.grantSessionShare("x1", bob, "read", alice);
        expect(await shareRows("x1")).toEqual([{ subject: bob.subject, access: "read" }]);
        expect(await read(catalog, "x1", bob)).toEqual({ allowed: true });
        expect(await read(catalog, "x1c", bob)).toEqual({ allowed: true });
        expect(await read(catalog, "x1", carol)).toEqual({ allowed: false, notFound: true });
        await catalog.setSessionVisibility("x1", "shared_read");
        expect(await read(catalog, "x1", carol)).toEqual({ allowed: true });
    });

    it("an owner-bound identity's sessions follow its level: private, read, allowed (migration 0130)", { timeout: 180_000 }, async () => {
        const schema = `idshr_${tag()}`;
        schemas.push(schema);
        const S = `"${schema}"`;
        const person = (name) => ({ provider: "test", subject: `${name}-${tag()}` });
        const [alice, bob, carol] = ["alice", "bob", "carol"].map(person);
        const level = (sharing) => {
            resetIdentityRegistryForTests();
            registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: sharing === "read" ? "read" : "allowed" } });
            registerIdentity({ id: "mine", label: "Mine", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing } });
            declareNoInteractionPolicy();
            sealIdentityRegistry({ env: {} });
            return startup(schema);
        };
        const can = async (catalog, id, who, kind) => evaluateSessionAccess(`session:${kind}`, await catalog.getSessionAccess(id, who), { isAdmin: false }).allowed;
        const contact = (catalog, who, opts) => checkSessionInteraction(catalog, { access: { owner: who } }, "m1", { action: "sendMessage", ...opts });
        const rawAccess = (access) => pool.query(`UPDATE ${S}.session_shares SET access = $1 WHERE session_id = 'm1'`, [access]);
        const inGroup = async (catalog, who) => (await catalog.listGroupSessions("bobs", who)).map((row) => row.sessionId).sort();

        // Allowed: it starts private, whatever was asked; then its owner shares it.
        let catalog = await level("allowed");
        for (const who of [bob, carol]) await pool.query(`INSERT INTO ${S}.users (provider, subject) VALUES ($1, $2)`, [who.provider, who.subject]);
        await catalog.createSession("m1", { owner: alice, visibility: "shared_write", identityMode: "user", trustedBootstrap: true, ...rootBinding("mine") });
        await catalog.createSession("m1c", { owner: alice, parentSessionId: "m1" });
        await catalog.createSessionGroup({ groupId: "bobs", title: "Bob's", owner: bob });
        expect((await catalog.getSessionAccess("m1", alice)).visibility).toBe("private");
        expect(await catalog.filterVisibleSessionIds(["m1", "m1c"], bob, true)).toEqual([]);
        await expect(contact(catalog, bob, { sharedWrite: true })).rejects.toMatchObject({ code: "IDENTITY_SESSION_DENIED" });
        expect((await catalog.placeSessionsInGroup({ ...bob, isAdmin: false }, ["m1"], "bobs"))[0]).toMatchObject({ placed: false });

        await catalog.grantSessionShare("m1", bob, "write", alice);
        expect([await can(catalog, "m1", bob, "write"), await can(catalog, "m1c", bob, "read"), await can(catalog, "m1", bob, "manage")]).toEqual([true, true, false]);
        expect((await catalog.filterVisibleSessionIds(["m1", "m1c"], bob, true)).sort()).toEqual(["m1", "m1c"]);
        expect(await catalog.filterVisibleSessionIds(["m1", "m1c"], carol, true)).toEqual([]);
        await contact(catalog, bob, { sharedWrite: true });
        // A write share never drives what is the owner's (delete, workspace, commands), and carol reaches nothing.
        await expect(contact(catalog, bob, {})).rejects.toMatchObject({ code: "IDENTITY_SESSION_DENIED" });
        await expect(contact(catalog, carol, { sharedWrite: true })).rejects.toMatchObject({ code: "IDENTITY_SESSION_DENIED" });
        // Bob files the shared session in his own folder.
        expect((await catalog.placeSessionsInGroup({ ...bob, isAdmin: false }, ["m1"], "bobs"))[0]).toMatchObject({ placed: true });
        expect(await inGroup(catalog, bob)).toEqual(["m1", "m1c"]);
        expect((await catalog.listSessionGroups({ ...bob, isAdmin: false }))[0].memberCount).toBe(1);
        await expect(catalog.setCanvasShareLink("m1", 1, "hash", "alice")).rejects.toMatchObject({ code: "SHARING_DISABLED_BY_IDENTITY_POLICY" });

        // Its owner can open it to everyone and close it again.
        await catalog.setSessionVisibility("m1", "shared_write");
        expect([await can(catalog, "m1", carol, "write"), await can(catalog, "m1c", carol, "read"), await can(catalog, "m1", carol, "manage")]).toEqual([true, true, false]);
        await catalog.setSessionVisibility("m1", "private");
        expect(await can(catalog, "m1", carol, "read")).toBe(false);

        // Read: the write grant counts as read; no new write share, in the catalog or behind it. The default is read-only too here.
        catalog = await level("read");
        expect([await can(catalog, "m1", bob, "read"), await can(catalog, "m1", bob, "write")]).toEqual([true, false]);
        await expect(contact(catalog, bob, { sharedWrite: true })).rejects.toMatchObject({ code: "IDENTITY_SESSION_DENIED" });
        await expect(catalog.grantSessionShare("m1", carol, "write", alice)).rejects.toMatchObject({ code: "SHARING_DISABLED_BY_IDENTITY_POLICY", message: "This session\u2019s identity policy allows sharing to read only." });
        await expect(catalog.setSessionVisibility("m1", "shared_write")).rejects.toMatchObject({ code: "SHARING_DISABLED_BY_IDENTITY_POLICY" });
        await expect(rawAccess("write")).rejects.toThrow(/IDENTITY_SESSION_DENIED/);
        await expect(pool.query(`UPDATE ${S}.sessions SET visibility = 'shared_write' WHERE session_id = 'm1'`)).rejects.toThrow(/IDENTITY_SESSION_DENIED/);
        await catalog.setSessionVisibility("m1", "shared_read");
        expect([await can(catalog, "m1", carol, "read"), await can(catalog, "m1", carol, "write")]).toEqual([true, false]);
        await catalog.setSessionVisibility("m1", "private");
        await catalog.grantSessionShare("m1", carol, "read", alice);
        expect(await can(catalog, "m1", carol, "read")).toBe(true);
        await catalog.createSession("d1", { owner: alice, visibility: "shared_write", ...rootBinding("default") });
        expect((await pool.query(`SELECT visibility FROM ${S}.sessions WHERE session_id = 'd1'`)).rows[0].visibility).toBe("shared_read");

        // Private: the stored grants give nobody anything, and the shared folder no longer shows it.
        catalog = await level("private");
        for (const who of [bob, carol]) expect(await can(catalog, "m1", who, "read")).toBe(false);
        expect(await catalog.filterVisibleSessionIds(["m1", "m1c"], bob, true)).toEqual([]);
        expect(await inGroup(catalog, bob)).toEqual([]);
        await expect(rawAccess("read")).rejects.toThrow(/IDENTITY_SESSION_DENIED/);
        await expect(catalog.grantSessionShare("m1", bob, "read", alice)).rejects.toMatchObject({ code: "SHARING_DISABLED_BY_IDENTITY_POLICY" });
        expect(await can(catalog, "m1", alice, "manage")).toBe(true);
    });
});
