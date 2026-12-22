/**
 * Requirement 2, "Provider pins survive restart", on the real SessionManager, the real PgSessionCatalog and the real
 * migrations. Only the Copilot client (the model) is faked.
 *
 * A session tree is pinned at root creation to the provider binding of its identity (a stable non-secret key: ambient,
 * owner-token broker, or a digest of a custom provider). Children inherit the key unchanged and Workflow runs copy it.
 * A new process whose sealed registry gives the same identity id another provider, with the mode unchanged, refuses the
 * tree with IDENTITY_LOOKUP_UNAVAILABLE before any provider call, client open, event, write or enqueue. Only rows proven
 * to predate the pin (migration 0121) use the historical mode mapping; a NULL key alone is not proof and refuses.
 *
 * - B1: same-mode provider swap on resume of a root: ambient -> custom P, and custom A -> custom B.
 * - B2: the same for an existing child, a Workflow agent step and a Workflow run of that tree; a new child or step under
 *   the changed binding is refused at create, before its row, its prompt or any event.
 * - B3: an unchanged binding resumes across a restart, also when only label, sharing or policy changed.
 * - B4: proven legacy rows (written before 0121) behave as today while the provider is the one their mode implies, and
 *   are refused after a change; a named row written after 0121 without a key (unproven NULL) is refused.
 * - B5: a stored key that no registered provider has is refused, never defaulted.
 * - M: migration 0121: the column, inheritance, the writer's request for exactly its session id, immutability and the
 *   Workflow run copy.
 *
 * Synthetic values only. Run: npx vitest run test/local/identity-req-binding.test.js
 */
import { describe, it, expect, afterAll } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PilotSwarmClient } from "../helpers/local-workers.js";
import { registerScriptedProvider } from "../helpers/scripted-workers.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { runMigrations } from "../../src/pg-migrator.ts";
import { SessionManager } from "../../src/session-manager.ts";
import { clientWorkflowAgentChildCreator } from "../../src/workflow/agent-host.ts";
import { workflowStepKindRefusal } from "../../src/workflow/step-kind-policy.ts";
import {
    ambientProvider, declareNoInteractionPolicy, registerIdentity, resetIdentityRegistryForTests, sealIdentityRegistry,
} from "../../src/identity-registry.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 180_000;
const ALICE = Object.freeze({ provider: "test", subject: "alice-binding" });
const SEED = 0x62_69_6e;
const CUSTOM_KEY = /^custom:[0-9a-f]{64}$/;

/** Every getToken call of every custom provider in this file: a refusal must come before any of them. */
const providerCalls = [];
/** A custom credential provider. Two calls with the same id give equal providers (same id, same code). */
function customProvider(id) {
    return { id, getToken: async (...args) => { providerCalls.push([id, args]); throw new Error("no token in this test"); } };
}
const AMBIENT = (id, extra = {}) => ({ id, label: id.toUpperCase(), provider: ambientProvider(), ...extra });
const CUSTOM = (id, providerId) => ({ id, label: id.toUpperCase(), provider: customProvider(providerId) });
const DEFAULT = { id: "default", label: "Default", provider: ambientProvider(), default: true };

/** A process's registry: reset, register exactly `entries`, name the rule, seal (what a new process does at startup). */
function sealRegistry(...entries) {
    resetIdentityRegistryForTests();
    for (const entry of [DEFAULT, ...entries]) registerIdentity(entry);
    declareNoInteractionPolicy();
    return sealIdentityRegistry();
}
afterAll(() => resetIdentityRegistryForTests());

async function caught(call) {
    try { await call(); return null; } catch (error) { return error; }
}

/** One worker process: a fresh catalog on the database and a SessionManager whose only fake is the Copilot client. */
async function workerProcess(env, stateDir, cleanup, schema = env.cmsSchema) {
    const catalog = await PgSessionCatalog.create(env.store, schema);
    await catalog.initialize();
    const manager = new SessionManager(undefined, null, { frameworkBasePrompt: "base", nativeSubagents: "off" }, stateDir);
    manager.setSessionCatalog(catalog);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }) });
    const opened = [];
    const handle = config => ({ sessionId: config.sessionId, disconnect: async () => {}, registerTools: () => {},
        rpc: { tasks: { list: async () => ({ tasks: [] }) } } });
    manager.ensureClient = async () => ({
        createSession: async config => { mkdirSync(join(stateDir, config.sessionId), { recursive: true }); opened.push(["create", config.sessionId]); return handle(config); },
        resumeSession: async (id, config) => { opened.push(["resume", id]); return handle(config); },
        deleteSession: async () => {},
    });
    cleanup.push(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        await catalog.close();
    });
    return { catalog, manager, opened };
}

