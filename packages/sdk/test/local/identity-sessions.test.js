/**
 * Identity sessions — CMS model (migration 0114), failing-first.
 *
 * An owner-bound identity session (owner-token-broker pin and owner pair) is bound to its owner's identity
 * at creation and never changes; it cannot be shared (visibility, targeted
 * shares, public canvas links) and its owner cannot be swapped. Children
 * inherit the identity. DB triggers are the backstop for raw SQL.
 *
 * DB-only (no workers, no LLM): throwaway schema, full migration chain.
 *
 * Run: node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/identity-sessions.test.js
 */

import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { ensureTestCatalogSchema } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../dist/cms.js";
import {
    IDENTITY_SESSION_DENIED,
    IDENTITY_SESSIONS_DISABLED,
    IdentitySessionError,
    checkSessionInteraction,
} from "../../dist/identity-sessions.js";
import { admittedUserRootCreates, setRunAsMeInteraction, useRunAsMeRegistry, withIdentityRegistry } from "../helpers/identity-registry.mjs";
import { rootBinding } from "../helpers/identity-root.mjs";

// These cases cover an interaction rule that isolates trees (the helper's rule with interaction "isolated"; its default is open).
setRunAsMeInteraction("isolated");

const DATABASE_URL = process.env.DATABASE_URL;
const SCHEMA = `tids_${Date.now().toString(36)}`;

const persona = (id) => ({ provider: "dev", subject: id, email: `${id}@dev.local`, displayName: id });
const ALICE = persona("alice");
const BOB = persona("bob");
const viewer = (p) => ({ provider: p.provider, subject: p.subject });
let seq = 0;
const sid = (tag) => `ids-${tag}-${Date.now().toString(36)}-${++seq}`;

async function caught(promise) {
    try { await promise; } catch (err) { return err; }
    return null;
}

const SHARING_DISABLED = "SHARING_DISABLED_BY_IDENTITY_POLICY";

/** Catalog-level refusal: an IdentitySessionError with the given code. */
async function expectCode(promise, code) {
    const err = await caught(promise);
    expect(err, `expected refusal ${code}`).toBeTruthy();
    expect(err.code).toBe(code);
}

/** Any identity refusal: catalog error or trigger RAISE (message starts IDENTITY_SESSION...). */
async function expectIdentityRefusal(promise) {
    const err = await caught(promise);
    expect(err, "expected an identity-session refusal").toBeTruthy();
    expect(`${err.code ?? ""} ${err.message ?? ""}`).toMatch(/IDENTITY_SESSION/);
}

