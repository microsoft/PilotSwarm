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
    return { calls: { userprov: 0, shared: 0 }, resolved: [], creates: [], sent: [], starts: [], squat: null };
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
            edge.creates.push(config.sessionId);
            if (edge.squat) await edge.squat(config.sessionId, catalog);
            await sessions.createSession(config);
            return { send: async (prompt, opts) => {
                edge.sent.push({ sessionId: config.sessionId, parentSessionId: config.parentSessionId });
                const instanceId = `session-${config.sessionId}`;
                await client.startOrchestrationVersioned(instanceId, AGENT_CHILD, {}, "1.0.0");
                await client.enqueueEvent(instanceId, "messages", JSON.stringify({ prompt, clientMessageIds: opts.clientMessageIds }));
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

/** A pause, then a spawn: the target of the changed-run conflict. */
const SPAWNER_YAML = `apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: r13-spawner, version: "1.0.0" }
initial: pause
states:
  pause:
    type: wait
    seconds: 3
    transition: { next: { elapsed: spawn_child } }
  spawn_child:
    type: spawn
    definition: r13-child
    transition: { next: { started: done, failure: failed } }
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

describe("Run as me, requirement row 13: a Workflow run's identity binding", () => {
    it("Every step keeps the run ID binding", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const h = await harness(env);
        try {
            const root = randomUUID();
            await h.catalog.createSession(root, admittedUserRoot(root, { owner: ALICE }));
            const other = randomUUID();
            await h.catalog.createSession(other, admittedUserRoot(other, { owner: ALICE }));
            for (const [name, yaml] of [["r13-child", CHILD_YAML], ["r13-parent", PARENT_YAML], ["r13-agent-only", AGENT_ONLY_YAML], ["r13-spawner", SPAWNER_YAML]]) {
                await save(h, root, name, yaml);
            }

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

            // 2(a). An agent step whose session id another tree's row holds is refused before its prompt, on every attempt.
            let squatted = null;
            h.edge.squat = async (sessionId, catalog) => {
                if (squatted && squatted !== sessionId) return;
                if (!squatted) await catalog.createSession(sessionId, { parentSessionId: other, owner: ALICE });
                squatted = sessionId;
            };
            const sentBefore = h.edge.sent.length;
            const agentOnly = await start(h, root, "r13-agent-only", "start-agent-only");
            await until(async () => (squatted && (h.edge.creates.filter((id) => id === squatted).length >= 2
                || h.edge.sent.some((x) => x.sessionId === squatted)) ? true : null), "a retried attempt at the squatted agent step", 60_000);
            expect(h.edge.sent.length, "no prompt was sent to the conflicting step").toBe(sentBefore);
            const squatRow = (await treeOf(h, other)).sessions.find((s) => s.session_id === squatted);
            expect({ parent: squatRow.parent_session_id, root: squatRow.root }, "the other tree's row is left as it was").toEqual({ parent: other, root: other });
            expect((await h.store.readRun(agentOnly.runId)).status).toBe("running");
            h.edge.squat = null;

            // 2(b). A spawn whose stored run is no longer its Workflow's binding (fault: the run row changed with triggers off)
            //       fails forbidden: no child session, no run, no Duroxide start.
            const spawner = await start(h, root, "r13-spawner", "start-spawner");
            const startsBefore = h.edge.starts.length;
            const db = await h.pool.connect();
            try {
                await db.query("BEGIN");
                await db.query("SET LOCAL session_replication_role = replica");
                await db.query(`UPDATE "${env.cmsSchema}".workflow_runs SET identity_subject = $2 WHERE run_id = $1`, [spawner.runId, `someone-${randomUUID()}`]);
                await db.query("COMMIT");
            } finally { db.release(); }
            const spawnerEnd = await h.waitRun(spawner.runId);
            expect(spawnerEnd.status).toBe("failed");
            expect(JSON.stringify(spawnerEnd.terminalOutput ?? spawnerEnd.terminalError)).toMatch(/forbidden/);
            expect((await h.q(`SELECT session_id FROM SCHEMA.sessions WHERE parent_session_id = $1`, [spawner.workflowId])).length).toBe(0);
            expect(h.edge.starts.length, "no Duroxide start for a child").toBe(startsBefore);

            // 2(c). The binding that script and Decision steps read cannot drift: neither the run nor its Workflow can change identity.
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
});
