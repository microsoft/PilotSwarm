/**
 * SEC-8 (Security review of identity sessions, item 1 "Session discovery") — CMS group procedures,
 * migration 0107 (identity_group_discovery), failing-first.
 *
 * Group aggregates, group membership and placement answers must not reveal that an identity session
 * exists to anyone but its identity: not to a direct (unscoped) caller, not to an admin, not to the
 * owner of a group it was placed in by raw SQL or a legacy path.
 *
 * DB-only (no workers, no LLM): throwaway schema, full migration chain.
 *
 * Run: node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/identity-discovery-sec8.test.js
 */

import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { PgSessionCatalog } from "../../dist/cms.js";
import { PgFactStore } from "../../dist/facts-store.js";
import { pinIdentityStore, pinOnInitialize } from "../helpers/identity-pin.js";
import { runtimeFactsUrl, dropRuntimeLogin } from "../helpers/identity-runtime.js";

const DATABASE_URL = process.env.DATABASE_URL;
const SCHEMA = `tidsec8_${Date.now().toString(36)}`;
// WO-SEC-11: identity admission needs a facts store that is ready for this catalog's pair.
const FACTS_SCHEMA = `${SCHEMA}_facts`;
const GATE = "PILOTSWARM_IDENTITY_SESSIONS";

const persona = (id) => ({ provider: "dev", subject: id, email: `${id}@dev.local`, displayName: id });
const ALICE = persona("alice");
const BOB = persona("bob");
const viewer = (p, isAdmin = false) => ({ provider: p.provider, subject: p.subject, isAdmin });
let seq = 0;
const sid = (tag) => `idsec8-${tag}-${Date.now().toString(36)}-${++seq}`;