const turn = (manager, sessionId, turnIndex) => manager.getOrCreate(sessionId, { model: "gpt-test" }, { turnIndex });
const eventCount = async (catalog, sessionId) => (await catalog.getSessionEvents(sessionId)).length;

async function sdkClient(env) {
    const modelProvidersPath = await registerScriptedProvider(env, "http://127.0.0.1:9/v1");
    const client = new PilotSwarmClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
        factsSchema: env.factsSchema, modelProvidersPath });
    await client.start();
    return client;
}

/** The stored key of a session, read from the column itself. */
async function storedBinding(pool, schema, sessionId) {
    const { rows } = await pool.query(`SELECT identity_binding FROM "${schema}".sessions WHERE session_id = $1`, [sessionId]);
    return rows.length ? rows[0].identity_binding : undefined;
}

/** A Workflow run row of a Workflow session (definition and revision first, as the store writes them). */
async function insertRun(pool, schema, workflowSessionId, parentSessionId) {
    const S = `"${schema}"`;
    await pool.query(`INSERT INTO ${S}.workflow_definitions (workflow_session_id, parent_session_id, api_version, state, current_revision)
        VALUES ($1, $2, 'pilotswarm.dev/v1', 'draft', 1) ON CONFLICT DO NOTHING`, [workflowSessionId, parentSessionId]);
    await pool.query(`INSERT INTO ${S}.workflow_revisions (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, ir, ir_sha256, actor)
        VALUES ($1, 1, 'y', 'ys', TRUE, '[]', '{}', 'is', '{"kind":"system","name":"binding-test"}') ON CONFLICT DO NOTHING`, [workflowSessionId]);
    const runId = randomUUID();
    await pool.query(`INSERT INTO ${S}.workflow_runs (run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256, inputs,
            controller_instance_id, status, test_agent_mode, start_operation_id)
        VALUES ($1, $2, 'test', 1, 'ys', 'is', '{}', $3, 'running', 'mocked', $4)`, [runId, workflowSessionId, `wft-${runId}`, `op-${runId}`]);
    return runId;
}

