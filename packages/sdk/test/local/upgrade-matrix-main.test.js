/**
 * Upgrade evidence (evidence only, env-gated): data that PilotSwarm main (PS_UPGRADE_OLD_ROOT) writes on a disposable
 * schema set, then the same schemas served by this tree with no identity configuration (the implicit default only),
 * then, as a separate step, with an application's own identity registration switched on (PS_UPGRADE_APP_IDENTITIES: an
 * absolute module path; PS_UPGRADE_APP_REGISTER: its export, called with { sdk, env: { PILOTSWARM_IDENTITY_SESSIONS: "1" } };
 * PS_UPGRADE_APP_IDS: the comma-separated identity ids that registration must give).
 *
 * Every cell is a soft expectation, so one run reports all of them; UPGRADE_MATRIX_RESULT carries the observations.
 * The expectations are the supported-upgrade requirements: authorized creation, resume (the resumed turn carries the
 * main-era conversation) and tool calls (a child's parsed read_facts result: its tree's main-era facts, never another
 * tree's); owner access
 * kept, unrelated users refused, existing grants kept; facts and canvas KV unchanged; feature (publishing and script)
 * restrictions unchanged; sessions bound before the enable step never rebound or downgraded.
 *
 * Run: PS_UPGRADE_OLD_ROOT=<main tree> PS_UPGRADE_CURRENT_ROOT=<this tree> [PS_UPGRADE_APP_IDENTITIES=<module>
 *      PS_UPGRADE_APP_REGISTER=<export> PS_UPGRADE_APP_IDS=<ids>]
 *      ./scripts/run-tests.sh upgrade-matrix-main
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { isAbsolute } from "node:path";
import { useSuiteEnv } from "../helpers/local-env.js";
import { startScriptedModel } from "../helpers/scripted-model.mjs";
import * as sdk from "../../src/index.ts";
import { identityRegistry, resetIdentityRegistryForTests } from "../../src/identity-registry.ts";
import { sessionIdentityFeatures } from "../../src/identity-features.ts";
import { readCanvasKv, writeCanvasKv } from "../../src/canvas-kv.ts";
import { evaluateSessionAccess } from "../../api/src/session-authz.js";

const getEnv = useSuiteEnv(import.meta.url);
const OLD = process.env.PS_UPGRADE_OLD_ROOT;
const CURRENT = process.env.PS_UPGRADE_CURRENT_ROOT;
const APP_IDENTITIES = process.env.PS_UPGRADE_APP_IDENTITIES;
const APP_REGISTER = process.env.PS_UPGRADE_APP_REGISTER;
const APP_IDS = (process.env.PS_UPGRADE_APP_IDS ?? "").split(",").map((id) => id.trim()).filter(Boolean);
const ALICE = { provider: "test", subject: "upgm-alice", displayName: "Alice" };
const BOB = { provider: "test", subject: "upgm-bob", displayName: "Bob" };
const DAVE = { provider: "test", subject: "upgm-dave", displayName: "Dave" };
const CHILD = "UPGM_CHILD: report the harmless fact fixture.";
const SPAWN = "UPGM_SPAWN";
const TURN = 90_000;

const user = (p) => ({ kind: "user", provider: p.provider, subject: p.subject, isAdmin: false, label: p.displayName });
const viewer = (p) => ({ provider: p.provider, subject: p.subject });

async function moduleAt(root, path) {
    if (!root || !isAbsolute(root)) throw new Error(`upgrade matrix needs an absolute source root for ${path}`);
    return import(/* @vite-ignore */ `${root}/packages/sdk/${path}`);
}

function responder(offers, factResults) {
    return (body, position) => {
        if (position.firstUserText.includes(CHILD)) {
            if (position.step === 0) {
                offers.push((body.tools ?? []).map((tool) => tool.function.name).sort());
                return { tools: [{ name: "read_facts", args: {} }] };
            }
            factResults.push(position.toolResults);
            return { content: "CHILD_FACTS_READ" };
        }
        if (position.lastUserText.includes(SPAWN) && position.step === 0) {
            return { tools: [{ name: "spawn_agent", args: { task: CHILD, tool_names: ["read_facts"] } }] };
        }
        return { content: "ok" };
    };
}

async function outcome(fn) {
    try {
        return { ok: true, value: await fn() };
    } catch (error) {
        return { ok: false, code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 300) };
    }
}

