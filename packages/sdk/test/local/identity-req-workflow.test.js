/**
 * Requirement row 13 (Run as me, local proof): a Workflow run keeps one identity binding across every step kind.
 *
 * On the real durable runtime (duroxide PostgreSQL provider) and the real PostgreSQL store, with no model and no cluster
 * credential, a Run-as-me root starts a Workflow whose steps are an agent step visited twice (the agent asks for a second
 * visit), a script step that retries itself, a Decision and a spawned child Workflow (script and Decision of its own). The
 * worker is stopped and a new one started over the same stores between the two agent visits.
 *
 * - Every session the run makes (each agent visit, the spawned child) and every run row carry the root's identity, pin,
 *   user, tree and owner; each Decision calls its pinned provider instance. The second agent visit, made by the new
 *   worker, is bound the same way.
 * - A conflicting step is refused before anything is dispatched to it:
 *   (a) an agent step whose session id another tree's row holds: IDENTITY_STEP_MISMATCH on every attempt, no prompt sent;
 *   (b) a spawn whose stored run no longer matches its Workflow (fault: the run row is changed with triggers off): the
 *       spawn fails forbidden with no child session, no run and no Duroxide start;
 *   (c) the run and Workflow identities themselves cannot be changed (IDENTITY_SESSION_IMMUTABLE): script and Decision
 *       steps read the Workflow's identity, which is the run's for the whole run.
 *
 * The agent host is the real createWorkflowAgentNodeHost and clientWorkflowAgentChildCreator over a real PilotSwarmClient;
 * the agent's session orchestration is a stand-in that only receives the prompt (no model turn), and the agent's result
 * is given with the real complete-node tool path. Only the Decision provider's HTTP endpoint is faked.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PilotSwarmClient } from "../helpers/local-workers.js";
import { registerScriptedProvider } from "../helpers/scripted-workers.js";
import { loadModelProviderTypes } from "../../src/model-providers.ts";
import { resolveRuntimeDecisionProvider, resolveRuntimeDecisionProviderBinding } from "../../src/provider-catalog.ts";
import { createDecisionProvider } from "../../src/decision-provider.ts";
import { PgSessionCatalog } from "../../src/cms.ts";
import { registerWorkflow } from "../../src/workflow/runtime.ts";
import { saveSessionWorkflowDefinition, startSessionWorkflowDefinition } from "../../src/workflow/session-definitions.ts";
import { workflowStepKindPolicyFromEnv } from "../../src/workflow/step-kind-policy.ts";
import { createWorkflowAgentNodeHost, clientWorkflowAgentChildCreator } from "../../src/workflow/agent-host.ts";
import { completeWorkflowNodeFromTool } from "../../src/workflow/agent-node-service.ts";
import { WORKFLOW_REQUEST_CAPABILITY } from "../../src/activity-routing.ts";
import { resetIdentityRegistryForTests } from "../../src/identity-registry.ts";
import { admittedUserRoot, registerRunAsMeIdentities } from "../helpers/run-as-me-src.js";
import { rootBinding } from "../helpers/identity-root-src.js";

const { Runtime, Client, PostgresProvider } = createRequire(import.meta.url)("duroxide");
const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 240_000;
const ALICE = { provider: "test", subject: `alice-${randomUUID()}` };
const USER_MODEL = "userprov:decide-1";
const SHARED_MODEL = "shared:decide-1";
const AGENT_CHILD = "test-row13-agent-session";

beforeAll(() => { resetIdentityRegistryForTests(); registerRunAsMeIdentities(); });
afterAll(() => { resetIdentityRegistryForTests(); });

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

const TYPES_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ps-row13-types-")), "model-providers.json");
fs.writeFileSync(TYPES_FILE, JSON.stringify({ providers: [{ id: "decision-type", type: "openai", baseUrl: "https://decision.example.invalid/openai/v1",
    models: [{ name: "chat-model" }], decisionModels: [{ name: "decide-1", description: "Decision" }] }] }));
const TYPES = loadModelProviderTypes(TYPES_FILE);
const ANSWER = { answers: { decision: { type: "choice", choice: "go", probabilities: { go: 0.97, stop: 0.03 } } }, usage: { input_tokens: 10, output_tokens: 1 } };

/** What the test observes across workers: Decision calls per provider, agent-step creates and the prompts actually sent. */
function edgeOf() {
    return { calls: { userprov: 0, shared: 0 }, resolved: [], creates: [], refusals: [], sent: [], starts: [], squat: null };
}

/** The agent's session orchestration stand-in: it only receives prompts (no model turn). */
function* agentSession(ctx) {
    for (;;) yield ctx.dequeueEvent("messages");
}