describe("Provider pins survive restart", () => {
    const cleanup = [];
    const stateDirs = [];
    let pool;
    const schemas = [];
    const stateDir = (name) => { const dir = mkdtempSync(join(tmpdir(), `ps-binding-${name}-`)); stateDirs.push(dir); return dir; };
    const getPool = () => (pool ??= new pg.Pool({ connectionString: getEnv().store, max: 4 }));
    afterAll(async () => {
        while (cleanup.length) await cleanup.pop()();
        for (const dir of stateDirs) rmSync(dir, { recursive: true, force: true });
        if (pool) {
            for (const schema of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
            await pool.end();
        }
    });

    it("B1 a same-mode provider swap (ambient -> custom P) refuses the resumed root before any provider call, client open or event; B3 unchanged or relabeled resumes", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const dir = stateDir("b1");
        sealRegistry(AMBIENT("x"));
        const client = await sdkClient(env);
        const sessionId = randomUUID();
        try { await client.createSession({ sessionId, owner: ALICE, identityId: "x" }); } finally { await client.stop(); }
        const first = await workerProcess(env, dir, cleanup);
        await turn(first.manager, sessionId, 0);
        expect(first.opened).toEqual([["create", sessionId]]);
        await first.manager.dropWarmSession(sessionId);

        // A new process: x is now on custom provider P. The mode stays "default".
        const before = await eventCount(first.catalog, sessionId);
        providerCalls.length = 0;
        sealRegistry(CUSTOM("x", "provider-p"));
        const swapped = await workerProcess(env, dir, cleanup);
        const refused = await caught(() => turn(swapped.manager, sessionId, 1));
        expect(refused?.code, String(refused?.message)).toBe("IDENTITY_LOOKUP_UNAVAILABLE");
        expect(refused?.status).toBe(503);
        expect(swapped.opened).toEqual([]);
        expect(swapped.manager.sessions.has(sessionId)).toBe(false);
        expect(await eventCount(swapped.catalog, sessionId)).toBe(before);
        // No credential lookup either: the trusted tool caller (MCP relay, tool dispatch) has no identity for it.
        expect(await swapped.manager.toolCallerIdentityId(sessionId)).toBeNull();
        expect(providerCalls).toEqual([]);
        expect(await swapped.catalog.getSessionIdentity(sessionId)).toMatchObject({ mode: "default", identity: "x", binding: "ambient" });

        // B3: the same provider again, relabeled with another sharing and bind policy, resumes.
        sealRegistry(AMBIENT("x", { label: "Renamed", policy: { sharing: "private", canBind: () => false } }));
        const kept = await workerProcess(env, dir, cleanup);
        await turn(kept.manager, sessionId, 1);
        expect(kept.opened).toEqual([["resume", sessionId]]);
        expect(await kept.manager.toolCallerIdentityId(sessionId)).toBe("x");
    });

    it("B1 custom A -> custom B refuses the resumed root; the same custom provider in a new process is still refused (blocker 4: custom binds nothing)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const dir = stateDir("b1c");
        const db = getPool();
        sealRegistry(CUSTOM("y", "provider-a"));
        const setup = await workerProcess(env, dir, cleanup);
        const sessionId = randomUUID();
        // BC14 (blocker 4): storage refuses a root under a custom provider (its key binds nothing): no row.
        const custom = rootBinding("y");
        expect(custom.identityPin).toMatch(CUSTOM_KEY);
        const refusedCreate = await caught(() => setup.catalog.createSession(sessionId, { owner: ALICE, ...custom }));
        expect(refusedCreate?.code, String(refusedCreate?.message)).toBe("IDENTITY_BINDING_REQUIRED");
        expect(await storedBinding(db, env.cmsSchema, sessionId)).toBeUndefined();
        // A row that an earlier build stored with that custom key (written here with the triggers bypassed, as B5 does).
        await setup.catalog.createSession(sessionId, { owner: ALICE, ...rootBinding("default") });
        const c = await db.connect();
        try {
            await c.query("BEGIN");
            await c.query("SET LOCAL session_replication_role = replica");
            await c.query(`UPDATE "${env.cmsSchema}".sessions SET identity = 'y', identity_binding = $2 WHERE session_id = $1`, [sessionId, custom.identityPin]);
            await c.query("COMMIT");
        } finally { c.release(); }
        const pinned = (await setup.catalog.getSessionIdentity(sessionId))?.binding;
        expect(pinned).toBe(custom.identityPin);
        // 3a-1 (blocker 4): a custom provider binds nothing; its stored custom key never resolves, so even the process
        // that pinned it refuses the turn before any provider call, client open or event.
        providerCalls.length = 0;
        const unbound = await caught(() => turn(setup.manager, sessionId, 0));
        expect(unbound?.code, String(unbound?.message)).toBe("IDENTITY_LOOKUP_UNAVAILABLE");
        expect(setup.opened).toEqual([]);
        expect(await setup.manager.toolCallerIdentityId(sessionId)).toBeNull();
        expect(providerCalls).toEqual([]);

        const before = await eventCount(setup.catalog, sessionId);
        providerCalls.length = 0;
        sealRegistry(CUSTOM("y", "provider-b"));
        const swapped = await workerProcess(env, dir, cleanup);
        const refused = await caught(() => turn(swapped.manager, sessionId, 1));
        expect(refused?.code, String(refused?.message)).toBe("IDENTITY_LOOKUP_UNAVAILABLE");
        expect(swapped.opened).toEqual([]);
        expect(await eventCount(swapped.catalog, sessionId)).toBe(before);
        expect(await swapped.manager.toolCallerIdentityId(sessionId)).toBeNull();
        expect(providerCalls).toEqual([]);

        // The same custom provider in a new process: still a custom key, still refused (blocker 4); the pin never changes.
        sealRegistry(CUSTOM("y", "provider-a"));
        const same = await workerProcess(env, dir, cleanup);
        const again = await caught(() => turn(same.manager, sessionId, 1));
        expect(again?.code, String(again?.message)).toBe("IDENTITY_LOOKUP_UNAVAILABLE");
        expect(same.opened).toEqual([]);
        expect(providerCalls).toEqual([]);
        expect(pinned).toMatch(CUSTOM_KEY);
        expect((await same.catalog.getSessionIdentity(sessionId))?.binding).toBe(pinned);
    });

    it("B2 a child, a Workflow agent step and a Workflow run of the tree are refused after the swap; a new child or step is refused at create", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const dir = stateDir("b2");
        const db = getPool();
        sealRegistry(AMBIENT("x"));
        const client = await sdkClient(env);
        cleanup.push(() => client.stop());
        const sent = [];
        const hostClient = () => ({
            start: async () => {},
            stop: async () => {},
            createSession: async config => {
                await client.createSession(config);
                return { send: async prompt => { sent.push([config.sessionId, prompt]); } };
            },
        });
        const setup = await workerProcess(env, dir, cleanup);
        const createStep = clientWorkflowAgentChildCreator(hostClient, setup.catalog);
        const stepSpec = (workflowSessionId, sessionId = randomUUID()) => ({
            sessionId, parentSessionId: workflowSessionId, nestingLevel: 2, owner: ALICE, title: "Workflow step: check",
            prompt: "check", clientMessageId: `cm-${sessionId}`, sender: { kind: "agent", sessionId: workflowSessionId, display: "Workflow" },
        });

        const root = randomUUID();
        await client.createSession({ sessionId: root, owner: ALICE, identityId: "x" });
        const child = randomUUID();
        await client.createSession({ sessionId: child, parentSessionId: root, owner: ALICE });
        const workflowSessionId = randomUUID();
        expect(await setup.catalog.createWorkflowSession(workflowSessionId, { parentSessionId: root, owner: ALICE,
            creationConfig: { workflow: { requestSha256: "identity-binding" } } })).toEqual({ created: true });
        const step = stepSpec(workflowSessionId);
        await createStep(step);
        const runId = await insertRun(db, env.cmsSchema, workflowSessionId, root);
        await turn(setup.manager, child, 0);
        expect(setup.opened).toEqual([["create", child]]);
        await setup.manager.dropWarmSession(child);
        expect(await workflowStepKindRefusal(null, setup.catalog, workflowSessionId, "script", ["s1"])).toBeNull();

        const stepTurn = manager => manager.getOrCreate(step.sessionId, { model: "gpt-test", workflowAgentChild: true },
            { turnIndex: 0, workflowAgentTools: { workflowSessionId, nodeExecutionId: step.clientMessageId } });
        const counts = async catalog => Promise.all([child, step.sessionId, workflowSessionId].map(id => eventCount(catalog, id)));
        const before = await counts(setup.catalog);
        const sentBefore = sent.length;
        providerCalls.length = 0;
        sealRegistry(CUSTOM("x", "provider-p"));
        const swapped = await workerProcess(env, dir, cleanup);

        const childRefused = await caught(() => turn(swapped.manager, child, 1));
        expect(childRefused?.code, String(childRefused?.message)).toBe("IDENTITY_LOOKUP_UNAVAILABLE");
        const stepRefused = await caught(() => stepTurn(swapped.manager));
        expect(stepRefused?.code, String(stepRefused?.message)).toBe("IDENTITY_LOOKUP_UNAVAILABLE");
        expect(swapped.opened).toEqual([]);
        // The Workflow run's governed steps (script, Decision, spawn, agent; on resume and retry) are refused too.
        const runRefusal = await workflowStepKindRefusal(null, swapped.catalog, workflowSessionId, "script", ["s1"]);
        expect(runRefusal?.setting).toBe("the deployment's identity registry");
        expect(await swapped.manager.toolCallerIdentityId(workflowSessionId)).toBeNull();

        // New work under the changed binding: refused at create, before any row, prompt or event.
        const newChild = randomUUID();
        const childCreate = await caught(() => client.createSession({ sessionId: newChild, parentSessionId: root, owner: ALICE }));
        expect(childCreate?.code, String(childCreate?.message)).toBe("IDENTITY_LOOKUP_UNAVAILABLE");
        const lateStep = stepSpec(workflowSessionId);
        const stepCreate = await caught(() => createStep(lateStep));
        expect(stepCreate?.code, String(stepCreate?.message)).toBe("IDENTITY_LOOKUP_UNAVAILABLE");
        expect((await db.query(`SELECT session_id FROM "${env.cmsSchema}".sessions WHERE session_id = ANY($1::text[])`,
            [[newChild, lateStep.sessionId]])).rows).toEqual([]);
        expect(sent.length).toBe(sentBefore);
        expect(await counts(swapped.catalog)).toEqual(before);
        expect(providerCalls).toEqual([]);

        // Children inherit the key unchanged; the run copies it.
        for (const id of [root, child, workflowSessionId, step.sessionId]) expect(await storedBinding(db, env.cmsSchema, id)).toBe("ambient");
        expect((await db.query(`SELECT identity_binding FROM "${env.cmsSchema}".workflow_runs WHERE run_id = $1`, [runId])).rows[0].identity_binding).toBe("ambient");
        // Control: the original provider again resumes the child.
        sealRegistry(AMBIENT("x"));
        const kept = await workerProcess(env, dir, cleanup);
        await turn(kept.manager, child, 1);
        expect(kept.opened).toEqual([["resume", child]]);
    });

    it("B4 proven legacy rows (before 0121) behave as today until the provider changes; an unproven NULL key is refused", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const dir = stateDir("b4");
        const db = getPool();
        const schema = `idb_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
        schemas.push(schema);
        const S = `"${schema}"`;
        const named = async (db, sessionId, identityId, parent = null) => {
            const c = await db.connect();
            try {
                await c.query("BEGIN");
                if (identityId) await c.query("SELECT set_config('pilotswarm.identity_id', $1, true)", [`${identityId}\x1f${sessionId}`]);
                await c.query(`SELECT ${S}.cms_create_session($1, NULL, NULL, $2, FALSE, NULL, NULL, NULL)`, [sessionId, parent]);
                await c.query("COMMIT");
            } finally { c.release(); }
        };
        // Rows written before 0121: a named root, its child, and a sentinel root.
        await runMigrations(db, schema, CMS_MIGRATIONS(schema).filter((m) => m.version <= "0120"), SEED);
        await named(db, "leg-root", "x");
        await named(db, "leg-child", null, "leg-root");
        await named(db, "leg-sentinel", null);
        await runMigrations(db, schema, CMS_MIGRATIONS(schema), SEED);
        for (const id of ["leg-root", "leg-child", "leg-sentinel"]) expect(await storedBinding(db, schema, id)).toBe("legacy:ambient");
        // After 0121: a named root whose writer did not pin a key (an older writer): NULL, unproven.
        await named(db, "late-root", "x");
        expect(await storedBinding(db, schema, "late-root")).toBeNull();

        sealRegistry(AMBIENT("x"));
        const today = await workerProcess(env, dir, cleanup, schema);
        // 3a-1 (blocker 4): a legacy key is not a built-in pin; a row that carries one resolves to nothing and is refused
        // even while the provider is the one its mode implies (the name alone never resolves).
        for (const id of ["leg-root", "leg-child"]) {
            const legacy = await caught(() => turn(today.manager, id, 0));
            expect(legacy?.code, `${id}: ${legacy?.message}`).toBe("IDENTITY_LOOKUP_UNAVAILABLE");
        }
        expect(today.opened).toEqual([]);
        const unproven = await caught(() => turn(today.manager, "late-root", 0));
        expect(unproven?.code, String(unproven?.message)).toBe("IDENTITY_LOOKUP_UNAVAILABLE");
        expect(today.opened.map(([, id]) => id)).not.toContain("late-root");

        providerCalls.length = 0;
        sealRegistry(CUSTOM("x", "provider-p"));
        const swapped = await workerProcess(env, dir, cleanup, schema);
        for (const id of ["leg-root", "leg-child"]) {
            const refused = await caught(() => turn(swapped.manager, id, 1));
            expect(refused?.code, `${id}: ${refused?.message}`).toBe("IDENTITY_LOOKUP_UNAVAILABLE");
        }
        expect(swapped.opened).toEqual([]);
        expect(providerCalls).toEqual([]);
    });

    it("B5 a stored key no registered provider has is refused, never defaulted; a malformed key cannot be stored", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const dir = stateDir("b5");
        const db = getPool();
        sealRegistry(AMBIENT("x"));
        const setup = await workerProcess(env, dir, cleanup);
        const sessionId = randomUUID();
        await setup.catalog.createSession(sessionId, { owner: ALICE, ...rootBinding("x") });
        expect(await storedBinding(db, env.cmsSchema, sessionId)).toBe("ambient");
        // Bypass the triggers as a superuser would; the shape check still holds.
        const c = await db.connect();
        try {
            await c.query("BEGIN");
            await c.query("SET LOCAL session_replication_role = replica");
            await c.query(`UPDATE "${env.cmsSchema}".sessions SET identity_binding = $2 WHERE session_id = $1`, [sessionId, `custom:${"0".repeat(64)}`]);
            await c.query("COMMIT");
        } finally { c.release(); }
        const c2 = await db.connect();
        try {
            await c2.query("BEGIN");
            await c2.query("SET LOCAL session_replication_role = replica");
            await expect(c2.query(`UPDATE "${env.cmsSchema}".sessions SET identity_binding = 'whatever' WHERE session_id = $1`, [sessionId]))
                .rejects.toThrow(/sessions_identity_binding_shape/);
        } finally { await c2.query("ROLLBACK").catch(() => {}); c2.release(); }

        providerCalls.length = 0;
        const worker = await workerProcess(env, dir, cleanup);
        const refused = await caught(() => turn(worker.manager, sessionId, 0));
        expect(refused?.code, String(refused?.message)).toBe("IDENTITY_LOOKUP_UNAVAILABLE");
        expect(worker.opened).toEqual([]);
        expect(await worker.manager.toolCallerIdentityId(sessionId)).toBeNull();
        expect(providerCalls).toEqual([]);
    });

    it("3a-1 a spawn's claim compares the pin: a proposed binding with another built-in pin, no pin or a custom key creates no child; the parent's own pin does", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const db = getPool();
        const S = `"${env.cmsSchema}"`;
        sealRegistry(AMBIENT("x"));
        const setup = await workerProcess(env, stateDir("pin-claim"), cleanup);
        const root = randomUUID();
        await setup.catalog.createSession(root, { owner: ALICE, ...rootBinding("x") });
        const parent = randomUUID();
        const config = (tag) => ({ workflow: { requestSha256: `pin-claim-${tag}` } });
        expect(await setup.catalog.createWorkflowSession(parent, { parentSessionId: root, owner: ALICE, creationConfig: config("parent") }))
            .toEqual({ created: true });
        const runId = await insertRun(db, env.cmsSchema, parent, root);
        const identity = await setup.catalog.getSessionIdentity(parent);
        const [run] = (await db.query(`SELECT identity, identity_provider, identity_subject, identity_binding FROM ${S}.workflow_runs WHERE run_id = $1`, [runId])).rows;
        expect([identity.identity, identity.binding, run.identity_binding]).toEqual(["x", "ambient", "ambient"]);
        const binding = { runId, identity: run.identity, identityMode: identity.mode, identityProvider: run.identity_provider,
            identitySubject: run.identity_subject, identityBinding: identity.binding, rootSessionId: identity.rootSessionId ?? root,
            owner: { provider: ALICE.provider, subject: ALICE.subject } };
        const counts = async () => (await db.query(`SELECT (SELECT count(*) FROM ${S}.sessions)::int AS sessions,
            (SELECT count(*) FROM ${S}.workflow_runs)::int AS runs, (SELECT count(*) FROM ${S}.workflow_outbox)::int AS outbox`)).rows[0];
        for (const [label, proposed] of [
            ["another built-in pin", { ...binding, identityBinding: "owner-token-broker" }],
            ["no pin", { ...binding, identityBinding: null }],
            ["a custom key", { ...binding, identityBinding: `custom:${"a".repeat(64)}` }],
        ]) {
            const before = await counts();
            const child = randomUUID();
            const refused = await caught(() => setup.catalog.createWorkflowSession(child, { parentSessionId: parent, owner: ALICE,
                creationConfig: config(label), expectedParent: proposed }));
            expect(refused?.code, `${label}: ${refused?.message}`).toBe("IDENTITY_STEP_MISMATCH");
            expect(await counts(), `${label}: no child, run or queued work`).toEqual(before);
            expect(await storedBinding(db, env.cmsSchema, child)).toBeUndefined();
        }
        // Control: the parent's own binding creates the child, which inherits the pin.
        const child = randomUUID();
        expect(await setup.catalog.createWorkflowSession(child, { parentSessionId: parent, owner: ALICE, creationConfig: config("ok"),
            expectedParent: binding })).toEqual({ created: true });
        expect(await storedBinding(db, env.cmsSchema, child)).toBe("ambient");
    });

    it("M migration 0121: a root takes the key its writer requested for exactly its id; children inherit; the key and the run copy never change", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const db = getPool();
        const S = `"${env.cmsSchema}"`;
        sealRegistry(AMBIENT("x"));
        const setup = await workerProcess(env, stateDir("m"), cleanup);
        const cols = (await db.query(`SELECT table_name, column_name FROM information_schema.columns
            WHERE table_schema = $1 AND column_name = 'identity_binding'`, [env.cmsSchema])).rows.map((r) => `${r.table_name}.${r.column_name}`);
        expect(cols.sort()).toEqual(["sessions.identity_binding", "workflow_runs.identity_binding"]);
        const create = async (sessionId, { request, parent = null } = {}) => {
            const c = await db.connect();
            try {
                await c.query("BEGIN");
                if (request) await c.query("SELECT set_config('pilotswarm.identity_binding', $1, true)", [request]);
                await c.query(`SELECT ${S}.cms_create_session($1, NULL, NULL, $2, FALSE, NULL, NULL, NULL)`, [sessionId, parent]);
                await c.query("COMMIT");
            } catch (error) { await c.query("ROLLBACK").catch(() => {}); throw error; } finally { c.release(); }
        };
        const id = () => `m-${randomUUID()}`;
        const root = id(); const stray = id(); const legacyClaim = id(); const child = id();
        await create(root, { request: `${root}\x1fambient` });
        await create(stray, { request: `someone-else\x1fambient` });
        await create(legacyClaim, { request: `${legacyClaim}\x1flegacy:ambient` });
        await create(child, { parent: root });
        expect(await storedBinding(db, env.cmsSchema, root)).toBe("ambient");
        expect(await storedBinding(db, env.cmsSchema, stray)).toBeNull();
        expect(await storedBinding(db, env.cmsSchema, legacyClaim)).toBeNull();
        expect(await storedBinding(db, env.cmsSchema, child)).toBe("ambient");
        // A child never takes another key than its parent's.
        await expect(create(id(), { parent: root, request: "x" })).resolves.toBeUndefined();
        const other = id();
        await expect(create(other, { parent: root, request: `${other}\x1fowner-token-broker` })).rejects.toThrow(/IDENTITY_SESSION_IMMUTABLE/);
        // Immutable, also from NULL.
        await expect(db.query(`UPDATE ${S}.sessions SET identity_binding = 'owner-token-broker' WHERE session_id = $1`, [root])).rejects.toThrow(/IDENTITY_SESSION_IMMUTABLE/);
        await expect(db.query(`UPDATE ${S}.sessions SET identity_binding = 'ambient' WHERE session_id = $1`, [stray])).rejects.toThrow(/IDENTITY_SESSION_IMMUTABLE/);
        // A Workflow run copies its Workflow session's key at insert, whatever the insert supplies, and keeps it.
        const workflowSessionId = randomUUID();
        expect(await setup.catalog.createWorkflowSession(workflowSessionId, { parentSessionId: root, owner: null,
            creationConfig: { workflow: { requestSha256: "identity-binding-m" } } })).toEqual({ created: true });
        const runId = await insertRun(db, env.cmsSchema, workflowSessionId, root);
        const runBinding = async () => (await db.query(`SELECT identity_binding FROM ${S}.workflow_runs WHERE run_id = $1`, [runId])).rows[0].identity_binding;
        expect(await runBinding()).toBe("ambient");
        await expect(db.query(`UPDATE ${S}.workflow_runs SET identity_binding = 'owner-token-broker' WHERE run_id = $1`, [runId])).rejects.toThrow(/IDENTITY_SESSION_IMMUTABLE/);
        expect(await runBinding()).toBe("ambient");
    });
});

/**
 * BC14 (Architect and Security rulings): the default applies only at a validated new independent root request with a
 * genuine omission, at the create boundary and through its normal bind check. Storage (PgSessionCatalog) never defaults:
 * a root without its exact registered name and matching built-in pin, a lost named selection included, is refused before
 * any write. A system root binds explicitly. Children inherit. Recovery reads the stored pair and never reselects.
 */
describe("BC14: root binding at the boundary, never at storage", () => {
    const cleanup = [];
    const stateDirs = [];
    let pool;
    const stateDir = (name) => { const dir = mkdtempSync(join(tmpdir(), `ps-bc14-${name}-`)); stateDirs.push(dir); return dir; };
    const getPool = () => (pool ??= new pg.Pool({ connectionString: getEnv().store, max: 4 }));
    afterAll(async () => {
        while (cleanup.length) await cleanup.pop()();
        for (const dir of stateDirs) rmSync(dir, { recursive: true, force: true });
        if (pool) await pool.end();
    });
    const stored = async (db, schema, sessionId) => (await db.query(
        `SELECT identity, identity_binding FROM "${schema}".sessions WHERE session_id = $1`, [sessionId])).rows[0] ?? null;

    it("BC14-1 genuine omission at the SDK root boundary stores the default by name and pin; a named selection stores its own", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const db = getPool();
        sealRegistry(AMBIENT("x"));
        const client = await sdkClient(env);
        cleanup.push(() => client.stop());
        const omitted = randomUUID();
        await client.createSession({ sessionId: omitted, owner: ALICE });
        expect(await stored(db, env.cmsSchema, omitted)).toEqual({ identity: "default", identity_binding: "ambient" });
        const named = randomUUID();
        await client.createSession({ sessionId: named, owner: ALICE, identityId: "x" });
        expect(await stored(db, env.cmsSchema, named)).toEqual({ identity: "x", identity_binding: "ambient" });
    });

    it("BC14-2 storage refuses a root without a valid name and pin (a lost named selection included): IDENTITY_BINDING_REQUIRED, no row, no owner", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const db = getPool();
        const S = `"${env.cmsSchema}"`;
        sealRegistry(AMBIENT("x"));
        const { catalog } = await workerProcess(env, stateDir("bc14-2"), cleanup);
        const owners = async () => Number((await db.query(`SELECT count(*) AS n FROM ${S}.session_owners`)).rows[0].n);
        for (const [label, selection] of [
            ["no selection", {}],
            ["a lost pin (name only)", { identityId: "x" }],
            ["a lost name (pin only)", { identityPin: "ambient" }],
            ["another provider's pin", { identityId: "x", identityPin: "owner-token-broker" }],
            ["an unregistered name", { identityId: "gone", identityPin: "ambient" }],
            ["a legacy pin", { identityId: "default", identityPin: "legacy:ambient" }],
            ["a custom key", { identityId: "x", identityPin: `custom:${"d".repeat(64)}` }],
            ["a malformed pin", { identityId: "x", identityPin: "Ambient" }],
        ]) {
            const sessionId = randomUUID();
            const before = await owners();
            const refused = await caught(() => catalog.createSession(sessionId, { owner: ALICE, ...selection }));
            expect(refused?.code, `${label}: ${refused?.message}`).toBe("IDENTITY_BINDING_REQUIRED");
            expect(refused?.status, label).toBe(409);
            expect(await stored(db, env.cmsSchema, sessionId), `${label}: no row`).toBeNull();
            expect(await owners(), `${label}: no owner row`).toBe(before);
        }
        // A parentless Workflow session: the same rule at its storage call.
        for (const [label, identity] of [["no identity", undefined], ["a lost pin", { identityId: "x", identityPin: null }],
            ["another provider's pin", { identityId: "x", identityPin: "owner-token-broker" }]]) {
            const sessionId = randomUUID();
            const refused = await caught(() => catalog.createWorkflowSession(sessionId, { parentSessionId: null, owner: ALICE,
                creationConfig: { workflow: { requestSha256: `bc14-${label}` } }, ...(identity !== undefined ? { identity } : {}) }));
            expect(refused?.code, `workflow ${label}: ${refused?.message}`).toBe("IDENTITY_BINDING_REQUIRED");
            expect(await stored(db, env.cmsSchema, sessionId), `workflow ${label}: no row`).toBeNull();
        }
        // Control: the exact pair stores exactly that pair, for both kinds.
        const ok = randomUUID();
        await catalog.createSession(ok, { owner: ALICE, identityId: "x", identityPin: "ambient" });
        expect(await stored(db, env.cmsSchema, ok)).toEqual({ identity: "x", identity_binding: "ambient" });
        const okWf = randomUUID();
        expect(await catalog.createWorkflowSession(okWf, { parentSessionId: null, owner: ALICE,
            creationConfig: { workflow: { requestSha256: "bc14-ok" } }, identity: { identityId: "x", identityPin: "ambient" } })).toEqual({ created: true });
        expect(await stored(db, env.cmsSchema, okWf)).toEqual({ identity: "x", identity_binding: "ambient" });
    });

    it("BC14-3 a child inherits its root's pair; a child that names another pair is refused with no row; recovery after a default change never reselects", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const db = getPool();
        sealRegistry(AMBIENT("x"));
        const dir = stateDir("bc14-3");
        const setup = await workerProcess(env, dir, cleanup);
        const root = randomUUID();
        await setup.catalog.createSession(root, { owner: ALICE, identityId: "x", identityPin: "ambient" });
        const child = randomUUID();
        await setup.catalog.createSession(child, { owner: ALICE, parentSessionId: root });
        expect(await stored(db, env.cmsSchema, child)).toEqual({ identity: "x", identity_binding: "ambient" });
        const wfChild = randomUUID();
        expect(await setup.catalog.createWorkflowSession(wfChild, { parentSessionId: root, owner: ALICE,
            creationConfig: { workflow: { requestSha256: "bc14-child" } } })).toEqual({ created: true });
        expect(await stored(db, env.cmsSchema, wfChild)).toEqual({ identity: "x", identity_binding: "ambient" });
        for (const [label, selection] of [["another name", { identityId: "default", identityPin: "ambient" }],
            ["another pin", { identityId: "x", identityPin: "owner-token-broker" }]]) {
            const other = randomUUID();
            const refused = await caught(() => setup.catalog.createSession(other, { owner: ALICE, parentSessionId: root, ...selection }));
            expect(refused, label).not.toBeNull();
            expect(String(refused?.message), label).toMatch(/IDENTITY_SESSION_IMMUTABLE|IDENTITY_BINDING_IMMUTABLE/);
            expect(await stored(db, env.cmsSchema, other), `${label}: no row`).toBeNull();
        }
        await turn(setup.manager, root, 0);
        await setup.manager.dropWarmSession(root);

        // A new process whose default is another ambient identity ("y"); "x" is still registered as it was.
        resetIdentityRegistryForTests();
        registerIdentity({ ...DEFAULT, default: false });
        registerIdentity(AMBIENT("x"));
        registerIdentity(AMBIENT("y", { default: true }));
        declareNoInteractionPolicy();
        sealIdentityRegistry();
        const later = await workerProcess(env, dir, cleanup);
        await turn(later.manager, root, 1);
        expect(later.opened).toEqual([["resume", root]]);
        expect(await later.manager.toolCallerIdentityId(root)).toBe("x");
        // The replayed Workflow claim keeps its row; nothing is reselected or rewritten.
        expect(await later.catalog.createWorkflowSession(wfChild, { parentSessionId: root, owner: ALICE,
            creationConfig: { workflow: { requestSha256: "bc14-child" } } })).toEqual({ created: false });
        for (const id of [root, child, wfChild]) expect(await stored(db, env.cmsSchema, id)).toEqual({ identity: "x", identity_binding: "ambient" });
    });
});