async function access(authz, catalog, sessionId) {
    const out = {};
    for (const [name, who] of [["owner", ALICE], ["grantee", BOB], ["unrelated", DAVE]]) {
        const snapshot = await catalog.getSessionAccess(sessionId, viewer(who));
        out[name] = {
            read: authz.evaluateSessionAccess("session:read", snapshot, { isAdmin: false }).allowed === true,
            write: authz.evaluateSessionAccess("session:write", snapshot, { isAdmin: false }).allowed === true,
        };
    }
    return out;
}

async function canvasReads(kv, catalog, sessionId) {
    const out = {};
    for (const [name, who] of [["owner", ALICE], ["grantee", BOB], ["unrelated", DAVE]]) {
        const read = await outcome(() => kv.readCanvasKv(catalog, sessionId, 1, user(who)));
        out[name] = read.ok ? { ok: true, items: JSON.stringify(read.value?.items ?? read.value) } : { ok: false, code: read.code };
    }
    return out;
}

async function factRows(factStore) {
    const { facts } = await factStore.readFacts({ scope: "accessible", keyPattern: "upgm/%", limit: 100 }, { unrestricted: true });
    return facts.map((f) => ({ key: f.key, value: f.value, sessionId: f.sessionId ?? null, shared: f.shared }))
        .sort((a, b) => `${a.key}|${a.sessionId}`.localeCompare(`${b.key}|${b.sessionId}`));
}

/** The upgm/* facts in a child's parsed read_facts result, as [key, value, owning session or "shared"]. */
function factPayload(spawn) {
    return (spawn?.factResult?.facts ?? []).filter((f) => String(f.key).startsWith("upgm/"))
        .map((f) => [f.key, f.value, f.shared ? "shared" : f.sessionId ?? null])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
}

/** The conversation a turn's model request carried: its turn number, first prompt and every earlier prompt and reply. */
function turnRequest(model, prompt) {
    const record = model.sessionRequests().find((r) => r.position.lastUserText.includes(prompt) && r.position.step === 0);
    if (!record) return null;
    const messages = (record.body?.messages ?? []).filter((m) => m?.role === "user" || m?.role === "assistant");
    const text = (m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""));
    return { turn: record.position.turn, first: record.position.firstUserText, history: messages.map((m) => `${m.role}:${text(m)}`) };
}

async function spawnTurn(client, session, offers, factResults) {
    const before = offers.length;
    const reply = await session.sendAndWait(SPAWN, TURN);
    await vi.waitFor(() => expect(offers.length).toBeGreaterThan(before), { timeout: TURN });
    await vi.waitFor(() => expect(factResults.length).toBeGreaterThan(before), { timeout: TURN });
    const child = (await client._catalog.listSessions())
        .filter((row) => row.parentSessionId === session.sessionId)
        .map((row) => row.sessionId);
    return { reply, tools: offers[before], factResult: JSON.parse(factResults[before][0]), children: child };
}

