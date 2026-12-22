/**
 * W6 on the real durable runtime (duroxide PostgreSQL provider) and the real PostgreSQL store (owner decision
 * STEP-KINDS-IDENTITY; item 17: a logical identity does not change which models or providers can be used): every Workflow
 * step runs under its tree's one identity, and Decision eligibility is the same for every identity.
 *
 * L1 TC12 shape under a Run-as-me (owner-bound) root: a Workflow with a script step that retries itself, a Decision and a
 *    spawned child Workflow (script, Decision and a spawned grandchild of its own). Every session row and Workflow run
 *    carries the root's identity, user and tree, private; each Decision persisted its pin and called exactly that provider
 *    incarnation. The deployment's step-kind policy is the one a worker reads from its environment.
 * L2 The same under the default identity (guard: unchanged).
 * L3 Resume after a real restart, for default, As Me and a third registered identity: a new worker over the same stores
 *    finishes the run on the persisted model and provider instance; nested owners and identities unchanged.
 * L4 A spawn whose parent Workflow was deleted is refused for good, also at the activity (one claim, no retry, no child).
 * L5 Pre-insert conflicts (Security F2): a parent changed or deleted between the spawn's read and its claim, a proposed
 *    binding that is not the stored run's, a spawn with no parent, the insert trigger as a second gate, and the
 *    post-create check: each refuses with no child session, no run, no queued work and no Duroxide start.
 * L6 The saved provider instance removed, or replaced, while no worker runs: after a real restart the Decision is refused
 *    with no call to either provider (no repin, no fallback).
 * L7 A model or provider the catalog does not have starts nothing.
 * L8 Parity: default, As Me and a third registered identity, same owner, budget and credentials, no identity model rows,
 *    run the same Workflow to the end with an explicit and an omitted (cluster default) Decision model.
 *
 * The provider rows, budget admission and ledger are the real CMS procedures (ProviderStore); only the provider's HTTP
 * endpoint is faked. Agent steps run no model here; their queued-turn checks are in workflow-simplified-turn-fence.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { useSuiteEnv, ensureTestCatalogSchema } from "../helpers/local-env.js";
import { loadModelProviderTypes } from "../../src/model-providers.ts";
import { resolveRuntimeDecisionProvider, resolveRuntimeDecisionProviderBinding } from "../../src/provider-catalog.ts";
import { createDecisionProvider } from "../../src/decision-provider.ts";
import { ProviderStore } from "../../src/provider-store.ts";
import { PgSessionCatalog } from "../../src/cms.ts";
import { registerWorkflow } from "../../src/workflow/runtime.ts";
import { saveSessionWorkflowDefinition, startSessionWorkflowDefinition } from "../../src/workflow/session-definitions.ts";
import { createWorkflow } from "../../src/workflow/service.ts";
import { workflowStepKindPolicyFromEnv } from "../../src/workflow/step-kind-policy.ts";
import { WORKFLOW_REQUEST_CAPABILITY } from "../../src/activity-routing.ts";
import { ambientProvider, registerIdentity, resetIdentityRegistryForTests } from "../../src/identity-registry.ts";
import { admittedUserRoot, registerRunAsMeIdentities } from "../helpers/run-as-me-src.js";
import { rootBinding } from "../helpers/identity-root-src.js";

const { Runtime, Client, PostgresProvider } = createRequire(import.meta.url)("duroxide");
const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 240_000;
const ALICE = { provider: "test", subject: `alice-${randomUUID()}` };
const USER_MODEL = "userprov:decide-1";
const SHARED_MODEL = "shared:decide-1";

beforeAll(async () => {
    resetIdentityRegistryForTests();
    registerRunAsMeIdentities();
    // A third registered identity: no model rows, nothing per identity but its id.
    registerIdentity({ id: "reader", label: "Reader", provider: ambientProvider() });
});
afterAll(async () => {
    resetIdentityRegistryForTests();
});

const caught = async (call) => { try { await call(); return null; } catch (error) { return error; } };
async function until(check, label, ms = 60_000) {
    const deadline = Date.now() + ms;
    let last;
    while (Date.now() < deadline) {
        last = await check();
        if (last) return last;
        await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last)}`);
}

/**
 * The Decision provider edge. The provider rows, their incarnations, budget admission (checkDecision) and the inference
 * ledger are the real CMS procedures (ProviderStore); Start pins the real incarnation (resolveRuntimeDecisionProviderBinding)
 * and each call resolves the real provider adapter (resolveRuntimeDecisionProvider + createDecisionProvider). Only the HTTP
 * endpoint is faked: one fetch per provider row, counted by provider name, answering as the Decision service does.
 */
const TYPES_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ps-w6-types-")), "model-providers.json");
fs.writeFileSync(TYPES_FILE, JSON.stringify({ providers: [{ id: "decision-type", type: "openai", baseUrl: "https://decision.example.invalid/openai/v1",
    models: [{ name: "chat-model" }], decisionModels: [{ name: "decide-1", description: "Decision" }] }] }));
const TYPES = loadModelProviderTypes(TYPES_FILE);
const ANSWER = { answers: { decision: { type: "choice", choice: "go", probabilities: { go: 0.97, stop: 0.03 } } }, usage: { input_tokens: 10, output_tokens: 1 } };

function decisionEdge() {
    const calls = { userprov: 0, shared: 0 };
    const resolved = [];
    const decisionNodesOf = (providerStore) => ({
        providerStore,
        providerFor: async (model, instanceId, updatedAt) => {
            const credential = await providerStore.getCredentialByInstanceId(instanceId);
            const provider = resolveRuntimeDecisionProvider(TYPES, credential, model, instanceId, updatedAt);
            resolved.push({ model, instanceId, found: Boolean(provider) });
            if (!provider) return null;
            return createDecisionProvider(provider, { fetch: async () => {
                calls[credential.name] += 1;
                return new Response(JSON.stringify(ANSWER), { status: 200, headers: { "content-type": "application/json" } });
            } });
        },
    });
    // spawnHost: a per-test fault hook on the host a spawn effect uses (null: the worker's own host).
    return { calls, resolved, decisionNodesOf, spawnHost: null, activities: [] };
}