/** One worker over the shared stores; a restart stops it and starts a new one over the same database. */
async function startWorker(env, edge, modelProvidersPath) {
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    await catalog.initialize();
    const store = catalog.workflowStore();
    const provider = await PostgresProvider.connectWithSchema(env.store, env.duroxideSchema);
    const client = new Client(provider);
    const duroxideClient = new Proxy({}, { get: (_t, name) => {
        if (name === "startOrchestrationVersioned") return async (...args) => { edge.starts.push(args[0]); return client.startOrchestrationVersioned(...args); };
        const value = client[name];
        return typeof value === "function" ? value.bind(client) : value;
    } });
    const host = {
        catalog, store, duroxideClient, scripts: true,
        stepKinds: workflowStepKindPolicyFromEnv({}),
        checkAgentModel: async () => null,
        decisionCapability: async () => ({ available: true, defaultModel: SHARED_MODEL, models: [SHARED_MODEL, USER_MODEL], reason: null }),
        resolveDecisionProviderBindings: async (models) => {
            const credentials = await catalog.providers.sharedCredentials();
            return Object.fromEntries(models.map((m) => [m, resolveRuntimeDecisionProviderBinding(TYPES, credentials, m)]));
        },
    };
    // The worker's own session client: agent steps are created through it exactly as a worker's host creates them.
    const sessions = new PilotSwarmClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
        factsSchema: env.factsSchema, modelProvidersPath });
    await sessions.start();
    const hostClient = () => ({
        start: async () => {},
        stop: async () => {},
        createSession: async (config) => {
            edge.creates.push({ sessionId: config.sessionId, parentSessionId: config.parentSessionId });
            if (edge.squat) await edge.squat(config.sessionId, catalog, config.parentSessionId);
            try {
                await sessions.createSession(config);
            } catch (error) {
                edge.refusals.push({ sessionId: config.sessionId, code: error?.code ?? null, at: Date.now() });
                throw error;
            }
            return { send: async (prompt, opts) => {
                const instanceId = `session-${config.sessionId}`;
                await client.startOrchestrationVersioned(instanceId, AGENT_CHILD, {}, "1.0.0");
                await client.enqueueEvent(instanceId, "messages", JSON.stringify({ prompt, clientMessageIds: opts.clientMessageIds }));
                // Both submissions returned; the child's first durable turn may still be queued.
                edge.sent.push({ sessionId: config.sessionId, parentSessionId: config.parentSessionId, prompt });
            } };
        },
    });
    const agentNodes = createWorkflowAgentNodeHost({
        getSession: (id) => catalog.getSession(id),
        resolveAgent: async () => null,
        createChild: clientWorkflowAgentChildCreator(hostClient, catalog),
    });
    const runtime = new Runtime(provider, { orchestrationConcurrency: 8, workerConcurrency: 8, dispatcherPollIntervalMs: 20,
        workerTagFilter: { defaultAnd: [WORKFLOW_REQUEST_CAPABILITY] }, logLevel: "error" });
    runtime.registerOrchestrationVersioned(AGENT_CHILD, "1.0.0", agentSession);
    registerWorkflow({
        registerOrchestrationVersioned: (...args) => runtime.registerOrchestrationVersioned(...args),
        registerActivity: (name, fn) => runtime.registerActivity(name, fn),
    }, {
        store, catalog, enabled: () => true, stepKinds: () => host.stepKinds,
        resolveToolBinding: async () => null,
        openToolExecutor: async () => ({ call: async () => { throw new Error("no tools"); }, close: async () => {} }),
        authorizeParentNotification: async () => true, notifyParent: async () => ({ delivered: true }),
        deleteSession: async (id) => { await catalog.softDeleteSession(id); },
        wakeBackstopMs: 200, agentNodes, spawnChildHost: () => host,
        decisionNodes: {
            providerStore: catalog.providers,
            providerFor: async (model, instanceId, updatedAt) => {
                const credential = await catalog.providers.getCredentialByInstanceId(instanceId);
                const resolved = resolveRuntimeDecisionProvider(TYPES, credential, model, instanceId, updatedAt);
                edge.resolved.push({ model, instanceId, found: Boolean(resolved) });
                if (!resolved) return null;
                return createDecisionProvider(resolved, { fetch: async () => {
                    edge.calls[credential.name] += 1;
                    return new Response(JSON.stringify(ANSWER), { status: 200, headers: { "content-type": "application/json" } });
                } });
            },
        },
    });
    await runtime.start();
    return { catalog, store, host, client, stop: async () => { await runtime.shutdown(100); await sessions.stop(); await catalog.close(); } };
}

async function harness(env) {
    const edge = edgeOf();
    // A credential-free shared chat provider so agent-step creation can stamp a model; no model is ever called.
    const modelProvidersPath = await registerScriptedProvider(env, "http://127.0.0.1:9/v1");
    const pool = new pg.Pool({ connectionString: env.store, max: 3 });
    let worker = await startWorker(env, edge, modelProvidersPath);
    for (const name of ["userprov", "shared"]) {
        await worker.catalog.providers.createProvider({ name, typeId: "decision-type", class: "shared", secretRef: { apiKey: `${name}-key` } }, null, true);
    }
    let workers = 1;
    let stopped = false;
    const q = async (sql, params = []) => (await pool.query(sql.replaceAll("SCHEMA", `"${env.cmsSchema}"`), params)).rows;
    return {
        edge, q, pool,
        get catalog() { return worker.catalog; }, get store() { return worker.store; }, get host() { return worker.host; },
        get client() { return worker.client; }, get workers() { return workers; },
        restartWorker: async () => {
            await worker.stop();
            stopped = true;
            worker = await startWorker(env, edge, modelProvidersPath);
            stopped = false;
            workers += 1;
        },
        waitRun: (runId, ms = 120_000) => until(async () => {
            const run = await worker.store.readRun(runId);
            return run && ["completed", "failed", "cancelled"].includes(run.status) ? run : null;
        }, `run ${runId}`, ms),
        stop: async () => { if (!stopped) await worker.stop(); await pool.end(); },
    };
}