describe.skipIf(!DATABASE_URL)("identity sessions (migration 0114)", () => {
    let catalog, pool;
    let root, child, managed, managedOther;
    const S = `"${SCHEMA}"`;
    const q = (text, values = []) => pool.query(text, values);

    beforeAll(async () => {
        useRunAsMeRegistry(); // the deployment registers user: Run-as-me sessions can be created
        await ensureTestCatalogSchema(SCHEMA, { store: DATABASE_URL });
        catalog = admittedUserRootCreates(await PgSessionCatalog.create(DATABASE_URL, SCHEMA));
        await catalog.initialize();
        const { default: pg } = await import("pg");
        pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });

        root = sid("root");
        child = sid("child");
        managed = sid("managed");
        managedOther = sid("managed-other");
        await catalog.createSession(root, { model: "m", owner: ALICE, identityMode: "user", visibility: "shared_read" });
        await catalog.createSession(child, { model: "m", parentSessionId: root, owner: ALICE });
        await catalog.createSession(managed, { model: "m", owner: ALICE, ...rootBinding() });
        await catalog.createSession(managedOther, { model: "m", owner: BOB, ...rootBinding() }); // also registers bob in users
    });

    afterAll(async () => {
        useRunAsMeRegistry(false);
        try {
            await pool?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
            await pool?.end();
        } finally {
            await catalog?.close?.();
        }
    });

    it("T01 create identity root (user registered) binds the owner's identity; forced private", async () => {
        expect(await catalog.getSessionIdentity(root)).toMatchObject({
            mode: "user", provider: ALICE.provider, subject: ALICE.subject, rootSessionId: root,
        });
        const row = await catalog.getSession(root);
        expect(row.visibility).toBe("private");
        expect(row.owner.subject).toBe(ALICE.subject);

        const m = await catalog.getSessionIdentity(managed);
        expect(m.mode).toBe("default");
        expect(m.provider).toBeNull();
        expect(m.subject).toBeNull();
        expect(await catalog.getSessionIdentity("ids-missing")).toBeNull();

        const map = await catalog.getSessionIdentities([root, managed, "ids-missing"]);
        expect(map.get(root)?.mode).toBe("user");
        expect(map.get(managed)?.mode).toBe("default");
        expect(map.has("ids-missing")).toBe(false);
    });

    it("T02 no Run-as-me registered refuses identity creation; malformed identity requests refused", async () => {
        const off = sid("gate-off");
        await withIdentityRegistry(false, () =>
            expectCode(catalog.createSession(off, { model: "m", owner: ALICE, identityMode: "user" }), IDENTITY_SESSIONS_DISABLED));
        expect(await catalog.getSession(off)).toBeNull();

        for (const opts of [
            { model: "m", identityMode: "user" },                                    // no owner
            { model: "m", owner: ALICE, identityMode: "user", parentSessionId: managed }, // roots only
            { model: "m", owner: ALICE, identityMode: "user", isSystem: true },       // never system
            { model: "m", owner: ALICE, identityMode: "user", identityAdmission: {} }, // no admission from the create boundary
        ]) {
            const id = sid("bad");
            const err = await caught(catalog.createSession(id, opts));
            expect(err, JSON.stringify(Object.keys(opts))).toBeTruthy();
            expect(err instanceof IdentitySessionError || /IDENTITY_SESSION/.test(String(err.code))).toBe(true);
            expect(await catalog.getSession(id)).toBeNull();
        }
    });

    it("T03 identity, lineage and visibility are immutable under raw SQL", async () => {
        const updates = [
            [`UPDATE ${S}.sessions SET identity_binding='ambient', identity_provider=NULL, identity_subject=NULL WHERE session_id=$1`, [root]],
            [`UPDATE ${S}.sessions SET identity_subject='mallory' WHERE session_id=$1`, [root]],
            [`UPDATE ${S}.sessions SET identity_provider='other' WHERE session_id=$1`, [child]],
            [`UPDATE ${S}.sessions SET parent_session_id=$2 WHERE session_id=$1`, [child, managed]],
            [`UPDATE ${S}.sessions SET parent_session_id=$2 WHERE session_id=$1`, [root, managed]],
            [`UPDATE ${S}.sessions SET root_session_id=$2 WHERE session_id=$1`, [child, managed]],
            [`UPDATE ${S}.sessions SET visibility='shared_read' WHERE session_id=$1`, [root]],
            [`UPDATE ${S}.sessions SET visibility='shared_write' WHERE session_id=$1`, [root]],
            // managed -> owner-bound conversion after creation
            [`UPDATE ${S}.sessions SET identity_binding='owner-token-broker', identity_provider='dev', identity_subject='alice' WHERE session_id=$1`, [managedOther]],
        ];
        for (const [sql, values] of updates) {
            await expectIdentityRefusal(q(sql, values));
        }
        // F4: the pin and owner pair never change after create, even with a matching owner request in force.
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            await client.query("SELECT set_config('pilotswarm.identity_request', $1, true)",
                [["owner", "dev", "bob", managedOther].join("\x1f")]);
            await expectIdentityRefusal(client.query(
                `UPDATE ${S}.sessions SET identity_binding='owner-token-broker', identity_provider='dev', identity_subject='bob' WHERE session_id=$1`, [managedOther]));
        } finally {
            await client.query("ROLLBACK").catch(() => {});
            client.release();
        }
        expect(await catalog.getSessionIdentity(root)).toMatchObject({ mode: "user", subject: ALICE.subject });
        expect((await catalog.getSession(child)).parentSessionId).toBe(root);
        expect((await catalog.getSessionIdentity(managedOther)).mode).toBe("default");

        // Ordinary updates still work on identity sessions.
        await catalog.updateSession(root, { title: "renamed" });
        expect((await catalog.getSession(root)).title).toBe("renamed");
    });

    it("T04 children inherit the identity; foreign owners and raw overrides cannot escape", async () => {
        expect(await catalog.getSessionIdentity(child)).toMatchObject({
            mode: "user", provider: ALICE.provider, subject: ALICE.subject, rootSessionId: root,
        });
        const grand = sid("grand");
        await catalog.createSession(grand, { model: "m", parentSessionId: child }); // no owner given
        expect(await catalog.getSessionIdentity(grand)).toMatchObject({ mode: "user", subject: ALICE.subject, rootSessionId: root });

        const foreign = sid("foreign");
        await expectIdentityRefusal(catalog.createSession(foreign, { model: "m", parentSessionId: root, owner: BOB }));
        expect(await catalog.getSession(foreign)).toBeNull();

        const raw = sid("raw");
        // Raw values for the identity columns are never trusted: the child takes its parent's.
        await q(`INSERT INTO ${S}.sessions (session_id, parent_session_id, identity, identity_binding) VALUES ($1, $2, 'default', 'ambient')`, [raw, root]);
        expect(await catalog.getSessionIdentity(raw)).toMatchObject({ mode: "user", provider: ALICE.provider, subject: ALICE.subject });

        // An owner-bound child under a managed parent is refused.
        const rawBad = sid("raw-bad");
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            await client.query("SELECT set_config('pilotswarm.identity_request', $1, true)", [["owner", "dev", "alice", rawBad].join("\x1f")]);
            await expectIdentityRefusal(client.query(`INSERT INTO ${S}.sessions (session_id, parent_session_id) VALUES ($1, $2)`, [rawBad, managed]));
        } finally {
            await client.query("ROLLBACK").catch(() => {});
            client.release();
        }
    });

    it("T05 visibility and targeted shares are refused (catalog and raw INSERT)", async () => {
        // Row 9b: the typed refusal of the user identity's private policy.
        await expectCode(catalog.setSessionVisibility(root, "shared_read"), SHARING_DISABLED);
        await expectCode(catalog.setSessionVisibility(child, "shared_write"), SHARING_DISABLED);
        await expectCode(catalog.grantSessionShare(root, BOB, "read", ALICE), SHARING_DISABLED);
        await expectCode(catalog.grantSessionShare(child, BOB, "write", ALICE), SHARING_DISABLED);
        for (const target of [root, child]) {
            await expectIdentityRefusal(q(
                `INSERT INTO ${S}.session_shares (session_id, user_id, access)
                 SELECT $1, user_id, 'read' FROM ${S}.users WHERE provider = 'dev' AND subject = 'bob'`, [target]));
        }
        expect(await catalog.listSessionShares(root)).toEqual([]);
        expect((await catalog.getSession(root)).visibility).toBe("private");
        // Managed sessions still share.
        await catalog.grantSessionShare(managed, BOB, "read", ALICE);
        expect((await catalog.listSessionShares(managed)).map((s) => s.subject)).toContain("bob");
    });

    it("T06 owner cannot be swapped or removed; deleting the session still cascades", async () => {
        const own = sid("own");
        await catalog.createSession(own, { model: "m", owner: ALICE, identityMode: "user" });
        await expectIdentityRefusal(q(`SELECT ${S}.cms_set_session_owner($1, 'dev', 'bob', NULL, NULL)`, [own]));
        await expectIdentityRefusal(q(
            `UPDATE ${S}.session_owners SET user_id = (SELECT user_id FROM ${S}.users WHERE provider='dev' AND subject='bob')
             WHERE session_id = $1`, [own]));
        await expectIdentityRefusal(q(`DELETE FROM ${S}.session_owners WHERE session_id = $1`, [own]));
        expect((await catalog.getSession(own)).owner.subject).toBe(ALICE.subject);

        await q(`DELETE FROM ${S}.sessions WHERE session_id = $1`, [own]);
        const { rows } = await q(`SELECT 1 FROM ${S}.session_owners WHERE session_id = $1`, [own]);
        expect(rows).toEqual([]);
    });

    it("T07 public canvas links: refused on create, trigger backstop, never resolve", async () => {
        await expectCode(catalog.setCanvasShareLink(root, 1, `hash-a-${Date.now()}`, "alice"), SHARING_DISABLED);
        await expectIdentityRefusal(q(
            `INSERT INTO ${S}.canvas_share_links (session_id, slot, token_hash, created_by) VALUES ($1, 1, $2, 'alice')`,
            [child, `hash-b-${Date.now()}`]));
        expect((await catalog.getCanvasShareLinkInfo(root, 1)).exists).toBe(false);

        // A link row planted past the trigger (pre-existing data) must still not resolve.
        const planted = `hash-planted-${Date.now()}`;
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            await client.query(`ALTER TABLE ${S}.canvas_share_links DISABLE TRIGGER USER`);
            await client.query(`INSERT INTO ${S}.canvas_share_links (session_id, slot, token_hash, created_by) VALUES ($1, 2, $2, 'x')`, [root, planted]);
            await client.query(`ALTER TABLE ${S}.canvas_share_links ENABLE TRIGGER USER`);
            await client.query("COMMIT");
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
        expect(await catalog.resolveCanvasShareToken(planted)).toBeNull();

        // Control: a managed session's link resolves.
        const ok = `hash-managed-${Date.now()}`;
        await catalog.setCanvasShareLink(managed, 1, ok, "alice");
        expect(await catalog.resolveCanvasShareToken(ok)).toEqual({ sessionId: managed, slot: 1 });
    });

    it("T08 access snapshots carry identityMode and viewerIsIdentityOwner", async () => {
        const a = await catalog.getSessionAccess(child, viewer(ALICE));
        expect(a.identityMode).toBe("user");
        expect(a.viewerIsIdentityOwner).toBe(true);
        expect(a.identityOwner).toEqual({ provider: ALICE.provider, subject: ALICE.subject });

        const b = await catalog.getSessionAccess(root, viewer(BOB));
        expect(b.identityMode).toBe("user");
        expect(b.viewerIsIdentityOwner).toBe(false);

        const m = await catalog.getSessionAccess(managed, viewer(ALICE));
        expect(m.identityMode).toBe("default");
        expect(m.viewerIsIdentityOwner).toBe(false);
    });

    it("T09 list rows carry identityMode", async () => {
        const byId = (rows) => new Map(rows.map((r) => [r.sessionId, r]));
        for (const rows of [
            await catalog.listSessions(),
            await catalog.listSessionsPage({ limit: 500 }),
            await catalog.listSessionsVisible(viewer(ALICE)),
        ]) {
            const m = byId(rows);
            expect(m.get(root)?.identityMode).toBe("user");
            expect(m.get(child)?.identityMode).toBe("user");
            expect(m.get(managed)?.identityMode).toBe("default");
        }
        expect((await catalog.getSession(root)).identityMode).toBe("user");
        expect((await catalog.getSession(managed)).identityMode).toBe("default");
    });

    it("T11 every session has its own immutable incarnation", async () => {
        const ids = [root, child, managed, managedOther];
        const incs = await Promise.all(ids.map(async (id) => (await catalog.getSessionIdentity(id)).incarnation));
        for (const inc of incs) expect(typeof inc === "string" && inc.length > 0).toBe(true);
        expect(new Set(incs).size).toBe(ids.length);
        expect((await catalog.getSessionIdentities([managed])).get(managed).incarnation).toBe(incs[2]);
        await expectIdentityRefusal(q(`UPDATE ${S}.sessions SET incarnation='other' WHERE session_id=$1`, [managed]));
        await catalog.updateSession(managed, { title: "kept" });
        expect((await catalog.getSessionIdentity(managed)).incarnation).toBe(incs[2]);
    });

    it("T10 checkSessionInteraction: symmetric tree rule against the real catalog", async () => {
        await expectCode(checkSessionInteraction(catalog, managed, root), IDENTITY_SESSION_DENIED);
        await expectCode(checkSessionInteraction(catalog, managed, child), IDENTITY_SESSION_DENIED);
        await expectCode(checkSessionInteraction(catalog, child, managedOther), IDENTITY_SESSION_DENIED);
        await expectCode(checkSessionInteraction(catalog, null, root), IDENTITY_SESSION_DENIED);
        await checkSessionInteraction(catalog, child, root);
        await checkSessionInteraction(catalog, root, child);
        await checkSessionInteraction(catalog, managed, managedOther);
    });
});
