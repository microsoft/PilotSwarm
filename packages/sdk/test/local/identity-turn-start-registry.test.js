/**
 * Turn start resolves every session's stored identity id against the sealed registry, on the real SessionManager and
 * the real PgSessionCatalog. Only the Copilot client (the model) is faked. PilotSwarm rejects removed or
 * mode-incompatible identity ids: it checks the stored id against the registered ids and the stored mode. A provider
 * change that keeps the mode is refused too (the tree's pinned provider binding): identity-req-binding.test.js.
 *
 * - Persisted resume: a session bound to a registered id `x` is created on the normal create path and runs a turn.
 *   A new process seals a registry without `x`, or with `x` on a provider of the other mode; the resumed turn is
 *   refused (IDENTITY_LOOKUP_UNAVAILABLE) before the client opens the session, and no event is written. While `x` is
 *   still registered, the turn resumes.
 * - Workflow agent step: a step of a Workflow under a tree bound to `x`, run after `x` was removed, is refused at turn
 *   start before the client opens it and before any event; a step that would start in that tree after the removal is
 *   refused at create, before its row, its prompt or any event exists.
 *
 * Run: npx vitest run test/local/identity-turn-start-registry.test.js
 */
import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PilotSwarmClient } from "../helpers/local-workers.js";
import { registerScriptedProvider } from "../helpers/scripted-workers.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { SessionManager } from "../../src/session-manager.ts";
import { clientWorkflowAgentChildCreator } from "../../src/workflow/agent-host.ts";
import {
    ambientProvider, declareNoInteractionPolicy, ownerTokenBrokerProvider, registerIdentity, resetIdentityRegistryForTests,
    sealIdentityRegistry,
} from "../../src/identity-registry.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const ALICE = Object.freeze({ provider: "test", subject: "alice-turn-start" });

const AMBIENT = id => ({ id, label: id.toUpperCase(), provider: ambientProvider() });
const OWNER_BOUND = id => ({ id, label: id.toUpperCase(), provider: ownerTokenBrokerProvider(),
    policy: { ownerBound: true, sharing: "private", canBind: principal => principal !== null } });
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

/** One worker process: a fresh catalog on the same database and a SessionManager whose only fake is the Copilot client. */
async function workerProcess(env, stateDir, cleanup) {
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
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

async function eventCount(catalog, sessionId) {
    return (await catalog.getSessionEvents(sessionId)).length;
}

async function sdkClient(env) {
    const modelProvidersPath = await registerScriptedProvider(env, "http://127.0.0.1:9/v1");
    const client = new PilotSwarmClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
        factsSchema: env.factsSchema, modelProvidersPath });
    await client.start();
    return client;
}

describe("turn start on a persisted session whose identity id changed in the registry", () => {
    const cleanup = [];
    const stateDirs = [];
    afterAll(async () => {
        while (cleanup.length) await cleanup.pop()();
        for (const dir of stateDirs) rmSync(dir, { recursive: true, force: true });
    });

    it("refuses a removed or mode-incompatible id with IDENTITY_LOOKUP_UNAVAILABLE and writes nothing; resumes while it is registered", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const stateDir = mkdtempSync(join(tmpdir(), "ps-turn-start-"));
        stateDirs.push(stateDir);

        // Process 1: x registered on the ambient provider. The session is created on the normal create path (the SDK
        // client resolves and bind-checks the selector) and runs its first turn.
        sealRegistry(AMBIENT("x"));
        const client = await sdkClient(env);
        const sessionId = randomUUID();
        try {
            await client.createSession({ sessionId, owner: ALICE, identityId: "x" });
        } finally {
            await client.stop();
        }
        const first = await workerProcess(env, stateDir, cleanup);
        expect(await first.catalog.getSessionIdentity(sessionId)).toMatchObject({ mode: "default", identity: "x" });
        await first.manager.getOrCreate(sessionId, { model: "gpt-test" }, { turnIndex: 0 });
        expect(first.opened).toEqual([["create", sessionId]]);
        await first.manager.dropWarmSession(sessionId);

        // A new process without x (removed): the resumed turn is refused before the client opens the session.
        const before = await eventCount(first.catalog, sessionId);
        sealRegistry(AMBIENT("reader"));
        const removed = await workerProcess(env, stateDir, cleanup);
        const refusedRemoved = await caught(() => removed.manager.getOrCreate(sessionId, { model: "gpt-test" }, { turnIndex: 1 }));
        expect(refusedRemoved?.code, String(refusedRemoved?.message)).toBe("IDENTITY_LOOKUP_UNAVAILABLE");
        expect(removed.opened).toEqual([]);
        expect(removed.manager.sessions.has(sessionId)).toBe(false);
        expect(await eventCount(removed.catalog, sessionId)).toBe(before);

        // A new process with x on a provider of the other mode (owner-bound): refused the same way.
        sealRegistry(OWNER_BOUND("x"));
        const otherMode = await workerProcess(env, stateDir, cleanup);
        const refusedOtherMode = await caught(() => otherMode.manager.getOrCreate(sessionId, { model: "gpt-test" }, { turnIndex: 1 }));
        expect(refusedOtherMode?.code, String(refusedOtherMode?.message)).toBe("IDENTITY_LOOKUP_UNAVAILABLE");
        expect(otherMode.opened).toEqual([]);
        expect(await eventCount(otherMode.catalog, sessionId)).toBe(before);
        expect(await otherMode.catalog.getSessionIdentity(sessionId)).toMatchObject({ mode: "default", identity: "x" });

        // Control: a new process that still registers x resumes the persisted session.
        sealRegistry(AMBIENT("x"), AMBIENT("reader"));
        const kept = await workerProcess(env, stateDir, cleanup);
        await kept.manager.getOrCreate(sessionId, { model: "gpt-test" }, { turnIndex: 1 });
        expect(kept.opened).toEqual([["resume", sessionId]]);
    });
});