const decisionState = (id, next) => `  ${id}:
    type: decision
    input: { item: "probe" }
    question: { type: choice, instructions: Go or stop?, criteria: { go: continue, stop: halt } }
    timeoutSeconds: 30
    transition: { next: { go: ${next}, stop: failed, failure: failed } }`;

const TERMINALS = `  done: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed, output: "\${runtime.error}" }
`;

const CHILD_YAML = `apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: r13-child, version: "1.0.0" }
initial: report
states:
  report:
    type: script
    timeoutSeconds: 60
    outcomes: [ok]
    source: |
      await setResult("ok", { child: true });
    transition: { next: { ok: route } }
${decisionState("route", "done")}
${TERMINALS}`;

/** Agent (visited until it answers ok) -> script that retries itself -> Decision -> spawned child -> its end. */
const PARENT_YAML = `apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: r13-parent, version: "1.0.0" }
limits: { maxNodeExecutions: 40, timeoutSeconds: 600 }
initial: ask
states:
  ask:
    type: agent
    invoke: { prompt: "Check the item; answer again to be asked once more, or ok." }
    session: new
    outcomes: [again, ok]
    maxVisits: 3
    timeoutSeconds: 300
    transition: { next: { again: ask, ok: retry_probe, exhausted: failed, failure: failed } }
  retry_probe:
    type: script
    timeoutSeconds: 60
    maxVisits: 3
    input: { visits: "\${states.retry_probe.output.visits ?? 0}" }
    outcomes: [again, ok]
    source: |
      const visits = (context.input?.visits ?? 0) + 1;
      await setResult(visits < 2 ? "again" : "ok", { visits });
    transition: { next: { again: retry_probe, ok: route, exhausted: failed, failure: failed } }
${decisionState("route", "spawn_child")}
  spawn_child:
    type: spawn
    definition: r13-child
    agentModels: { route: { model: "${USER_MODEL}" } }
    transition: { next: { started: wait_child, failure: failed } }
  wait_child:
    type: messaging
    mode: receive
    contract: WorkflowEnded@1
    from: "\${states.spawn_child.output.workflowId}"
    wait: { seconds: 120 }
    transition: { next: { received: done, elapsed: failed, failure: failed } }
${TERMINALS}`;

/** One agent step in the default session mode (the step's session continues across visits): the legitimate reuse path. */
const CONTINUE_YAML = `apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: r13-continue, version: "1.0.0" }
initial: ask
states:
  ask:
    type: agent
    invoke: { prompt: "Check the item; answer again to be asked once more, or ok." }
    outcomes: [again, ok]
    maxVisits: 3
    timeoutSeconds: 300
    transition: { next: { again: ask, ok: done, exhausted: failed, failure: failed } }
${TERMINALS}`;

/** One agent step only: the target of the squatted-session conflict. */
const AGENT_ONLY_YAML = `apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: r13-agent-only, version: "1.0.0" }
initial: ask
states:
  ask:
    type: agent
    invoke: { prompt: "Check the item." }
    outcomes: [ok]
    timeoutSeconds: 300
    transition: { next: { ok: done, failure: failed } }
${TERMINALS}`;

/** A pause, then one step of `kind`: the target of the changed-run conflict (the run row is changed during the pause). */
const STEP_AFTER_PAUSE = {
    spawn: `  step:
    type: spawn
    definition: r13-child
    transition: { next: { started: done, failure: failed } }`,
    script: `  step:
    type: script
    timeoutSeconds: 60
    outcomes: [ok]
    source: |
      await setResult("ok", { ran: true });
    transition: { next: { ok: done, failure: failed } }`,
    decision: decisionState("step", "done").replace("stop: failed, failure: failed", "stop: done, failure: failed"),
    agent: `  step:
    type: agent
    invoke: { prompt: "Check the item." }
    outcomes: [ok]
    timeoutSeconds: 300
    transition: { next: { ok: done, failure: failed } }`,
};
const afterPauseYaml = (kind) => `apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: r13-after-pause-${kind}, version: "1.0.0" }
initial: pause
states:
  pause:
    type: wait
    seconds: 3
    transition: { next: { elapsed: step } }
${STEP_AFTER_PAUSE[kind]}
${TERMINALS}`;

async function save(h, root, name, yaml) {
    const saved = await saveSessionWorkflowDefinition(h.host, { ownerSessionId: root, name, yaml, expected: null,
        actor: { kind: "session", sessionId: root }, operationId: `save-${name}`, by: "session" });
    expect(saved.receipt.valid, JSON.stringify(saved.receipt.diagnostics)).toBe(true);
}