async function createProviders(catalog) {
    for (const name of ["userprov", "shared"]) {
        await catalog.providers.createProvider({ name, typeId: "decision-type", class: "shared", secretRef: { apiKey: `${name}-key` } }, null, true);
    }
}

async function instanceOf(catalog, name) {
    return (await catalog.providers.sharedCredentials()).find((c) => c.name === name)?.instanceId ?? null;
}

/**
 * One worker over the shared stores: its own catalog and Workflow store (new connection pools), its own Duroxide provider
 * connection and runtime, and its own host. A restart stops the whole worker and builds a new one over the same database;
 * nothing but the provider edge's call counters survives it.
 */
async function startWorker(env, schemas, edge, starts) {
    await ensureTestCatalogSchema(schemas.cms, { store: env.store });
    const catalog = await PgSessionCatalog.create(env.store, schemas.cms);
    await catalog.initialize();
    const store = catalog.workflowStore();
    const provider = await PostgresProvider.connectWithSchema(env.store, schemas.duroxide);
    const client = new Client(provider);
    const duroxideClient = new Proxy({}, { get: (_t, name) => {
        if (name === "startOrchestrationVersioned") return async (...args) => { starts.push(args[0]); return client.startOrchestrationVersioned(...args); };
        const value = client[name];
        return typeof value === "function" ? value.bind(client) : value;
    } });
    const host = {
        catalog, store, duroxideClient, scripts: true,
        // The policy a worker reads from its environment with nothing set.
        stepKinds: workflowStepKindPolicyFromEnv({}),
        checkAgentModel: async () => null,
        decisionCapability: async () => ({ available: true, defaultModel: SHARED_MODEL, models: [SHARED_MODEL, USER_MODEL], reason: null }),
        resolveDecisionProviderBindings: async (models) => {
            const credentials = await catalog.providers.sharedCredentials();
            return Object.fromEntries(models.map((m) => [m, resolveRuntimeDecisionProviderBinding(TYPES, credentials, m)]));
        },
    };
    const runtime = new Runtime(provider, { orchestrationConcurrency: 8, workerConcurrency: 8, dispatcherPollIntervalMs: 20,
        workerTagFilter: { defaultAnd: [WORKFLOW_REQUEST_CAPABILITY] }, logLevel: "error" });
    // Observation only: each activity's answer (a result, or the error that makes Duroxide retry it) is recorded as returned.
    const observed = { registerOrchestrationVersioned: (...args) => runtime.registerOrchestrationVersioned(...args),
        registerActivity: (name, fn) => runtime.registerActivity(name, async (ctx, input) => {
            try { const value = await fn(ctx, input); edge.activities.push({ name, input, value }); return value; }
            catch (error) { edge.activities.push({ name, input, error }); throw error; }
        }) };
    registerWorkflow(observed, {
        store, catalog, enabled: () => true, stepKinds: () => host.stepKinds,
        resolveToolBinding: async () => null,
        openToolExecutor: async () => ({ call: async () => { throw new Error("no tools"); }, close: async () => {} }),
        authorizeParentNotification: async () => true, notifyParent: async () => ({ delivered: true }),
        deleteSession: async (id) => { await catalog.softDeleteSession(id); },
        wakeBackstopMs: 200, spawnChildHost: () => edge.spawnHost?.(host) ?? host, decisionNodes: edge.decisionNodesOf(catalog.providers),
    });
    await runtime.start();
    return { catalog, store, host, stop: async () => { await runtime.shutdown(100); await catalog.close(); } };
}

async function harness(env) {
    const tag = randomUUID().slice(0, 8);
    const schemas = { duroxide: `duroxide_w6_${tag}`, cms: `cms_w6_${tag}` };
    const pool = new pg.Pool({ connectionString: env.store, max: 3 });
    const edge = decisionEdge();
    const starts = [];
    let worker = await startWorker(env, schemas, edge, starts);
    await createProviders(worker.catalog);
    let workers = 1;
    const q = async (sql, params = []) => (await pool.query(sql.replaceAll("SCHEMA", `"${schemas.cms}"`), params)).rows;
    let stopped = false;
    return {
        get catalog() { return worker.catalog; }, get store() { return worker.store; }, get host() { return worker.host; },
        get workers() { return workers; },
        providers: edge, starts, q, adminProviders: new ProviderStore(pool, schemas.cms),
        /** Stop this worker; `between` runs with no worker up; then a new worker starts over the same database. */
        restartWorker: async (between = async () => {}) => {
            await worker.stop();
            stopped = true;
            await between();
            worker = await startWorker(env, schemas, edge, starts);
            stopped = false;
            workers += 1;
        },
        waitRun: (runId, statuses = ["completed", "failed", "cancelled"], ms) =>
            until(async () => { const run = await worker.store.readRun(runId); return run && statuses.includes(run.status) ? run : null; }, `run ${runId}`, ms),
        stop: async () => {
            if (!stopped) await worker.stop();
            await pool.query(`DROP SCHEMA IF EXISTS "${schemas.duroxide}" CASCADE`);
            await pool.query(`DROP SCHEMA IF EXISTS "${schemas.cms}" CASCADE`);
            await pool.end();
        },
    };
}

const decisionState = (id, next) => `  ${id}:
    type: decision
    input: { item: "probe" }
    question: { type: choice, instructions: Go or stop?, criteria: { go: continue, stop: halt } }
    timeoutSeconds: 30
    transition: { next: { go: ${next}, stop: failed, failure: failed } }`;