describe.skipIf(!OLD || !CURRENT)("upgrade matrix: PilotSwarm main data on this tree, default only, then an application's identities on", () => {
    afterAll(() => resetIdentityRegistryForTests());

    it("keeps creation, resume, tools, access, facts, canvas KV and features across the upgrade and the enable step", { timeout: 900_000 }, async () => {
        const env = getEnv();
        expect(OLD).not.toBe(CURRENT);
        const result = { oldRoot: OLD, currentRoot: CURRENT, appIdentities: APP_IDENTITIES ?? null };
        const offers = [];
        const factResults = [];
        const model = await startScriptedModel({ respond: responder(offers, factResults) });
        try {
            // The suite's stores start absent, as main creates them (the helper initialized current ones).
            const { default: pg } = await import("pg");
            const admin = new pg.Client({ connectionString: env.store });
            await admin.connect();
            try {
                for (const schema of [env.cmsSchema, env.factsSchema, env.duroxideSchema]) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
            } finally {
                await admin.end();
            }

            // ── Phase 0: PilotSwarm main writes the data (old code, migrations up to 0112).
            const oldHelpers = await moduleAt(OLD, "test/helpers/scripted-workers.js");
            const oldWorkers = await moduleAt(OLD, "test/helpers/local-workers.js");
            const oldFacts = await moduleAt(OLD, "test/helpers/fact-store-helpers.js");
            const oldKv = await moduleAt(OLD, "src/canvas-kv.ts");
            const oldAuthz = await moduleAt(OLD, "api/src/session-authz.js");
            const providerPath = await oldHelpers.registerScriptedProvider(env, model.baseUrl);
            const workerOpts = { worker: { modelProvidersPath: providerPath, logLevel: "warning" }, client: { modelProvidersPath: providerPath } };
            let P;
            let S;
            await oldWorkers.withClient(env, workerOpts, async (client) => {
                const parent = await client.createSession({ owner: ALICE, model: oldHelpers.FIXTURE_QUALIFIED_MODEL });
                P = parent.sessionId;
                result.old = { firstTurn: await parent.sendAndWait("Create a main-era conversation.", TURN) };
                result.old.spawn = await spawnTurn(client, parent, offers, factResults);
                await client._catalog.grantSessionShare(P, BOB, "read", ALICE);
                S = `upgm-shared-${Date.now()}`;
                await client._catalog.createSession(S, { model: oldHelpers.FIXTURE_QUALIFIED_MODEL, owner: ALICE, visibility: "shared_read" });
                for (const id of [P, S]) {
                    expect((await oldKv.writeCanvasKv(client._catalog, id, 1, user(ALICE), [{ op: "put", key: "app/item/1", value: { v: id } }])).results[0].ok).toBe(true);
                }
                result.old.access = { P: await access(oldAuthz, client._catalog, P), S: await access(oldAuthz, client._catalog, S) };
                result.old.canvas = { P: await canvasReads(oldKv, client._catalog, P), S: await canvasReads(oldKv, client._catalog, S) };
            });
            const oldStore = await oldFacts.createRuntimeFactStore(env);
            await oldStore.storeFact({ key: "upgm/session", value: { from: "main" }, sessionId: P, agentId: "upgm" });
            await oldStore.storeFact({ key: "upgm/shared", value: { from: "main" }, shared: true, sessionId: P, agentId: "upgm" });
            result.old.facts = await factRows(oldStore);
            await oldStore.close?.();
            expect(result.old.firstTurn).toBe("ok");
            expect(result.old.spawn.tools).toContain("read_facts");

            // ── Phase A: this tree, no identity configuration (nothing registered: the implicit default only).
            resetIdentityRegistryForTests();
            // Runtime start never migrates; the operator's explicit migration does, with main's workers stopped (live
            // exclusion on the session catalog, facts and queue: only this test's own role is connected).
            // Main's workers stopped, but their queue leases stay until they expire (no lease carries a role): the
            // migration is refused before any change until then, as an operator's drain would see it.
            const migration = {
                cms: { connectionString: env.store, schema: env.cmsSchema },
                facts: { connectionString: env.store, schema: env.factsSchema },
                queue: { connectionString: env.store, schema: env.duroxideSchema },
                approvedRoles: [new URL(env.store).username || "postgres"],
                checks: [sdk.liveExclusionCheck({ sampleGapMs: 100 })],
            };
            result.drainRefusals = [];
            for (const deadline = Date.now() + 600_000; ;) {
                try {
                    result.migration = await sdk.migrateStore(migration);
                    break;
                } catch (error) {
                    if (error?.code !== "STORE_EXCLUSION_FAILED" || !/unexpired lease/.test(String(error.message)) || Date.now() > deadline) throw error;
                    if (result.drainRefusals.length < 3) result.drainRefusals.push(String(error.message).slice(0, 300));
                    await new Promise((resolve) => setTimeout(resolve, 5_000));
                }
            }
            expect(result.migration).toMatchObject({ state: "done" });
            const currentWorkers = await import("../helpers/local-workers.js");
            const currentHelpers = await import("../helpers/scripted-workers.js");
            const currentFacts = await import("../helpers/fact-store-helpers.js");
            const kv = { readCanvasKv, writeCanvasKv };
            const authz = { evaluateSessionAccess };
            let N;
            result.A = {};
            await currentWorkers.withClient(env, workerOpts, async (client) => {
                result.A.registry = identityRegistry().ids();
                const catalog = client._catalog;
                // Authorized creation and tool calls for a session created after the upgrade.
                const created = await outcome(() => client.createSession({ owner: ALICE, model: currentHelpers.FIXTURE_QUALIFIED_MODEL }));
                result.A.create = created.ok ? { ok: true } : created;
                if (created.ok) {
                    N = created.value.sessionId;
                    result.A.newIdentity = await catalog.getSessionIdentity(N);
                    result.A.newTurn = await outcome(() => created.value.sendAndWait("A new session after the upgrade.", TURN));
                    result.A.newSpawn = await outcome(() => spawnTurn(client, created.value, offers, factResults));
                    expect((await writeCanvasKv(catalog, N, 1, user(ALICE), [{ op: "put", key: "app/item/1", value: { v: N } }])).results[0].ok).toBe(true);
                    await catalog.grantSessionShare(N, BOB, "read", ALICE);
                }
                // Sessions created before the upgrade: identity, resume and tool calls.
                result.A.oldIdentity = { P: await catalog.getSessionIdentity(P), S: await catalog.getSessionIdentity(S) };
                result.A.oldResume = await outcome(async () => (await client.resumeSession(P)).sendAndWait("Resume a main-era session.", TURN));
                result.A.oldSpawn = await outcome(async () => spawnTurn(client, await client.resumeSession(P), offers, factResults));
                result.A.access = { P: await access(authz, catalog, P), S: await access(authz, catalog, S), ...(N ? { N: await access(authz, catalog, N) } : {}) };
                result.A.canvas = { P: await canvasReads(kv, catalog, P), S: await canvasReads(kv, catalog, S), ...(N ? { N: await canvasReads(kv, catalog, N) } : {}) };
                result.A.features = {
                    P: sessionIdentityFeatures(await catalog.getSessionIdentity(P)),
                    S: sessionIdentityFeatures(await catalog.getSessionIdentity(S)),
                    ...(N ? { N: sessionIdentityFeatures(await catalog.getSessionIdentity(N)) } : {}),
                };
            });
            const storeA = await currentFacts.createRuntimeFactStore(env);
            result.A.facts = await factRows(storeA);
            await storeA.close?.();

            expect.soft(result.A.registry, "A: no configuration is the default alone").toEqual(["default"]);
            expect.soft(result.A.create.ok, "A: authorized creation").toBe(true);
            expect.soft(result.A.newIdentity, "A: a new session binds the default").toMatchObject({ identity: "default", binding: "ambient" });
            expect.soft(result.A.newTurn, "A: new session turn").toMatchObject({ ok: true, value: "ok" });
            expect.soft(result.A.newSpawn?.value?.tools ?? [], "A: new session tool call (spawn + read_facts)").toContain("read_facts");
            expect.soft(result.A.oldResume, "A: a main-era session resumes").toMatchObject({ ok: true, value: "ok" });
            expect.soft(result.A.oldSpawn?.value?.tools ?? [], "A: a main-era session's tool call").toContain("read_facts");
            // The tool call's parsed result: the main-era session's child reads the main-era facts of its own tree (its
            // parent's session fact) and the shared one, unchanged; a new session's child reads the shared one but never
            // another tree's session fact.
            result.A.oldFacts = factPayload(result.A.oldSpawn?.value);
            result.A.newFacts = factPayload(result.A.newSpawn?.value);
            expect.soft(result.A.oldFacts, "A: a main-era session's child reads its tree's main-era facts").toEqual([
                ["upgm/session", { from: "main" }, P], ["upgm/shared", { from: "main" }, "shared"]]);
            expect.soft(result.A.newFacts, "A: a new session's child reads the shared main-era fact, not another tree's").toEqual([
                ["upgm/shared", { from: "main" }, "shared"]]);
            // The resumed turn carries the main-era conversation: its first prompt, the spawn turn and their replies.
            result.A.resumed = turnRequest(model, "Resume a main-era session.");
            // At least main's two prompts and this one (a child's update can arrive as its own prompt first).
            expect.soft(result.A.resumed?.turn ?? 0, "A: the resumed main-era session continues its conversation (third prompt or later)").toBeGreaterThanOrEqual(3);
            expect.soft(result.A.resumed?.first ?? "", "A: its first prompt is main's").toContain("Create a main-era conversation.");
            expect.soft(result.A.resumed?.history.filter((h) => h === "assistant:ok").length ?? 0, "A: main's replies are in it").toBeGreaterThanOrEqual(1);
            expect.soft((result.A.resumed?.history ?? []).some((h) => h.startsWith("user:") && h.includes(SPAWN)), "A: main's spawn turn is in it").toBe(true);
            expect.soft(result.A.access.P, "A: main-era private session access (owner, grantee, unrelated)").toEqual(result.old.access.P);
            expect.soft(result.A.access.S, "A: main-era shared session access").toEqual(result.old.access.S);
            expect.soft(result.A.access.N?.unrelated, "A: an unrelated user is refused a new session").toEqual({ read: false, write: false });
            expect.soft(result.A.canvas.P, "A: main-era canvas KV").toEqual(result.old.canvas.P);
            expect.soft(result.A.canvas.S, "A: main-era shared canvas KV").toEqual(result.old.canvas.S);
            expect.soft(result.A.facts, "A: facts unchanged").toEqual(result.old.facts);
            expect.soft(result.A.features.P, "A: a main-era session keeps the default's features").toEqual(result.A.features.N);
            expect.soft(result.A.features.N, "A: the implicit default's features").toMatchObject({ workflows: true, canvasScripts: true, canvasActions: true, canvasKv: true, canvasApps: true, facts: "on" });

            // ── Phase C: the separate enable step, an application's own registration with its switch on.
            if (APP_IDENTITIES) {
                if (!isAbsolute(APP_IDENTITIES) || !APP_REGISTER) throw new Error("upgrade matrix phase C needs an absolute PS_UPGRADE_APP_IDENTITIES and PS_UPGRADE_APP_REGISTER");
                resetIdentityRegistryForTests();
                const app = await import(/* @vite-ignore */ APP_IDENTITIES);
                result.C = { registered: app[APP_REGISTER]({ sdk, env: { PILOTSWARM_IDENTITY_SESSIONS: "1" } }) };
                await currentWorkers.withClient(env, workerOpts, async (client) => {
                    const catalog = client._catalog;
                    result.C.registry = identityRegistry().ids();
                    result.C.identity = { P: await catalog.getSessionIdentity(P), S: await catalog.getSessionIdentity(S), ...(N ? { N: await catalog.getSessionIdentity(N) } : {}) };
                    if (N) {
                        result.C.boundResume = await outcome(async () => (await client.resumeSession(N)).sendAndWait("Resume a default session after the enable step.", TURN));
                        result.C.boundSpawn = await outcome(async () => spawnTurn(client, await client.resumeSession(N), offers, factResults));
                    }
                    const created = await outcome(() => client.createSession({ owner: ALICE, model: currentHelpers.FIXTURE_QUALIFIED_MODEL }));
                    result.C.create = created.ok ? { ok: true, identity: await catalog.getSessionIdentity(created.value.sessionId) } : created;
                    if (created.ok) result.C.newTurn = await outcome(() => created.value.sendAndWait("A default session after the enable step.", TURN));
                    result.C.oldResume = await outcome(async () => (await client.resumeSession(P)).sendAndWait("Resume a main-era session after the enable step.", TURN));
                    result.C.access = { P: await access(authz, catalog, P), S: await access(authz, catalog, S), ...(N ? { N: await access(authz, catalog, N) } : {}) };
                    result.C.canvas = { P: await canvasReads(kv, catalog, P), S: await canvasReads(kv, catalog, S), ...(N ? { N: await canvasReads(kv, catalog, N) } : {}) };
                    result.C.features = {
                        P: sessionIdentityFeatures(await catalog.getSessionIdentity(P)),
                        S: sessionIdentityFeatures(await catalog.getSessionIdentity(S)),
                        ...(N ? { N: sessionIdentityFeatures(await catalog.getSessionIdentity(N)) } : {}),
                    };
                });
                const storeC = await currentFacts.createRuntimeFactStore(env);
                result.C.facts = await factRows(storeC);
                await storeC.close?.();

                expect.soft(result.C.registered, "C: the application's switch registers its identities").toBe(true);
                expect.soft(result.C.registry, "C: the identities the application registers").toEqual(APP_IDS);
                expect.soft(result.C.identity.N, "C: a session bound before the enable step is not rebound").toEqual(result.A.newIdentity);
                expect.soft(result.C.identity.P, "C: a main-era row is not rebound by the enable step").toEqual(result.A.oldIdentity.P);
                expect.soft(result.C.boundResume, "C: a session bound before the enable step resumes").toMatchObject({ ok: true, value: "ok" });
                expect.soft(result.C.boundSpawn?.value?.tools ?? [], "C: its tool call").toContain("read_facts");
                expect.soft(factPayload(result.C.boundSpawn?.value), "C: its tool call's result is unchanged by the enable step").toEqual(result.A.newFacts);
                expect.soft(result.C.create, "C: authorized default creation after enable").toMatchObject({ ok: true, identity: { identity: "default", binding: "ambient" } });
                expect.soft(result.C.newTurn, "C: its turn").toMatchObject({ ok: true, value: "ok" });
                expect.soft(result.C.oldResume, "C: a main-era session resumes after enable").toMatchObject({ ok: true, value: "ok" });
                expect.soft(result.C.access, "C: access unchanged by the enable step").toEqual(result.A.access);
                expect.soft(result.C.access.N.unrelated, "C: an unrelated user is still refused").toEqual({ read: false, write: false });
                expect.soft(result.C.canvas, "C: canvas KV unchanged by the enable step").toEqual(result.A.canvas);
                expect.soft(result.C.facts, "C: facts unchanged by the enable step").toEqual(result.old.facts);
                expect.soft(result.C.features.N, "C: a default session's features unchanged by the enable step").toEqual(result.A.features.N);
                expect.soft(result.C.features.P, "C: a main-era session's features unchanged by the enable step").toEqual(result.A.features.P);
            }
        } finally {
            console.info("UPGRADE_MATRIX_RESULT", JSON.stringify(result));
            await model.close();
        }
    });
});