describe("a Workflow agent step on a tree bound to a removed identity id", () => {
    const cleanup = [];
    const stateDirs = [];
    afterAll(async () => {
        while (cleanup.length) await cleanup.pop()();
        for (const dir of stateDirs) rmSync(dir, { recursive: true, force: true });
    });

    it("is refused before any effect: no client open, no event, and no new step row or prompt", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const stateDir = mkdtempSync(join(tmpdir(), "ps-turn-start-wf-"));
        stateDirs.push(stateDir);
        sealRegistry(AMBIENT("x"));
        const client = await sdkClient(env);
        cleanup.push(() => client.stop());
        const sent = [];
        // The Workflow agent host's client, with the step's prompt recorded instead of queued (no worker runs here).
        const hostClient = () => ({
            start: async () => {},
            stop: async () => {},
            createSession: async config => {
                await client.createSession(config);
                return { send: async prompt => { sent.push([config.sessionId, prompt]); } };
            },
        });
        const setup = await workerProcess(env, stateDir, cleanup);
        const createStep = clientWorkflowAgentChildCreator(hostClient, setup.catalog);
        const stepSpec = (workflowSessionId, sessionId = randomUUID()) => ({
            sessionId, parentSessionId: workflowSessionId, nestingLevel: 2, owner: ALICE, title: "Workflow step: check",
            prompt: "check", clientMessageId: `cm-${sessionId}`, sender: { kind: "agent", sessionId: workflowSessionId, display: "Workflow" },
        });

        // A root bound to x on the normal create path, its Workflow, and one agent step started while x is registered.
        const root = randomUUID();
        await client.createSession({ sessionId: root, owner: ALICE, identityId: "x" });
        const workflowSessionId = randomUUID();
        expect(await setup.catalog.createWorkflowSession(workflowSessionId, { parentSessionId: root, owner: ALICE,
            creationConfig: { workflow: { requestSha256: "identity-turn-start" } } })).toEqual({ created: true });
        const step = stepSpec(workflowSessionId);
        await createStep(step);
        expect(await setup.catalog.getSessionIdentity(step.sessionId)).toMatchObject({ mode: "default", identity: "x", rootSessionId: root });
        expect(sent.map(([id]) => id)).toEqual([step.sessionId]);
        const stepTurn = manager => manager.getOrCreate(step.sessionId, { model: "gpt-test", workflowAgentChild: true },
            { turnIndex: 0, workflowAgentTools: { workflowSessionId, nodeExecutionId: step.clientMessageId } });

        // A new process without x: the step's turn is refused before the client opens the step's session.
        const before = await eventCount(setup.catalog, step.sessionId);
        const workflowEventsBefore = await eventCount(setup.catalog, workflowSessionId);
        sealRegistry(AMBIENT("reader"));
        const removed = await workerProcess(env, stateDir, cleanup);
        const refused = await caught(() => stepTurn(removed.manager));
        expect(refused?.code, String(refused?.message)).toBe("IDENTITY_LOOKUP_UNAVAILABLE");
        expect(removed.opened).toEqual([]);
        expect(await eventCount(removed.catalog, step.sessionId)).toBe(before);
        expect(await eventCount(removed.catalog, workflowSessionId)).toBe(workflowEventsBefore);

        // A step that would start in that tree now: refused at create, so no row, no prompt and no event exist for it.
        const late = stepSpec(workflowSessionId);
        const lateRefused = await caught(() => createStep(late));
        expect(lateRefused?.code, String(lateRefused?.message)).toBe("IDENTITY_LOOKUP_UNAVAILABLE");
        expect(await removed.catalog.getSession(late.sessionId)).toBeNull();
        expect(sent.map(([id]) => id)).toEqual([step.sessionId]);
        expect(await eventCount(removed.catalog, workflowSessionId)).toBe(workflowEventsBefore);

        // Control: with x registered again the step's turn is not refused on identity.
        sealRegistry(AMBIENT("x"));
        const kept = await workerProcess(env, stateDir, cleanup);
        const outcome = await caught(() => stepTurn(kept.manager));
        expect(outcome, String(outcome?.message)).toBeNull();
        expect(kept.opened).toEqual([["create", step.sessionId]]);
    });
});