const GRANDCHILD_YAML = `apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: w6-grandchild, version: "1.0.0" }
initial: report
states:
  report:
    type: script
    timeoutSeconds: 60
    outcomes: [ok]
    source: |
      await setResult("ok", { grandchild: true });
    transition: { next: { ok: done } }
  done: { type: terminal, outcome: succeeded }
`;

const childYaml = (model) => `apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: w6-child, version: "1.0.0" }
initial: report
states:
  report:
    type: script
    timeoutSeconds: 60
    outcomes: [ok]
    source: |
      await setResult("ok", { child: true });
    transition: { next: { ok: route } }
${decisionState("route", "spawn_grandchild")}
  spawn_grandchild:
    type: spawn
    definition: w6-grandchild
    transition: { next: { started: wait_grandchild, failure: failed } }
  wait_grandchild:
    type: messaging
    mode: receive
    contract: WorkflowEnded@1
    from: "\${states.spawn_grandchild.output.workflowId}"
    wait: { seconds: 60 }
    transition: { next: { received: done, elapsed: failed, failure: failed } }
  done: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed, output: "\${runtime.error}" }
`;

const parentYaml = (model, { pauseSeconds = 0 } = {}) => `apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: w6-parent, version: "1.0.0" }
limits: { maxNodeExecutions: 40, timeoutSeconds: 600 }
initial: retry_probe
states:
  retry_probe:
    type: script
    timeoutSeconds: 60
    maxVisits: 3
    input: { visits: "\${states.retry_probe.output.visits ?? 0}" }
    outcomes: [again, ok]
    source: |
      const visits = (context.input?.visits ?? 0) + 1;
      await setResult(visits < 2 ? "again" : "ok", { visits });
    transition: { next: { again: retry_probe, ok: spawn_child, exhausted: failed, failure: failed } }
  spawn_child:
    type: spawn
    definition: w6-child
${model ? `    agentModels: { route: { model: "${model}" } }\n` : ""}
    transition: { next: { started: ${pauseSeconds ? "pause" : "route"}, failure: failed } }
${pauseSeconds ? `  pause:
    type: wait
    seconds: ${pauseSeconds}
    transition: { next: { elapsed: route } }
` : ""}${decisionState("route", "wait_child")}
  wait_child:
    type: messaging
    mode: receive
    contract: WorkflowEnded@1
    from: "\${states.spawn_child.output.workflowId}"
    wait: { seconds: 120 }
    transition: { next: { received: done, elapsed: failed, failure: failed } }
  done: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed, output: "\${runtime.error}" }
`;

/** A root of `identity` (user: owner-bound, ALICE) with the three definitions saved under it. */
async function rootWithDefinitions(h, identity, model, opts) {
    const root = randomUUID();
    await h.catalog.createSession(root, identity === "user" ? admittedUserRoot(root, { owner: ALICE }) : { owner: ALICE, ...rootBinding(identity) });
    for (const [name, yaml] of [["w6-grandchild", GRANDCHILD_YAML], ["w6-child", childYaml(model)], ["w6-parent", parentYaml(model, opts)]]) {
        const saved = await saveSessionWorkflowDefinition(h.host, { ownerSessionId: root, name, yaml, expected: null,
            actor: { kind: "session", sessionId: root }, operationId: `save-${name}`, by: "session" });
        expect(saved.receipt.valid, JSON.stringify(saved.receipt.diagnostics)).toBe(true);
    }
    return root;
}

async function startParent(h, root, model, operationId = "start-1") {
    return startSessionWorkflowDefinition(h.host, { ownerSessionId: root, definition: { name: "w6-parent" }, inputs: {},
        ...(model ? { agentModels: { route: { model } } } : {}), actor: { kind: "system", name: "w6-test" }, operationId, owner: ALICE });
}

/** An observed activity's input (Duroxide passes it as JSON text). */
const inputOf = (activity) => (typeof activity.input === "string" ? JSON.parse(activity.input) : activity.input) ?? {};

/** A run's persisted Decision pins (the run row stores them as JSON text). */
async function pinsOf(h, runId) {
    const text = (await h.store.readRun(runId))?.decisionProviderBindings;
    return text ? JSON.parse(text) : null;
}

/** The actual owner of each session, from the catalog's owner rows. */
async function ownersOf(h, ids) {
    const rows = await h.q(`SELECT so.session_id, u.provider, u.subject FROM SCHEMA.session_owners so JOIN SCHEMA.users u USING (user_id)
        WHERE so.session_id = ANY($1::text[])`, [ids]);
    return Object.fromEntries(rows.map((r) => [r.session_id, { provider: r.provider, subject: r.subject }]));
}

/** Every session row of the tree under `root`, and every Workflow run of those sessions. */
async function treeOf(h, root) {
    const sessions = await h.q(`WITH RECURSIVE t AS (SELECT session_id FROM SCHEMA.sessions WHERE session_id = $1
        UNION ALL SELECT s.session_id FROM SCHEMA.sessions s JOIN t ON s.parent_session_id = t.session_id)
        SELECT s.session_id, s.session_kind, s.identity, s.identity_binding, s.identity_provider, s.identity_subject,
               COALESCE(s.root_session_id, s.session_id) AS root, s.visibility FROM SCHEMA.sessions s JOIN t USING (session_id)`, [root]);
    const runs = await h.q(`SELECT run_id, workflow_session_id, identity, identity_provider, identity_subject, status
        FROM SCHEMA.workflow_runs WHERE workflow_session_id = ANY($1::text[])`, [sessions.map((s) => s.session_id)]);
    return { sessions, runs };
}