const start = (h, root, name, operationId, extra = {}) => startSessionWorkflowDefinition(h.host, { ownerSessionId: root,
    definition: { name }, inputs: {}, actor: { kind: "system", name: "row13-test" }, operationId, owner: ALICE, ...extra });

/** Every session of the tree under `root` with its identity tuple, tree root and owner, and every run of those sessions. */
async function treeOf(h, root) {
    const sessions = await h.q(`WITH RECURSIVE t AS (SELECT session_id FROM SCHEMA.sessions WHERE session_id = $1
        UNION ALL SELECT s.session_id FROM SCHEMA.sessions s JOIN t ON s.parent_session_id = t.session_id)
        SELECT s.session_id, s.parent_session_id, s.session_kind, s.identity, s.identity_binding, s.identity_provider, s.identity_subject,
               COALESCE(s.root_session_id, s.session_id) AS root, u.provider AS owner_provider, u.subject AS owner_subject
          FROM SCHEMA.sessions s JOIN t USING (session_id)
          LEFT JOIN SCHEMA.session_owners so ON so.session_id = s.session_id LEFT JOIN SCHEMA.users u ON u.user_id = so.user_id`, [root]);
    const runs = await h.q(`SELECT run_id, workflow_session_id, identity, identity_binding, identity_provider, identity_subject, status
        FROM SCHEMA.workflow_runs WHERE workflow_session_id = ANY($1::text[])`, [sessions.map((s) => s.session_id)]);
    return { sessions, runs };
}

const BOUND = { identity: "user", binding: "owner-token-broker", provider: ALICE.provider, subject: ALICE.subject };

/** One session's identity tuple, tree root, owner and parent, as stored. */
async function boundOf(h, sessionId) {
    const [s] = await h.q(`SELECT s.parent_session_id, s.identity, s.identity_binding, s.identity_provider, s.identity_subject,
            COALESCE(s.root_session_id, s.session_id) AS root, u.provider AS owner_provider, u.subject AS owner_subject
       FROM SCHEMA.sessions s LEFT JOIN SCHEMA.session_owners so ON so.session_id = s.session_id LEFT JOIN SCHEMA.users u ON u.user_id = so.user_id
      WHERE s.session_id = $1`, [sessionId]);
    return s ? { ...tupleOf(s), root: s.root, owner: { provider: s.owner_provider, subject: s.owner_subject }, parent: s.parent_session_id } : null;
}

const runRow = async (h, runId) => (await h.q(`SELECT identity, identity_binding, identity_provider, identity_subject FROM SCHEMA.workflow_runs WHERE run_id = $1`, [runId]))[0];
const tupleOf = (s) => ({ identity: s.identity, binding: s.identity_binding, provider: s.identity_provider, subject: s.identity_subject });

/** The agent's answer through the real complete-node tool path; returns the tool's parsed reply. */
const complete = async (h, childSessionId, outcome, operationId) => JSON.parse(await completeWorkflowNodeFromTool({ outcome, operation_id: operationId },
    { callerSessionId: childSessionId, store: h.store, client: h.client }));

/** Save the definitions every case uses under `root`. */
async function saveAll(h, root) {
    for (const [name, yaml] of [["r13-child", CHILD_YAML], ["r13-parent", PARENT_YAML], ["r13-agent-only", AGENT_ONLY_YAML], ["r13-continue", CONTINUE_YAML],
        ...Object.keys(STEP_AFTER_PAUSE).map((kind) => [`r13-after-pause-${kind}`, afterPauseYaml(kind)])]) {
        await save(h, root, name, yaml);
    }
}

/** A squatting row's stored state that an agent step's create must leave untouched. */
async function squatState(h, sessionId) {
    const [row] = await h.q(`SELECT parent_session_id, identity, identity_binding, identity_provider, identity_subject, root_session_id,
            creation_config::text AS creation_config, context_tier, model_resolution_source, model
       FROM SCHEMA.sessions WHERE session_id = $1`, [sessionId]);
    const [events] = await h.q(`SELECT count(*)::int AS n FROM SCHEMA.session_events WHERE session_id = $1`, [sessionId]);
    return { row, events: events.n };
}

/** The visits of one state of a run: outcome and the stored error text. */
const visitsOf = (h, runId, nodeId) => h.q(`SELECT outcome, error FROM SCHEMA.workflow_node_executions WHERE run_id = $1 AND node_id = $2`, [runId, nodeId]);

/** Change one identity column of a run row with the database's triggers bypassed (the fault a changed run stands for). */
async function changeRun(h, env, runId, field) {
    const db = await h.pool.connect();
    try {
        await db.query("BEGIN");
        await db.query("SET LOCAL session_replication_role = replica");
        // A default run's binding moves to the other built-in key (the table's check allows that pair with no owner).
        const changed = field === "binding"
            ? await db.query(`UPDATE "${env.cmsSchema}".workflow_runs SET identity_binding = 'owner-token-broker' WHERE run_id = $1 AND identity_binding = 'ambient'`, [runId])
            : await db.query(`UPDATE "${env.cmsSchema}".workflow_runs SET identity_subject = $2 WHERE run_id = $1 AND identity_subject IS NOT NULL`, [runId, `someone-${randomUUID()}`]);
        if (changed.rowCount !== 1) throw new Error(`the fault did not change run ${runId} (${field})`);
        await db.query("COMMIT");
    } finally { db.release(); }
}

