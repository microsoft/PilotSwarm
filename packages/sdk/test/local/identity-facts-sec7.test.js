/**
 * IDS-SEC-07 — identity-session facts never reach a non-owner (failing-first).
 *
 * A fact whose session_id is an identity session (identity_mode='user') is
 * returned ONLY to (i) the identity owner principal or (ii) a trusted reader
 * session in the same identity tree — unrestricted reads, caller-supplied
 * grants and shared rows carrying such a session_id included. A reader that IS
 * an identity session reads tree-only: non-shared facts of its own tree.
 * Enforced in facts_read_facts (facts migration 0013), so every surface —
 * direct MCP, service, REST, agent tools — gets it.
 *
 * DB-only (no workers, no LLM): throwaway CMS + facts schemas, same database.
 *
 * Run: node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/identity-facts-sec7.test.js
 */

import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { PgSessionCatalog } from "../../dist/cms.js";
import { PgFactStore } from "../../dist/facts-store.js";
import { pinIdentityStore, pinOnInitialize } from "../helpers/identity-pin.js";
import { runtimeFactsUrl, dropRuntimeLogin } from "../helpers/identity-runtime.js";
import { createFactTools } from "../../dist/facts-tools.js";
import { PilotSwarmManagementClient } from "../../dist/index.js";

const DATABASE_URL = process.env.DATABASE_URL;
const STAMP = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const CMS_SCHEMA = `tsec7_cms_${STAMP}`;
const FACTS_SCHEMA = `tsec7_facts_${STAMP}`;
const DUROXIDE_SCHEMA = `tsec7_dx_${STAMP}`;
const GATE = "PILOTSWARM_IDENTITY_SESSIONS";

const persona = (id) => ({ provider: "dev", subject: id, email: `${id}@dev.local`, displayName: id });
const ALICE = persona("alice");
const BOB = persona("bob");
const principal = (p) => ({ provider: p.provider, subject: p.subject });
let seq = 0;
const sid = (tag) => `sec7-${tag}-${STAMP}-${++seq}`;
const P = `sec7-${STAMP}`;

const keysOf = (result) => (result?.facts ?? []).map((f) => f.key);
const byName = (tools) => Object.fromEntries(tools.map((t) => [t.name, t]));
const refusedText = (res) => JSON.stringify(res ?? null);