describe.skipIf(!DATABASE_URL)("identity sessions SEC-8: no discovery through session groups (migration 0107)", () => {
    let catalog, factStore, pool, savedGate;
    let idRoot, idChild, mAlice, mBob;
    let gDirect, gBob, gAlice;
    const S = `"${SCHEMA}"`;
    const q = (text, values = []) => pool.query(text, values);
    const userId = async (p) => (await q(`SELECT user_id FROM ${S}.users WHERE provider = $1 AND subject = $2`, [p.provider, p.subject])).rows[0].user_id;

    beforeAll(async () => {
        savedGate = process.env[GATE];
        process.env[GATE] = "1";
        catalog = await PgSessionCatalog.create(DATABASE_URL, SCHEMA);
        await catalog.initialize();
        const { default: pg } = await import("pg");
        pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
        // WO-SEC-16: the owner migrates the facts schema; the deployment pins it before the store (a runtime
        // role, never the owner) first reconciles.
        const runtimeUrl = await runtimeFactsUrl(pool, DATABASE_URL, FACTS_SCHEMA, [SCHEMA]);
        await pinIdentityStore(pool, FACTS_SCHEMA);
        factStore = await PgFactStore.create(runtimeUrl, FACTS_SCHEMA, { cmsSchema: SCHEMA });
        await factStore.initialize();
        // WO-SEC-12: identity admission needs the catalog's full pair (client/worker bind it in start()).
        catalog.bindIdentityFactsSchema(FACTS_SCHEMA);
        // WO-SEC-14: the catalog was created here, so it records its store binding (CMS 0108).
        await catalog.establishIdentityStoreBinding();
        // WO-SEC-15: the deployment pins the facts store once it exists.
        await pinIdentityStore(pool, FACTS_SCHEMA);

        idRoot = sid("id-root");
        idChild = sid("id-child");
        mAlice = sid("m-alice");
        mBob = sid("m-bob");
        await catalog.createSession(idRoot, { model: "m", owner: ALICE, identityMode: "user" });
        await catalog.createSession(idChild, { model: "m", parentSessionId: idRoot, owner: ALICE });
        await catalog.createSession(mAlice, { model: "m", owner: ALICE });
        await catalog.createSession(mBob, { model: "m", owner: BOB });

        gDirect = sid("g-direct");
        gBob = sid("g-bob");
        gAlice = sid("g-alice");
        await catalog.createSessionGroup({ groupId: gDirect, title: "direct", owner: BOB });
        await catalog.createSessionGroup({ groupId: gBob, title: "bob", owner: BOB });
        await catalog.createSessionGroup({ groupId: gAlice, title: "alice", owner: ALICE });
    });

    afterAll(async () => {
        if (savedGate === undefined) delete process.env[GATE]; else process.env[GATE] = savedGate;
        try {
            await factStore?.close?.().catch(() => {});
            await pool?.query(`DROP SCHEMA IF EXISTS "${FACTS_SCHEMA}" CASCADE`);
            await pool?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
            await dropRuntimeLogin(pool).catch(() => {});
            await pool?.end();
        } finally {
            await catalog?.close?.();
        }
    });

    it("S8-00 migration 0107 identity_group_discovery is applied", async () => {
        const { rows } = await q(`SELECT version FROM ${S}.schema_migrations WHERE version = '0107'`);
        expect(rows.length).toBe(1);
        const { rows: fn } = await q(
            `SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = $1 AND p.proname = 'cms_list_session_groups' AND p.pronargs = 0`, [SCHEMA]);
        expect(fn[0]?.def ?? "").toMatch(/cms_is_identity_session/);
    });

    it("S8-01 direct (unscoped) group aggregates leave identity sessions and their trees out", async () => {
        // An identity root and its child assigned to a group by raw SQL (or a legacy path), plus one managed member.
        await q(`UPDATE ${S}.sessions SET group_id = $1, state = 'failed', last_active_at = '2099-01-01T00:00:00Z' WHERE session_id = ANY($2)`,
            [gDirect, [idRoot, idChild]]);
        await q(`UPDATE ${S}.sessions SET group_id = $1, state = 'completed', last_active_at = '2001-01-01T00:00:00Z' WHERE session_id = $2`,
            [gDirect, mBob]);
        const { rows: check } = await q(`SELECT session_id, group_id, identity_mode FROM ${S}.sessions WHERE session_id = ANY($1)`, [[idRoot, idChild]]);
        expect(check.map((r) => [r.group_id, r.identity_mode])).toEqual([[gDirect, "user"], [gDirect, "user"]]);

        const group = (await catalog.listSessionGroups()).find((g) => g.groupId === gDirect);
        expect(group).toBeTruthy();
        expect(group.memberCount).toBe(1);
        expect(group.completedCount).toBe(1);
        expect(group.failedCount).toBe(0);
        expect(group.runningCount + group.waitingCount + group.cancelledCount).toBe(0);
        // The latest activity is the managed member's, never the identity session's.
        expect(group.latestActivityAt?.toISOString()).toBe("2001-01-01T00:00:00.000Z");
    });

    it("S8-02 viewer-scoped group counts leave out another identity's session, admins included; the owner's own counts", async () => {
        // A foreign identity root in bob's group (an admin's or legacy placement), plus bob's own managed session.
        await q(`INSERT INTO ${S}.user_session_group_placements (user_id, root_session_id, group_id) VALUES ($1, $2, $3)`,
            [await userId(BOB), idRoot, gBob]);
        const placed = await catalog.placeSessionsInGroup(viewer(BOB), [mBob], gBob);
        expect(placed).toEqual([{ rootSessionId: mBob, placed: true, reason: null }]);
        for (const isAdmin of [true, false]) {
            const g = (await catalog.listSessionGroups(viewer(BOB, isAdmin))).find((x) => x.groupId === gBob);
            expect(g, `bob isAdmin=${isAdmin}`).toBeTruthy();
            expect(g.memberCount, `bob isAdmin=${isAdmin}`).toBe(1);
        }

        // The identity's own placement still counts for its owner.
        const own = await catalog.placeSessionsInGroup(viewer(ALICE), [idRoot, mAlice], gAlice);
        expect(own).toEqual([
            { rootSessionId: idRoot, placed: true, reason: null },
            { rootSessionId: mAlice, placed: true, reason: null },
        ]);
        const ga = (await catalog.listSessionGroups(viewer(ALICE))).find((x) => x.groupId === gAlice);
        expect(ga.memberCount).toBe(2);
    });

    it("S8-03 group membership never lists another identity's tree; the owner still sees hers", async () => {
        const bobs = (await catalog.listGroupSessions(gBob, viewer(BOB))).map((r) => r.sessionId);
        expect(bobs).toContain(mBob);
        expect(bobs).not.toContain(idRoot);
        expect(bobs).not.toContain(idChild);

        const alices = (await catalog.listGroupSessions(gAlice, viewer(ALICE))).map((r) => r.sessionId);
        expect(alices).toContain(idRoot);
        expect(alices).toContain(mAlice);
    });

    it("S8-04 placing another identity's session answers exactly like an unknown id (admins included)", async () => {
        const unknown = sid("nope");
        for (const isAdmin of [true, false]) {
            const before = (await q(`SELECT count(*)::int AS n FROM ${S}.user_session_group_placements WHERE group_id = $1`, [gBob])).rows[0].n;
            const answers = await catalog.placeSessionsInGroup(viewer(BOB, isAdmin), [idChild, unknown], gBob);
            expect(answers).toEqual([
                { rootSessionId: idChild, placed: false, reason: "not_found" },
                { rootSessionId: unknown, placed: false, reason: "not_found" },
            ]);
            // Never the identity tree's root id (that would confirm it exists and name it).
            expect(JSON.stringify(answers)).not.toContain(idRoot);
            const after = (await q(`SELECT count(*)::int AS n FROM ${S}.user_session_group_placements WHERE group_id = $1`, [gBob])).rows[0].n;
            expect(after).toBe(before);
        }
        // Removing it from a group (group null) is refused the same way.
        expect(await catalog.placeSessionsInGroup(viewer(BOB, true), [idRoot], null))
            .toEqual([{ rootSessionId: idRoot, placed: false, reason: "not_found" }]);
    });
});