describe("W6: every Workflow step runs under its tree's one identity", () => {
    it("L1 TC12 under Run as me: script retry, Decision and nested spawns all run, all rows bound to the root's identity, each Decision on its pinned provider instance", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        try {
            const root = await rootWithDefinitions(h, "user", USER_MODEL);
            const started = await startParent(h, root, USER_MODEL);
            const end = await h.waitRun(started.runId, undefined, 120_000);
            expect(end.status, JSON.stringify(end.terminalOutput ?? end.terminalError)).toBe("completed");
            const { sessions, runs } = await treeOf(h, root);
            expect(sessions.filter((s) => s.session_kind === "workflow").length).toBe(3);
            for (const s of sessions) {
                expect({ id: s.identity, pin: s.identity_binding, p: s.identity_provider, sub: s.identity_subject, root: s.root, vis: s.visibility }, s.session_id)
                    .toEqual({ id: "user", pin: "owner-token-broker", p: ALICE.provider, sub: ALICE.subject, root, vis: "private" });
            }
            expect(runs.length).toBe(3);
            for (const r of runs) {
                expect({ id: r.identity, p: r.identity_provider, sub: r.identity_subject, status: r.status }, r.run_id)
                    .toEqual({ id: "user", p: ALICE.provider, sub: ALICE.subject, status: "completed" });
            }
            expect(h.providers.calls).toEqual({ userprov: 2, shared: 0 });
            const instance = await instanceOf(h.catalog, "userprov");
            // The parent's and the child's runs each persisted their Decision pin: the bound model on the bound incarnation.
            const pins = (await Promise.all(runs.map((r) => pinsOf(h, r.run_id)))).filter(Boolean);
            expect(pins.flatMap((p) => Object.values(p))).toEqual([1, 2].map(() =>
                ({ modelQualified: USER_MODEL, providerName: "userprov", providerInstanceId: instance, providerTypeId: "decision-type" })));
            expect(h.providers.resolved.every((x) => x.instanceId === instance && x.found)).toBe(true);
        } finally { await h.stop(); }
    });

    it("L2 the same tree under the default identity runs unchanged", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        try {
            const root = await rootWithDefinitions(h, "default", SHARED_MODEL);
            const started = await startParent(h, root, SHARED_MODEL);
            const end = await h.waitRun(started.runId, undefined, 120_000);
            expect(end.status, JSON.stringify(end.terminalOutput ?? end.terminalError)).toBe("completed");
            const { sessions, runs } = await treeOf(h, root);
            for (const s of sessions) expect([s.identity_binding, s.identity_provider], s.session_id).toEqual(["ambient", null]);
            expect(runs.every((r) => r.status === "completed")).toBe(true);
            expect(h.providers.calls).toEqual({ userprov: 0, shared: 2 });
        } finally { await h.stop(); }
    });

    for (const [identity, model, name] of [["user", USER_MODEL, "userprov"], ["default", SHARED_MODEL, "shared"], ["reader", USER_MODEL, "userprov"]]) {
        it(`L3 resume (${identity}): a new worker over the same stores finishes the run with the pinned model and provider instance; every nested session keeps its owner and identity`, { timeout: TIMEOUT }, async () => {
            const h = await harness(getEnv());
            try {
                const root = await rootWithDefinitions(h, identity, model, { pauseSeconds: 15 });
                const started = await startParent(h, root, model);
                const instance = await instanceOf(h.catalog, name);
                // The persisted pin, read back from the run row: the model and the exact provider incarnation Start admitted.
                expect((await pinsOf(h, started.runId))?.route)
                    .toEqual({ modelQualified: model, providerName: name, providerInstanceId: instance, providerTypeId: "decision-type" });
                // The child and grandchild end while the parent waits: the parent's Decision is the only one left.
                await until(async () => {
                    const { runs } = await treeOf(h, root);
                    const others = runs.filter((r) => r.workflow_session_id !== started.workflowId);
                    return others.length === 2 && others.every((r) => r.status === "completed");
                }, "the child and the grandchild ended", 90_000);
                const before = { ...h.providers.calls };
                expect(before).toEqual({ userprov: name === "userprov" ? 1 : 0, shared: name === "shared" ? 1 : 0 });
                expect((await h.store.readRun(started.runId)).status).toBe("running");
                await h.restartWorker();
                expect(h.workers).toBe(2);
                const end = await h.waitRun(started.runId, undefined, 120_000);
                expect(end.status, JSON.stringify(end.terminalOutput ?? end.terminalError)).toBe("completed");
                expect(h.providers.calls).toEqual({ ...before, [name]: before[name] + 1 });
                // The new worker resolved the pinned incarnation for the parent's Decision, and no other.
                expect(h.providers.resolved.at(-1)).toEqual({ model, instanceId: instance, found: true });
                expect(h.providers.resolved.every((r) => r.model === model && r.instanceId === instance)).toBe(true);
                const { sessions, runs } = await treeOf(h, root);
                expect(sessions.length).toBe(4);
                const owners = await ownersOf(h, sessions.map((s) => s.session_id));
                const rootRow = sessions.find((s) => s.session_id === root);
                expect(rootRow.identity).toBe(identity);
                const tuple = (s) => [s.identity, s.identity_binding, s.identity_provider, s.identity_subject];
                for (const s of sessions) {
                    expect({ owner: owners[s.session_id] ?? null, root: s.root }, s.session_id).toEqual({ owner: ALICE, root });
                    expect(tuple(s), s.session_id).toEqual(identity === "user" ? ["user", "owner-token-broker", ALICE.provider, ALICE.subject] : tuple(rootRow));
                }
                expect(runs.length).toBe(3);
                for (const r of runs) {
                    expect([r.identity, r.identity_provider, r.identity_subject, r.status], r.run_id).toEqual(identity === "user"
                        ? ["user", ALICE.provider, ALICE.subject, "completed"] : [rootRow.identity, null, null, "completed"]);
                }
            } finally { await h.stop(); }
        });
    }
    it("L4 + L5 a spawn's claim refuses a deleted, changed or mismatched parent, and a spawn with no parent: no child, no run, no queued work, no start", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        try {
            const root = await rootWithDefinitions(h, "user", USER_MODEL, { pauseSeconds: 60 });
            const started = await startParent(h, root, USER_MODEL);
            const parent = started.workflowId;
            await until(async () => (await h.q(`SELECT 1 FROM SCHEMA.workflow_node_executions WHERE run_id = $1 AND node_id = 'pause'`, [started.runId])).length > 0,
                "the parent reached its pause", 60_000);
            const identity = await h.catalog.getSessionIdentity(parent);
            expect(identity.binding, "the owner-bound parent carries its built-in pin").toBe("owner-token-broker");
            const binding = { runId: started.runId, identity: "user", identityMode: "user", identityProvider: ALICE.provider, identitySubject: ALICE.subject,
                identityBinding: identity.binding, rootSessionId: identity.rootSessionId ?? parent, owner: { provider: ALICE.provider, subject: ALICE.subject } };
            const counts = async () => ({
                sessions: Number((await h.q(`SELECT count(*) AS n FROM SCHEMA.sessions`))[0].n),
                runs: Number((await h.q(`SELECT count(*) AS n FROM SCHEMA.workflow_runs`))[0].n),
                outbox: Number((await h.q(`SELECT count(*) AS n FROM SCHEMA.workflow_outbox`))[0].n),
                starts: h.starts.length,
            });
            const spawnCreate = (catalog, request = {}) => createWorkflow({ ...h.host, catalog }, {
                workflowSessionId: randomUUID(), parentSessionId: parent, yaml: GRANDCHILD_YAML, actor: { kind: "system", name: "w6-test" },
                operationId: `spawn:${randomUUID()}`, publish: true, start: { inputs: {} }, spawn: { nodeExecutionId: randomUUID() },
                spawnBinding: binding, owner: ALICE, ...request });
            // A hook between the spawn's read and its claim (before the parent lock is taken): `before` runs on another
            // connection, then the real claim runs. The hook never waits while the claim holds the parent lock.
            const raced = (before) => new Proxy(h.catalog, { get: (target, name) => name === "createWorkflowSession"
                ? async (...args) => { await before(); return target.createWorkflowSession(...args); }
                : (typeof target[name] === "function" ? target[name].bind(target) : target[name]) });
            const otherUser = randomUUID();
            await h.q(`INSERT INTO SCHEMA.users (provider, subject) VALUES ('test', $1)`, [otherUser]);
            const moveOwner = (sessionId, subject) => h.q(`UPDATE SCHEMA.session_owners SET user_id = (SELECT user_id FROM SCHEMA.users
                WHERE provider = 'test' AND subject = $1) WHERE session_id = $2`, [subject, sessionId]);
            // An owner-bound parent's owner cannot change at all: the catalog's guard refuses it before any spawn sees it.
            expect((await caught(() => moveOwner(parent, otherUser)))?.message).toMatch(/IDENTITY_SESSION_IMMUTABLE/);
            // A default-identity parent's owner can change: that is the forced conflict between the spawn's read and its claim.
            const defaultRoot = await rootWithDefinitions(h, "default", SHARED_MODEL, { pauseSeconds: 60 });
            const defaultStarted = await startParent(h, defaultRoot, SHARED_MODEL, "start-default");
            await until(async () => (await h.q(`SELECT 1 FROM SCHEMA.workflow_node_executions WHERE run_id = $1 AND node_id = 'pause'`, [defaultStarted.runId])).length > 0,
                "the default parent reached its pause", 60_000);
            const defaultParent = defaultStarted.workflowId;
            const [dRun] = await h.q(`SELECT identity, identity_provider, identity_subject FROM SCHEMA.workflow_runs WHERE run_id = $1`, [defaultStarted.runId]);
            const dIdentity = await h.catalog.getSessionIdentity(defaultParent);
            const [dOwner] = await h.q(`SELECT u.provider, u.subject FROM SCHEMA.session_owners so JOIN SCHEMA.users u USING (user_id) WHERE so.session_id = $1`, [defaultParent]);
            expect(dOwner, "the default parent has an owner the claim compares").toEqual({ provider: ALICE.provider, subject: ALICE.subject });
            const defaultBinding = { runId: defaultStarted.runId, identity: dRun.identity, identityMode: dIdentity.mode, identityProvider: dRun.identity_provider,
                identitySubject: dRun.identity_subject, identityBinding: dIdentity.binding, rootSessionId: dIdentity.rootSessionId ?? defaultParent, owner: dOwner };
            const cases = [
                ["(a) the default parent's owner changed between the read and the claim", raced(() => moveOwner(defaultParent, otherUser)),
                    { parentSessionId: defaultParent, spawnBinding: defaultBinding }, "IDENTITY_STEP_MISMATCH", () => moveOwner(defaultParent, ALICE.subject)],
                ["(c) a proposed binding that is not the stored run's", h.catalog, { spawnBinding: { ...binding, identitySubject: "someone-else" } }, "IDENTITY_STEP_MISMATCH"],
                ["(c) a proposed run that is not the parent's", h.catalog, { spawnBinding: { ...binding, runId: "run-of-another" } }, "IDENTITY_STEP_MISMATCH"],
                // 3a-1: the same name with another provider pin (the default's ambient key) is not the parent's binding.
                ["(c) a proposed pin that is not the parent's", h.catalog, { spawnBinding: { ...binding, identityBinding: "ambient" } }, "IDENTITY_STEP_MISMATCH"],
                ["(c) a proposed binding with no pin", h.catalog, { spawnBinding: { ...binding, identityBinding: null } }, "IDENTITY_STEP_MISMATCH"],
                ["(d) a spawn with no parent", h.catalog, { parentSessionId: null }, "INVALID_REQUEST"],
            ];
            for (const [label, catalog, request, code, undo] of cases) {
                const before = await counts();
                const error = await caught(() => spawnCreate(catalog, request));
                expect(error?.code, `${label}: ${error?.message}`).toBe(code);
                expect(await counts(), `${label}: nothing was created, queued or started`).toEqual(before);
                await undo?.();
            }
            // (e) The insert trigger is the second gate: a claim with no pre-check under a deleted parent creates nothing.
            const deleteParent = () => h.q(`UPDATE SCHEMA.sessions SET deleted_at = now() WHERE session_id = $1`, [parent]);
            const restoreParent = () => h.q(`UPDATE SCHEMA.sessions SET deleted_at = NULL WHERE session_id = $1`, [parent]);
            try {
                await deleteParent();
                const beforeTrigger = await counts();
                const triggerRefusal = await caught(() => h.q(`SELECT SCHEMA.cms_create_workflow_session($1, $2, '{}'::jsonb)`, [randomUUID(), parent]));
                expect(triggerRefusal?.code, triggerRefusal?.message).toBe("P0001");
                expect(triggerRefusal?.message).toBe("PARENT_DELETED: cannot create a session under a deleted parent");
                expect(await counts()).toEqual(beforeTrigger);

                const beforeAdmission = await counts();
                let claimCalls = 0;
                const admission = await caught(() => spawnCreate(raced(() => { claimCalls++; })));
                expect(admission?.constructor?.name).toBe("WorkflowStoreError");
                expect(admission).toMatchObject({ code: "WORKFLOW_STEP_KIND_NOT_ALLOWED",
                    details: { kind: "script", states: ["report"], setting: "the identity's policy.features.workflows" } });
                expect(claimCalls, "an already-deleted parent is refused before the claim").toBe(0);
                expect(await counts()).toEqual(beforeAdmission);

                // (b) and L4: admission sees the live parent; the real claim sees its committed deletion.
                await restoreParent();
                expect(await h.catalog.getSessionIdentity(parent)).toEqual(identity);
                const beforeClaim = await counts();
                const deleted = await caught(() => spawnCreate(raced(async () => { claimCalls++; await deleteParent(); })));
                expect(claimCalls, "the parent was deleted at the claim boundary exactly once").toBe(1);
                expect(deleted?.code, deleted?.message).toBe("PARENT_DELETED");
                expect(deleted?.constructor?.name).toBe("WorkflowStoreError");
                expect(await counts()).toEqual(beforeClaim);
            } finally {
                await restoreParent();
            }
            // (f0) A row with the child's id already there under another parent is never used (the claim's own existing-row
            // rule; this does not reach the post-create check, see L5 (f) below).
            const squat = randomUUID();
            await h.catalog.createWorkflowSession(squat, { parentSessionId: root, owner: ALICE, creationConfig: { workflow: { requestSha256: "squat" } } });
            const beforePost = await counts();
            const post = await caught(() => spawnCreate(h.catalog, { workflowSessionId: squat }));
            expect(post?.code, post?.message).toMatch(/^(IDENTITY_STEP_MISMATCH|SESSION_EXISTS)$/);
            expect(await counts()).toEqual(beforePost);
            // (g) A spawn that names no binding gets the one its visit's run recorded: a visit of another Workflow's run
            // (here the default tree's) under this parent is refused before any claim; nothing is created.
            const [foreignVisit] = await h.q(`SELECT node_execution_id FROM SCHEMA.workflow_node_executions WHERE run_id = $1 AND node_id = 'pause'`, [defaultStarted.runId]);
            const beforeForeign = await counts();
            const foreign = await caught(() => startSessionWorkflowDefinition(h.host, { ownerSessionId: root, parentSessionId: parent,
                spawn: { nodeExecutionId: foreignVisit.node_execution_id }, definition: { name: "w6-grandchild" }, inputs: {},
                actor: { kind: "system", name: "workflow-spawn" }, operationId: foreignVisit.node_execution_id, owner: ALICE }));
            expect(foreign?.code, foreign?.message).toBe("IDENTITY_STEP_MISMATCH");
            expect(await counts()).toEqual(beforeForeign);
        } finally { await h.stop(); }
    });

    it("L5 (f) the post-create check: a child row the insert stored under another parent than the claim's is refused, and nothing of it stays", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        try {
            const root = await rootWithDefinitions(h, "user", USER_MODEL, { pauseSeconds: 60 });
            const started = await startParent(h, root, USER_MODEL);
            const parent = started.workflowId;
            await until(async () => (await h.q(`SELECT 1 FROM SCHEMA.workflow_node_executions WHERE run_id = $1 AND node_id = 'pause'`, [started.runId])).length > 0,
                "the parent reached its pause", 60_000);
            const identity = await h.catalog.getSessionIdentity(parent);
            expect(identity.binding, "the owner-bound parent carries its built-in pin").toBe("owner-token-broker");
            const binding = { runId: started.runId, identity: "user", identityMode: "user", identityProvider: ALICE.provider, identitySubject: ALICE.subject,
                identityBinding: identity.binding, rootSessionId: identity.rootSessionId ?? parent, owner: { provider: ALICE.provider, subject: ALICE.subject } };
            const child = randomUUID();
            // The fault, in the database: a BEFORE INSERT trigger that runs after the catalog's own (trigger names fire in
            // order) stores this one child row under the root instead of the parent the claim locked and checked.
            await h.q(`CREATE FUNCTION SCHEMA.w6_fault_reparent() RETURNS trigger AS $f$ BEGIN
                IF NEW.session_id = '${child}' THEN NEW.parent_session_id := '${root}'; END IF; RETURN NEW; END $f$ LANGUAGE plpgsql`);
            await h.q(`CREATE TRIGGER zz_w6_fault_reparent BEFORE INSERT ON SCHEMA.sessions FOR EACH ROW EXECUTE FUNCTION SCHEMA.w6_fault_reparent()`);
            const counts = async () => ({
                sessions: Number((await h.q(`SELECT count(*) AS n FROM SCHEMA.sessions`))[0].n),
                owners: Number((await h.q(`SELECT count(*) AS n FROM SCHEMA.session_owners`))[0].n),
                definitions: Number((await h.q(`SELECT count(*) AS n FROM SCHEMA.workflow_definitions`))[0].n),
                runs: Number((await h.q(`SELECT count(*) AS n FROM SCHEMA.workflow_runs`))[0].n),
                outbox: Number((await h.q(`SELECT count(*) AS n FROM SCHEMA.workflow_outbox`))[0].n),
                starts: h.starts.length,
            });
            try {
                const before = await counts();
                const refused = await caught(() => createWorkflow(h.host, { workflowSessionId: child, parentSessionId: parent, yaml: GRANDCHILD_YAML,
                    actor: { kind: "system", name: "w6-test" }, operationId: `spawn:${randomUUID()}`, publish: true, start: { inputs: {} },
                    spawn: { nodeExecutionId: randomUUID() }, spawnBinding: binding, owner: ALICE }));
                expect(refused?.code, refused?.message).toBe("IDENTITY_STEP_MISMATCH");
                expect(await counts(), "no session row, owner, definition, run, queued work or start").toEqual(before);
                expect(await h.q(`SELECT 1 FROM SCHEMA.sessions WHERE session_id = $1`, [child])).toEqual([]);
            } finally {
                await h.q(`DROP TRIGGER zz_w6_fault_reparent ON SCHEMA.sessions`);
                await h.q(`DROP FUNCTION SCHEMA.w6_fault_reparent()`);
            }
        } finally { await h.stop(); }
    });

    it("L4 at the activity: the parent deleted between the spawn effect's reads and its claim refuses the spawn for good: one claim, no retry, no child", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        try {
            const root = await rootWithDefinitions(h, "user", USER_MODEL);
            const late = `apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: w6-late, version: "1.0.0" }
initial: settle
states:
  settle:
    type: wait
    seconds: 2
    transition: { next: { elapsed: spawn_late } }
  spawn_late:
    type: spawn
    definition: w6-grandchild
    transition: { next: { started: done, failure: failed } }
  done: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed, output: "\${runtime.error}" }
`;
            const saved = await saveSessionWorkflowDefinition(h.host, { ownerSessionId: root, name: "w6-late", yaml: late, expected: null,
                actor: { kind: "session", sessionId: root }, operationId: "save-w6-late", by: "session" });
            expect(saved.receipt.valid, JSON.stringify(saved.receipt.diagnostics)).toBe(true);
            const started = await startSessionWorkflowDefinition(h.host, { ownerSessionId: root, definition: { name: "w6-late" }, inputs: {},
                actor: { kind: "system", name: "w6-test" }, operationId: "start-late", owner: ALICE });
            const parent = started.workflowId;
            const sessionsBefore = Number((await h.q(`SELECT count(*) AS n FROM SCHEMA.sessions`))[0].n);
            const startsBefore = h.starts.length;
            // The fault: the spawn effect has read the parent (identity, owner, binding); right before its claim the parent
            // is deleted on another connection. The real claim then runs under the parent's lock.
            let claims = 0;
            h.providers.spawnHost = (host) => ({ ...host, catalog: new Proxy(host.catalog, { get: (target, name) => name === "createWorkflowSession"
                ? async (...args) => { claims += 1; await h.q(`UPDATE SCHEMA.sessions SET deleted_at = now() WHERE session_id = $1`, [parent]); return target.createWorkflowSession(...args); }
                : (typeof target[name] === "function" ? target[name].bind(target) : target[name]) }) });
            try {
                // The spawn activity answered once, with a terminal result (not an error Duroxide retries).
                const answered = await until(async () => {
                    const mine = h.providers.activities.filter((a) => a.name.includes("spawnChild") && inputOf(a).runId === started.runId);
                    return mine.length ? mine : null;
                }, "the spawn activity answered", 60_000);
                const end = await h.waitRun(started.runId, undefined, 60_000);
                await new Promise((r) => setTimeout(r, 1_500));
                const mine = h.providers.activities.filter((a) => a.name.includes("spawnChild") && inputOf(a).runId === started.runId);
                expect(mine.length, JSON.stringify(answered)).toBe(1);
                expect(mine[0].error).toBeUndefined();
                expect(mine[0].value?.kind).toBe("result");
                expect(mine[0].value.result.outcome).toBe("unavailable");
                expect(mine[0].value.result.resultKind).toBe("runtime_error");
                // The claim's parent refusal (PARENT_DELETED under the parent's lock), mapped to a terminal "unavailable".
                expect(JSON.parse(mine[0].value.result.valueText).message).toBe(`The parent session ${parent.slice(0, 8)} was deleted; no session is created under it.`);
                expect(claims, "the claim ran once: no retry").toBe(1);
                // The deleted Workflow's run then ends as its session's deletion ends it (the controller cancels it).
                expect(end.status).toBe("cancelled");
                expect(Number((await h.q(`SELECT count(*) AS n FROM SCHEMA.sessions`))[0].n)).toBe(sessionsBefore);
                expect(h.starts.length).toBe(startsBefore);
            } finally {
                h.providers.spawnHost = null;
            }
        } finally { await h.stop(); }
    });

    it("L7 at Start, for every identity: a model whose provider or model name the provider catalog does not have starts nothing, with no call", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        const unknownProvider = "ghost:decide-1";
        const unknownModel = "userprov:no-such-model";
        // Both are offered by the capability list here, so the refusal is the real pin resolver's (resolveRuntimeDecisionProviderBinding).
        const capability = h.host.decisionCapability;
        h.host.decisionCapability = async () => ({ ...(await capability()), models: [SHARED_MODEL, USER_MODEL, unknownProvider, unknownModel] });
        try {
            for (const [identity, model] of ["default", "user", "reader"].flatMap((id) => [[id, unknownProvider], [id, unknownModel]])) {
                const root = await rootWithDefinitions(h, identity, model);
                const sessionsBefore = Number((await h.q(`SELECT count(*) AS n FROM SCHEMA.sessions`))[0].n);
                const refused = await caught(() => startParent(h, root, model, `start-${model}`));
                expect(refused?.code, `${identity} ${model}: ${refused?.message}`).toBe("WORKFLOW_DECISION_MODEL_UNAVAILABLE");
                expect(refused.message).toMatch(/could not be pinned/);
                expect(Number((await h.q(`SELECT count(*) AS n FROM SCHEMA.sessions`))[0].n)).toBe(sessionsBefore);
            }
            expect(h.providers.calls).toEqual({ userprov: 0, shared: 0 });
            expect(h.providers.resolved).toEqual([]);
        } finally {
            h.host.decisionCapability = capability;
            await h.stop();
        }
    });

    it("L8 parity: default, As Me and a third registered identity, same owner, budget and credentials and no identity model rows, run the same Workflow with an explicit and an omitted Decision model", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        try {
            const instance = { userprov: await instanceOf(h.catalog, "userprov"), shared: await instanceOf(h.catalog, "shared") };
            const outcomes = {};
            for (const identity of ["default", "user", "reader"]) {
                // Explicit: the other identity's "usual" model on purpose; omitted: the cluster default (SHARED_MODEL here).
                for (const [label, model, name] of [["explicit", USER_MODEL, "userprov"], ["omitted", null, "shared"]]) {
                    const before = { ...h.providers.calls };
                    const root = await rootWithDefinitions(h, identity, model);
                    const started = await startParent(h, root, model, `start-${identity}-${label}`);
                    const end = await h.waitRun(started.runId, undefined, 120_000);
                    expect(end.status, `${identity} ${label}: ${JSON.stringify(end.terminalOutput ?? end.terminalError)}`).toBe("completed");
                    expect((await pinsOf(h, started.runId))?.route, `${identity} ${label}`).toEqual({
                        modelQualified: model ?? SHARED_MODEL, providerName: name, providerInstanceId: instance[name], providerTypeId: "decision-type" });
                    // The parent's and the child's Decisions: two calls on that provider, none on the other.
                    expect(h.providers.calls, `${identity} ${label}`).toEqual({ ...before, [name]: before[name] + 2 });
                    const { runs } = await treeOf(h, root);
                    outcomes[`${identity}/${label}`] = runs.map((r) => r.status).sort();
                }
            }
            expect(new Set(Object.values(outcomes).map((o) => JSON.stringify(o)))).toEqual(new Set([JSON.stringify(["completed", "completed", "completed"])]));
        } finally { await h.stop(); }
    });

    // L6 on a real restart (the worker stopped, the change made with no worker up, a new worker over the same stores):
    // the parent's Decision is pinned to a provider instance that is gone; it is refused with zero further calls to either
    // provider, and never repinned to the new incarnation or to another provider. Simulated redelivery is unit U3.
    for (const [label, change, refusal] of [
        // The store's admission finds no provider row with the pinned incarnation: it refuses before any provider is resolved.
        ["the pinned provider instance removed", async (h) => { await h.adminProviders.deleteProvider("userprov", null, true); },
            /No paying shared provider serves this Workflow Decision model/],
        ["the pinned provider incarnation replaced (deleted and created again under the same name)", async (h) => {
            await h.adminProviders.deleteProvider("userprov", null, true);
            await h.adminProviders.createProvider({ name: "userprov", typeId: "decision-type", class: "shared", secretRef: { apiKey: "userprov-key-2" } }, null, true);
        }, /No paying shared provider serves this Workflow Decision model/],
    ]) {
        it(`L6 ${label} while no worker runs: after a real restart the persisted pin is rechecked and the Decision is refused with no call to either provider`, { timeout: TIMEOUT }, async () => {
            const h = await harness(getEnv());
            try {
                const root = await rootWithDefinitions(h, "user", USER_MODEL, { pauseSeconds: 15 });
                const started = await startParent(h, root, USER_MODEL);
                const pinned = (await pinsOf(h, started.runId))?.route;
                expect(pinned).toEqual({ modelQualified: USER_MODEL, providerName: "userprov", providerInstanceId: await instanceOf(h.catalog, "userprov"),
                    providerTypeId: "decision-type" });
                await until(async () => {
                    const { runs } = await treeOf(h, root);
                    const others = runs.filter((r) => r.workflow_session_id !== started.workflowId);
                    return others.length === 2 && others.every((r) => r.status === "completed");
                }, "the child and the grandchild ended", 90_000);
                const before = { ...h.providers.calls };
                const resolvedBefore = h.providers.resolved.length;
                expect(before).toEqual({ userprov: 1, shared: 0 });
                await h.restartWorker(() => change(h));
                const end = await h.waitRun(started.runId, undefined, 120_000);
                expect(end.status).toBe("failed");
                const route = await h.q(`SELECT outcome, COALESCE(error, output) AS value_text FROM SCHEMA.workflow_node_executions WHERE run_id = $1 AND node_id = 'route'`, [started.runId]);
                expect(route[0]?.outcome, JSON.stringify(route)).toBe("unavailable");
                expect(String(route[0]?.value_text)).toMatch(refusal);
                expect(h.providers.calls, "no further call to either provider").toEqual(before);
                // Refused before a provider is resolved: no adapter is built for the parent's Decision.
                expect(h.providers.resolved.slice(resolvedBefore)).toEqual([]);
                // The pin is unchanged: nothing was repinned.
                expect((await pinsOf(h, started.runId))?.route).toEqual(pinned);
            } finally { await h.stop(); }
        });
    }
});