describe.skipIf(!DATABASE_URL)("IDS-SEC-07 identity-session facts (facts migration 0013)", () => {
    let catalog, store, pool, savedGate, runtimeUrl;
    let root, child, managed, bobRoot;
    const K = {
        marker: `${P}/marker`,          // private, alice's identity root
        child: `${P}/child`,            // private, alice's identity child
        sharedIdentity: `${P}/shared-identity`, // shared row carrying alice's identity root (raw/legacy write)
        global: `${P}/global`,          // shared, written by a managed session
        managed: `${P}/managed`,        // private, managed session
        nullShared: `${P}/null-shared`, // shared, no session
    };
    const all = { keyPattern: `${P}/%`, limit: 500 };

    beforeAll(async () => {
        savedGate = process.env[GATE];
        process.env[GATE] = "1";
        catalog = await PgSessionCatalog.create(DATABASE_URL, CMS_SCHEMA);
        await catalog.initialize();
        const { default: pg } = await import("pg");
        pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
        // WO-SEC-16: the owner migrates the facts schema; the deployment pins it before the store (a runtime
        // role, never the owner) first reconciles.
        runtimeUrl = await runtimeFactsUrl(pool, DATABASE_URL, FACTS_SCHEMA, [CMS_SCHEMA]);
        await pinIdentityStore(pool, FACTS_SCHEMA);
        store = await PgFactStore.create(runtimeUrl, FACTS_SCHEMA, { cmsSchema: CMS_SCHEMA });
        await store.initialize();
        // WO-SEC-12: identity admission needs the catalog's full pair (client/worker bind it in start()).
        catalog.bindIdentityFactsSchema(FACTS_SCHEMA);
        // WO-SEC-14: the catalog was created here, so it records its store binding (CMS 0108).
        await catalog.establishIdentityStoreBinding();
        // WO-SEC-15: the deployment pins the facts store once it exists.
        await pinIdentityStore(pool, FACTS_SCHEMA);

        root = sid("root");
        child = sid("child");
        managed = sid("managed");
        bobRoot = sid("bob-root");
        await catalog.createSession(root, { model: "m", owner: ALICE, identityMode: "user" });
        await catalog.createSession(child, { model: "m", parentSessionId: root, owner: ALICE });
        await catalog.createSession(managed, { model: "m", owner: ALICE });
        await catalog.createSession(bobRoot, { model: "m", owner: BOB, identityMode: "user" });
        expect((await catalog.getSessionIdentity(child))?.mode).toBe("user");

        await store.storeFact({ key: K.marker, value: { secret: "alice" }, sessionId: root });
        await store.storeFact({ key: K.child, value: { secret: "alice-child" }, sessionId: child });
        await store.storeFact({ key: K.sharedIdentity, value: { secret: "alice-shared" }, shared: true, sessionId: root });
        await store.storeFact({ key: K.global, value: 1, shared: true, sessionId: managed });
        await store.storeFact({ key: K.managed, value: 2, sessionId: managed });
        await store.storeFact({ key: K.nullShared, value: 3, shared: true, sessionId: null });
    });

    afterAll(async () => {
        if (savedGate === undefined) delete process.env[GATE]; else process.env[GATE] = savedGate;
        try {
            await store?.close?.();
            await catalog?.close?.();
        } finally {
            for (const schema of [FACTS_SCHEMA, CMS_SCHEMA, DUROXIDE_SCHEMA]) {
                await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
            }
            await dropRuntimeLogin(pool).catch(() => {});
            await pool?.end();
        }
    });

    const IDENTITY_KEYS = () => [K.marker, K.child, K.sharedIdentity];
    const expectNoIdentityFacts = (result, what) => {
        const keys = keysOf(result);
        for (const k of IDENTITY_KEYS()) expect(keys, `${what}: ${k} leaked`).not.toContain(k);
    };

    it("SEC7-F01 direct MCP / service shapes never return identity facts (unrestricted, grants, sessionId, scopeKeys)", async () => {
        const unrestricted = await store.readFacts(all, { unrestricted: true });
        expectNoIdentityFacts(unrestricted, "unrestricted");
        // Non-identity facts are untouched.
        expect(keysOf(unrestricted)).toEqual(expect.arrayContaining([K.global, K.managed, K.nullShared]));

        expectNoIdentityFacts(
            await store.readFacts(all, { readerSessionId: managed, grantedSessionIds: [root, child] }),
            "managed reader + identity grants");
        expectNoIdentityFacts(await store.readFacts({ ...all, sessionId: root }, { unrestricted: true }), "sessionId=root unrestricted");
        expectNoIdentityFacts(await store.readFacts({ ...all, sessionId: root }, { readerSessionId: managed, grantedSessionIds: [root] }), "sessionId=root granted");
        expectNoIdentityFacts(await store.readFacts({ ...all, scope: "shared" }), "scope shared, no reader");
        expectNoIdentityFacts(await store.readFacts(all), "no access (shared default)");
        expectNoIdentityFacts(
            await store.readFacts({ scopeKeys: [`session:${root}:${K.marker}`, `shared:${K.sharedIdentity}`] }, { unrestricted: true }),
            "scopeKeys unrestricted");
        // Another identity tree's root is not a trusted reader for alice's tree.
        expectNoIdentityFacts(await store.readFacts(all, { readerSessionId: bobRoot, grantedSessionIds: [root], unrestricted: true }), "bob's identity root");
    });

    it("SEC7-F02 REST shape: the owner principal sees its identity facts; another principal does not", async () => {
        const owner = keysOf(await store.readFacts(all, { unrestricted: true, principal: principal(ALICE) }));
        expect(owner).toEqual(expect.arrayContaining([K.marker, K.child, K.sharedIdentity, K.global]));

        expectNoIdentityFacts(await store.readFacts(all, { unrestricted: true, principal: principal(BOB) }), "bob principal");
        expectNoIdentityFacts(await store.readFacts(all, { unrestricted: true, principal: { provider: "other", subject: ALICE.subject } }), "same subject, other provider");
        expectNoIdentityFacts(await store.readFacts(all, { unrestricted: true, principal: { provider: "", subject: "" } }), "empty principal");
    });

    it("SEC7-F02b management client threads the principal (admin read)", { timeout: 60_000 }, async () => {
        const mgmt = new PilotSwarmManagementClient({
            store: DATABASE_URL,
            duroxideSchema: DUROXIDE_SCHEMA,
            cmsSchema: CMS_SCHEMA,
            factsSchema: FACTS_SCHEMA,
            // WO-SEC-16: the facts store runs as the unprivileged runtime role.
            cmsFactsDatabaseUrl: runtimeUrl,
        });
        await mgmt.start();
        try {
            expect(keysOf(await mgmt.readFacts(all, { admin: true, principal: principal(ALICE) }))).toContain(K.marker);
            expectNoIdentityFacts(await mgmt.readFacts(all, { admin: true, principal: principal(BOB) }), "mgmt admin bob");
            expectNoIdentityFacts(await mgmt.readFacts(all, { admin: true }), "mgmt admin, no principal");
            // Non-admin (shared-only) read with a principal that is not the owner.
            expectNoIdentityFacts(await mgmt.readFacts(all, { admin: false, principal: principal(BOB) }), "mgmt non-admin bob");
        } finally {
            await mgmt.stop?.();
        }
    });

    it("SEC7-F03 agent tools: the identity tree reads its facts; a managed session never does", async () => {
        const lineage = async (id) => (id === root || id === child ? [root, child] : [id]);
        const tools = byName(createFactTools({ factStore: store, catalog, getLineageSessionIds: lineage, agentIdentity: "t" }));
        const fromChild = keysOf(await tools.read_facts.handler({ key_pattern: `${P}/%`, limit: 500 }, { sessionId: child }));
        expect(fromChild).toEqual(expect.arrayContaining([K.marker, K.child]));

        for (const scope of [undefined, "accessible", "descendants"]) {
            expectNoIdentityFacts(await tools.read_facts.handler({ key_pattern: `${P}/%`, limit: 500, scope }, { sessionId: managed }), `managed scope ${scope}`);
        }
        // Privileged readers (scope all) and tool sets without an identity catalog still get nothing: the store enforces it.
        const tuner = byName(createFactTools({ factStore: store, agentIdentity: "agent-tuner" }));
        expectNoIdentityFacts(await tuner.read_facts.handler({ key_pattern: `${P}/%`, limit: 500, scope: "all" }, { sessionId: managed }), "tuner scope all, no catalog");
        const bare = byName(createFactTools({ factStore: store, getLineageSessionIds: async () => [root, child] }));
        expectNoIdentityFacts(await bare.read_facts.handler({ key_pattern: `${P}/%`, limit: 500 }, { sessionId: managed }), "managed with forged lineage, no catalog");
    });

    it("SEC7-F04 identity tree reads tree-only; shared reads/deletes refused", async () => {
        // Store level: an identity reader gets only its tree's non-shared facts, whatever it asks for.
        const tree = keysOf(await store.readFacts(all, { readerSessionId: child, grantedSessionIds: [managed], unrestricted: true }));
        expect(tree).toEqual(expect.arrayContaining([K.marker, K.child]));
        for (const k of [K.global, K.managed, K.nullShared, K.sharedIdentity]) expect(tree, `tree-only: ${k}`).not.toContain(k);
        const sharedScope = keysOf(await store.readFacts({ ...all, scope: "shared" }, { readerSessionId: child }));
        expect(sharedScope).toEqual([]);

        // Tool level (catalog present).
        const lineage = async (id) => (id === root || id === child ? [root, child] : [id]);
        const tools = byName(createFactTools({ factStore: store, catalog, getLineageSessionIds: lineage, agentIdentity: "t" }));
        const read = keysOf(await tools.read_facts.handler({ key_pattern: `${P}/%`, limit: 500 }, { sessionId: child }));
        for (const k of [K.global, K.nullShared, K.sharedIdentity, K.managed]) expect(read, `child read_facts: ${k}`).not.toContain(k);

        const sharedRead = await tools.read_facts.handler({ key_pattern: `${P}/%`, scope: "shared" }, { sessionId: child });
        expect(refusedText(sharedRead)).toMatch(/IDENTITY_SESSION_DENIED/);
        expect(keysOf(sharedRead)).toEqual([]);

        const storeShared = await tools.store_fact.handler({ key: `${P}/leak`, value: 1, shared: true }, { sessionId: child });
        expect(refusedText(storeShared)).toMatch(/IDENTITY_SESSION_DENIED/);

        const delShared = await tools.delete_fact.handler({ key: K.global, shared: true }, { sessionId: child });
        expect(refusedText(delShared)).toMatch(/IDENTITY_SESSION_DENIED/);
        const delPattern = await tools.delete_fact.handler({ key: `${P}/*`, pattern: true, scope: "shared" }, { sessionId: child });
        expect(refusedText(delPattern)).toMatch(/IDENTITY_SESSION_DENIED/);
        const delPatternShared = await tools.delete_fact.handler({ key: `${P}/*`, pattern: true, shared: true }, { sessionId: child });
        expect(refusedText(delPatternShared)).toMatch(/IDENTITY_SESSION_DENIED/);

        const after = keysOf(await store.readFacts(all, { unrestricted: true }));
        expect(after).toEqual(expect.arrayContaining([K.global, K.nullShared]));
        expect(after).not.toContain(`${P}/leak`);
    });

    it("SEC7-F05 MCP read_facts handler (direct mode, admin, no per-user caller) never returns identity facts", async (ctx) => {
        let registerFactsTools;
        try {
            ({ registerFactsTools } = await import("../../../app/mcp/dist/src/tools/facts.js"));
        } catch {
            ctx.skip("packages/app/mcp is not built (npm run build:mcp)");
            return;
        }
        const handlers = new Map();
        registerFactsTools({ registerTool: (name, _spec, handler) => handlers.set(name, handler) },
            { facts: store, identityCaller: false, admin: true });
        const readFacts = handlers.get("read_facts");
        const parse = (res) => {
            expect(res.isError, res.content?.[0]?.text).not.toBe(true);
            return JSON.parse(res.content[0].text);
        };
        expectNoIdentityFacts(parse(await readFacts({ key_pattern: `${P}/%`, limit: 500 })), "MCP no args");
        expectNoIdentityFacts(parse(await readFacts({ key_pattern: `${P}/%`, limit: 500, reader_session_id: managed, granted_session_ids: [root, child] })), "MCP forged grants");
        expectNoIdentityFacts(parse(await readFacts({ key_pattern: `${P}/%`, limit: 500, session_id: root, reader_session_id: managed, granted_session_ids: [root] })), "MCP session_id=root");
    });
});