describe("Run as me, requirement row 13: a Workflow run's identity binding", () => {
    it("Every step keeps the run ID binding", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const h = await harness(env);
        try {
            const root = randomUUID();
            await h.catalog.createSession(root, admittedUserRoot(root, { owner: ALICE }));
            await saveAll(h, root);

            // 1. Agent, script, Decision and spawn steps under one run, with a worker restart between the two agent visits.
            const started = await start(h, root, "r13-parent", "start-parent", { agentModels: { route: { model: USER_MODEL } } });
            expect(tupleOf(await runRow(h, started.runId)), "the run row is bound to the root's identity at creation").toEqual(BOUND);
            const [first] = await until(async () => (h.edge.sent.length >= 1 ? h.edge.sent : null), "the first agent visit's prompt");
            expect(await boundOf(h, first.sessionId), "the first agent visit").toEqual({ ...BOUND, root, owner: ALICE, parent: started.workflowId });
            await h.restartWorker();
            expect(h.workers).toBe(2);
            const answered1 = await complete(h, first.sessionId, "again", "visit-1");
            expect(answered1, JSON.stringify(answered1)).toMatchObject({ ok: true });
            const second = await until(async () => h.edge.sent[1] ?? null, "the second agent visit's prompt (made by the new worker)");
            expect(second.sessionId, "the agent's second visit is a new step session").not.toBe(first.sessionId);
            expect(await boundOf(h, second.sessionId), "the second agent visit, after the restart").toEqual({ ...BOUND, root, owner: ALICE, parent: started.workflowId });
            const answered2 = await complete(h, second.sessionId, "ok", "visit-2");
            expect(answered2, JSON.stringify(answered2)).toMatchObject({ ok: true });
            const end = await h.waitRun(started.runId);
            expect(end.status, JSON.stringify(end.terminalOutput ?? end.terminalError)).toBe("completed");

            const { sessions, runs } = await treeOf(h, root);
            const childWorkflow = sessions.find((s) => s.session_kind === "workflow" && s.parent_session_id === started.workflowId);
            expect(childWorkflow, "the spawned child Workflow").toBeTruthy();
            expect(await boundOf(h, childWorkflow.session_id), "the spawned child Workflow").toEqual({ ...BOUND, root, owner: ALICE, parent: started.workflowId });
            expect(runs.map((r) => r.workflow_session_id).sort()).toEqual([started.workflowId, childWorkflow.session_id].sort());
            for (const r of runs) expect({ ...tupleOf(r), status: r.status }, r.run_id).toEqual({ ...BOUND, status: "completed" });
            // Witnesses: the agent was visited twice and the script ran twice (its own retry) in this one run; both Decisions
            // (the parent's and the child's) ran on the run's model; only the two visits got a prompt.
            const visits = await h.q(`SELECT node_id, count(*)::int AS n FROM SCHEMA.workflow_node_executions WHERE run_id = $1 GROUP BY node_id`, [started.runId]);
            expect(Object.fromEntries(visits.map((v) => [v.node_id, v.n]))).toMatchObject({ ask: 2, retry_probe: 2, route: 1, spawn_child: 1 });
            expect(h.edge.calls).toEqual({ userprov: 2, shared: 0 });
            expect(h.edge.sent.map((x) => x.sessionId)).toEqual([first.sessionId, second.sessionId]);
            expect(h.edge.refusals).toEqual([]);

            // 2. Positive control: a default-identity Workflow's own steps (agent, script, Decision, spawn) run unchanged.
            const plainRoot = randomUUID();
            await h.catalog.createSession(plainRoot, { owner: ALICE, ...rootBinding() });
            await saveAll(h, plainRoot);
            const plain = await start(h, plainRoot, "r13-parent", "start-plain", { agentModels: { route: { model: SHARED_MODEL } } });
            const DEFAULT = { identity: "default", binding: "ambient", provider: null, subject: null };
            expect(tupleOf(await runRow(h, plain.runId))).toEqual(DEFAULT);
            for (const [index, outcome] of [[2, "again"], [3, "ok"]]) {
                const visit = await until(async () => h.edge.sent[index] ?? null, `default Workflow agent visit ${index - 1}`);
                const bound = await boundOf(h, visit.sessionId);
                expect({ ...bound, root: undefined, owner: undefined }, "a default Workflow's agent visit").toEqual({ ...DEFAULT, parent: plain.workflowId, root: undefined, owner: undefined });
                expect((await complete(h, visit.sessionId, outcome, `plain-${index}`)).ok).toBe(true);
            }
            const plainEnd = await h.waitRun(plain.runId);
            expect(plainEnd.status, JSON.stringify(plainEnd.terminalOutput ?? plainEnd.terminalError)).toBe("completed");
            const plainChild = (await treeOf(h, plainRoot)).sessions.find((s) => s.session_kind === "workflow" && s.parent_session_id === plain.workflowId);
            expect(tupleOf(plainChild), "the default Workflow's spawned child").toEqual(DEFAULT);
            expect(h.edge.refusals).toEqual([]);

            // 3. The binding that every step reads cannot drift: neither the run nor its Workflow can change identity.
            for (const [sql, id] of [[`UPDATE SCHEMA.workflow_runs SET identity_subject = 'someone-else' WHERE run_id = $1`, started.runId],
                [`UPDATE SCHEMA.workflow_runs SET identity_binding = 'ambient' WHERE run_id = $1`, started.runId],
                [`UPDATE SCHEMA.sessions SET identity_subject = 'someone-else' WHERE session_id = $1`, started.workflowId],
                [`UPDATE SCHEMA.sessions SET identity_binding = 'ambient' WHERE session_id = $1`, started.workflowId]]) {
                const refused = await caught(() => h.q(sql, [id]));
                expect(String(refused?.message ?? "accepted: the identity changed"), sql).toMatch(/^IDENTITY_SESSION_IMMUTABLE/);
            }
            expect(tupleOf(await runRow(h, started.runId))).toEqual(BOUND);
        } finally { await h.stop(); }
    });

    it("A conflicting step is refused before dispatch", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const h = await harness(env);
        try {
            const root = randomUUID();
            await h.catalog.createSession(root, admittedUserRoot(root, { owner: ALICE }));
            const other = randomUUID();
            await h.catalog.createSession(other, admittedUserRoot(other, { owner: ALICE }));
            const plainRoot = randomUUID();
            await h.catalog.createSession(plainRoot, { owner: ALICE, ...rootBinding() });
            for (const r of [root, plainRoot]) await saveAll(h, r);

            // (a) An agent step whose session id another tree's Run-as-me session already holds, in a Run-as-me Workflow and in a
            //     default-identity Workflow: refused with IDENTITY_STEP_MISMATCH on every attempt, and before anything is written
            //     to that session (row, creation config, model columns, events) or sent to it. "existing": the row is there
            //     before the step's create. "concurrent": another create inserts it while the step's create runs (its
            //     transaction is still open when the step checks for a row, and commits while the step's insert waits on it).
            for (const [label, kind, mode] of [["owner-bound Workflow, existing", "user", "existing"], ["default Workflow, existing", "default", "existing"],
                ["owner-bound Workflow, concurrent", "user", "concurrent"], ["default Workflow, concurrent", "default", "concurrent"]]) {
                // Each case has its own root, so the case's hook acts only on its own Workflow's step (the steps of earlier
                // cases are still being retried, and refused, in the background).
                const owningRoot = randomUUID();
                await h.catalog.createSession(owningRoot, kind === "user" ? admittedUserRoot(owningRoot, { owner: ALICE }) : { owner: ALICE, ...rootBinding() });
                await save(h, owningRoot, "r13-agent-only", AGENT_ONLY_YAML);
                let squatted = null;
                let before = null;
                let committedAt = null;
                let blockedSeen = false;
                const perAttempt = [];
                h.edge.squat = async (sessionId, catalog, parentSessionId) => {
                    if (squatted && squatted !== sessionId) return;
                    if (!squatted && (await catalog.getSession(parentSessionId))?.parentSessionId !== owningRoot) return;
                    if (squatted) {
                        // Every later attempt starts here: what earlier attempts left behind is checked each time.
                        if (committedAt !== null) perAttempt.push(await squatState(h, sessionId));
                        return;
                    }
                    squatted = sessionId;
                    if (mode === "existing") {
                        await catalog.createSession(sessionId, { parentSessionId: other, owner: ALICE, creationConfig: { squat: true } });
                        before = await squatState(h, sessionId);
                        committedAt = Date.now();
                        return;
                    }
                    const racer = await h.pool.connect();
                    try {
                        await racer.query("BEGIN");
                        await racer.query(`INSERT INTO "${env.cmsSchema}".sessions (session_id, parent_session_id, creation_config) VALUES ($1, $2, '{"squat": true}'::jsonb)`,
                            [sessionId, other]);
                    } catch (error) {
                        await racer.query("ROLLBACK").catch(() => {});
                        racer.release();
                        throw error;
                    }
                    const [row] = (await racer.query(`SELECT parent_session_id, identity, identity_binding, identity_provider, identity_subject, root_session_id,
                            creation_config::text AS creation_config, context_tier, model_resolution_source, model
                       FROM "${env.cmsSchema}".sessions WHERE session_id = $1`, [sessionId])).rows;
                    before = { row, events: 0 };
                    const [{ pid }] = (await racer.query("SELECT pg_backend_pid() AS pid")).rows;
                    // Commit only once the step's own create is waiting on this uncommitted insert (it found no row to lock).
                    (async () => {
                        try {
                            await until(async () => Number((await h.pool.query(
                                "SELECT count(*) AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid])).rows[0].n) > 0 ? true : null,
                            `${label}: the step's insert waiting on the concurrent one`, 60_000);
                            blockedSeen = true;
                        } finally {
                            committedAt = Date.now();
                            try { await racer.query("COMMIT"); } finally { racer.release(); }
                        }
                    })().catch(() => {});
                };
                const run = await start(h, owningRoot, "r13-agent-only", `squat-${label}`);
                await until(async () => (squatted && (h.edge.refusals.filter((x) => x.sessionId === squatted).length >= 3
                    || h.edge.sent.some((x) => x.sessionId === squatted)) ? true : null), `${label}: retried attempts at the squatted agent step`, 60_000);
                h.edge.squat = null;
                expect.soft(h.edge.sent.filter((x) => x.sessionId === squatted || x.parentSessionId === run.workflowId),
                    `${label}: no prompt was sent or enqueued to the conflicting step`).toEqual([]);
                const refusals = h.edge.refusals.filter((x) => x.sessionId === squatted);
                expect.soft({ attempts: refusals.length >= 3, codes: [...new Set(refusals.map((x) => x.code))] }, `${label}: each attempt refused`)
                    .toEqual({ attempts: true, codes: ["IDENTITY_STEP_MISMATCH"] });
                if (mode === "concurrent") {
                    // The first attempt found no row, waited on the other create's insert and was refused only after it committed.
                    expect.soft({ blockedSeen, refusedAfterCommit: refusals.length > 0 && refusals[0].at >= committedAt },
                        `${label}: the first attempt found no row, waited on the concurrent insert and was refused after it committed`)
                        .toEqual({ blockedSeen: true, refusedAfterCommit: true });
                }
                expect.soft(perAttempt.length >= 2, `${label}: checked at every later attempt`).toBe(true);
                for (const [index, state] of perAttempt.entries()) {
                    expect.soft(state, `${label}: the other tree's session is unchanged at attempt ${index + 2}`).toEqual(before);
                }
                expect.soft(await squatState(h, squatted), `${label}: the other tree's session is left exactly as it was`).toEqual(before);
                expect.soft((await h.store.readRun(run.runId)).status, `${label}: the run did not advance`).toBe("running");
            }

            // (b) A run whose stored binding is no longer its Workflow's (the fault: the run row changed with triggers bypassed):
            //     its next step, of any kind, is refused (forbidden, IDENTITY_STEP_MISMATCH) before its effect: no child session,
            //     no Duroxide start, no script result, no provider call, no agent session create or prompt.
            //     "subject": a Run-as-me run's owner subject differs. "binding": only a default run's provider binding differs
            //     (ambient -> owner-token-broker, no owner), read through the run store's real reader.
            for (const [kind, field] of ["spawn", "script", "decision", "agent"].flatMap((k) => [[k, "subject"], [k, "binding"]])) {
                const run = await start(h, field === "binding" ? plainRoot : root, `r13-after-pause-${kind}`, `drift-${kind}-${field}`, kind === "decision" ? { agentModels: { step: { model: USER_MODEL } } } : {});
                const counts = { starts: h.edge.starts.length, calls: { ...h.edge.calls } };
                await changeRun(h, env, run.runId, field);
                // The run ends, or (a step that is not refused) its effect happens: an agent step's prompt waits for an answer.
                await until(async () => {
                    const r = await h.store.readRun(run.runId);
                    return ["completed", "failed", "cancelled"].includes(r?.status) || h.edge.sent.some((x) => x.parentSessionId === run.workflowId) ? true : null;
                }, `${kind} (${field}): the run's end or its step's effect`, 120_000);
                const end = await h.store.readRun(run.runId);
                const [visit] = await visitsOf(h, run.runId, "step");
                // Soft: every step kind is reported in one run.
                expect.soft({ status: end.status, outcome: visit?.outcome ?? null }, `${kind} (${field}): ${visit?.error}`).toEqual({ status: "failed", outcome: "forbidden" });
                if (kind !== "spawn") expect.soft(String(visit?.error), `${kind} (${field}): the refusal names the mismatch`).toMatch(/IDENTITY_STEP_MISMATCH/);
                expect.soft((await h.q(`SELECT session_id FROM SCHEMA.sessions WHERE parent_session_id = $1`, [run.workflowId])).length, `${kind} (${field}): no child session`).toBe(0);
                // This run's own effects only (the squatted steps of (a) are still being retried in the background).
                expect.soft({ starts: h.edge.starts.length, calls: h.edge.calls,
                    creates: h.edge.creates.filter((x) => x.parentSessionId === run.workflowId).length,
                    sent: h.edge.sent.filter((x) => x.parentSessionId === run.workflowId).length }, `${kind} (${field}): no effect`)
                    .toEqual({ ...counts, creates: 0, sent: 0 });
            }
        } finally { await h.stop(); }
    });

    it("A legitimate agent step's session is reused and resumed in default-only and Run-as-me modes", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const h = await harness(env);
        const visitIdOf = (prompt) => JSON.parse(prompt.split("\n")[1]).nodeExecutionId;
        const witness = async (visitId, sessionId) => {
            const instance = `session-${sessionId}`;
            const [invocation, endMark, { status }] = await Promise.all([
                h.store.readAgentInvocation(visitId), h.store.readSessionEndMark(sessionId), h.client.getStatus(instance),
            ]);
            const executionId = status === "Running" ? (await h.client.listExecutions(instance)).at(-1) : null;
            const firstEvent = executionId == null ? null : (await h.client.readExecutionHistory(instance, executionId))[0];
            return {
                visitId, sessionId,
                invocation: invocation && { nodeExecutionId: invocation.nodeExecutionId, runId: invocation.runId,
                    workflowSessionId: invocation.workflowSessionId, childSessionId: invocation.childSessionId,
                    spawnedAt: invocation.spawnedAt, endRequested: invocation.endRequested, endRequestedAt: invocation.endRequestedAt },
                endMark, status, executionId, event: firstEvent && { eventId: firstEvent.eventId, kind: firstEvent.kind },
            };
        };
        try {
            // Three trees: Run-as-me and default with Run-as-me registered, then default with only the default identity.
            const cases = [["owner-bound", "user"], ["default", "default"], ["default-only", "default-only"]];
            for (const [label, kind] of cases) {
                if (kind === "default-only") resetIdentityRegistryForTests();
                try {
                    const root = randomUUID();
                    await h.catalog.createSession(root, kind === "user" ? admittedUserRoot(root, { owner: ALICE }) : { owner: ALICE, ...rootBinding() });
                    await save(h, root, "r13-continue", CONTINUE_YAML);
                    const run = await start(h, root, "r13-continue", `continue-${label}`);
                    const mine = () => h.edge.sent.filter((x) => x.parentSessionId === run.workflowId);
                    const first = await until(async () => mine()[0] ?? null, `${label}: the first visit's prompt`);
                    const firstVisit = visitIdOf(first.prompt);
                    expect(firstVisit, label).toMatch(/^nx-[0-9a-f]{40}$/);
                    const expected = await boundOf(h, first.sessionId);
                    expect(expected.parent, label).toBe(run.workflowId);
                    const before = await until(async () => {
                        const seen = await witness(firstVisit, first.sessionId);
                        if (!seen.invocation) return null;
                        expect(seen.invocation, label).toMatchObject({ nodeExecutionId: firstVisit, runId: run.runId,
                            workflowSessionId: run.workflowId, childSessionId: first.sessionId, endRequested: null, endRequestedAt: null });
                        expect(seen.endMark, label).toBeNull();
                        return seen.invocation.spawnedAt && seen.status === "Running" && Number.isSafeInteger(seen.executionId)
                            && seen.event?.eventId != null && seen.event.kind ? seen : null;
                    }, `${label}: first visit ${firstVisit}, child ${first.sessionId} durably running before restart`);
                    console.info("Workflow reuse before restart", label, before);
                    await h.restartWorker();
                    // One read, before the second visit: losing a previously running execution must fail here.
                    const after = await witness(firstVisit, first.sessionId);
                    expect(after, `${label}: first child immediately after restart`).toEqual(before);
                    expect(await boundOf(h, first.sessionId), `${label}: binding survived restart`).toEqual(expected);
                    const answered = JSON.parse(await completeWorkflowNodeFromTool({ outcome: "again", operation_id: `${label}-1`, node_execution_id: firstVisit },
                        { callerSessionId: first.sessionId, store: h.store, client: h.client }));
                    expect(answered, `${label}: ${JSON.stringify(answered)}`).toMatchObject({ ok: true });
                    const second = await until(async () => mine()[1] ?? null, `${label}: the second visit's prompt (after the restart)`);
                    const secondVisit = visitIdOf(second.prompt);
                    expect(secondVisit, label).toMatch(/^nx-[0-9a-f]{40}$/);
                    if (second.sessionId !== first.sessionId) {
                        const restarts = await h.catalog.getSessionEvents(run.workflowId, 0, 1000, ["workflow.agent_session_restarted"]);
                        console.info("Workflow reuse after second prompt", label, {
                            first: await witness(firstVisit, first.sessionId), second: await witness(secondVisit, second.sessionId),
                            restarts: restarts.map(({ data }) => data),
                        });
                    }
                    expect(secondVisit, `${label}: distinct visits`).not.toBe(firstVisit);
                    expect(second.sessionId, `${label}: the step's session continues`).toBe(first.sessionId);
                    expect(await boundOf(h, second.sessionId), `${label}: the reused step session is unchanged`).toEqual(expected);
                    const done = JSON.parse(await completeWorkflowNodeFromTool({ outcome: "ok", operation_id: `${label}-2`, node_execution_id: secondVisit },
                        { callerSessionId: second.sessionId, store: h.store, client: h.client }));
                    expect(done, `${label}: ${JSON.stringify(done)}`).toMatchObject({ ok: true });
                    const end = await h.waitRun(run.runId);
                    expect(end.status, `${label}: ${JSON.stringify(end.terminalOutput ?? end.terminalError)}`).toBe("completed");
                    expect(h.edge.refusals.filter((x) => x.sessionId === first.sessionId), `${label}: no attempt was refused`).toEqual([]);
                } finally {
                    if (kind === "default-only") { resetIdentityRegistryForTests(); registerRunAsMeIdentities(); }
                }
            }
        } finally { await h.stop(); }
    });
});
