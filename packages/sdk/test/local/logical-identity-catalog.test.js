/**
 * Requirement 16, list_logical_identities, on the real SessionManager and the real PgSessionCatalog. Only the Copilot
 * client (the model) is faked; sessions are created on the normal SDK create path.
 *
 * The tool answers from the session's persisted state only: its tree owner and its bound identity. It never uses a
 * viewer or a turn sender, and it gives the same answer in a root, a sub-agent, a Workflow agent step and a resumed
 * (scheduled) turn. The owner's picker context is the one the tree's root was created in (stored at create, option A,
 * as { surface, personSignedIn } under the REQ16 visibility rule): every case creates its root as one caller kind and
 * compares with the live picker of that caller kind (As Me only where a person signed in). A missing owner, a root without a stored
 * context (a legacy row) and a policy failure refuse with fixed codes. The call writes nothing and asks for no token.
 *
 * Run: npx vitest run test/local/logical-identity-catalog.test.js
 */
import { describe, it, expect, afterAll, vi } from "vitest";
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
import { guardIdentitySessionToolHandlers } from "../../src/identity-sessions.ts";
import {
    ambientProvider, BIND_SETUP_REQUIRED, declareNoInteractionPolicy, discoveryContext, identityRegistry, ownerTokenBrokerProvider, registerIdentity,
    resetIdentityRegistryForTests, sealIdentityRegistry,
} from "../../src/identity-registry.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const ALICE = Object.freeze({ provider: "test", subject: `alice-li-${randomUUID()}` });
const BOB = Object.freeze({ provider: "test", subject: `bob-li-${randomUUID()}` });
// Who may still choose "me"; a test removes Alice to revoke her right while her session stays bound to it.
const MAY_CHOOSE_ME = new Set();

function sealRegistry() {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", description: "The deployment's shared environment.", provider: ambientProvider(), default: true });
    registerIdentity({ id: "me", label: "Me", description: "Your own sign-in.", provider: ownerTokenBrokerProvider(),
        policy: { ownerBound: true, sharing: "private", canBind: principal => MAY_CHOOSE_ME.has(principal?.subject) } });
    // Only Bob may choose ops: a viewer's or a sender's choices must never appear in Alice's answer.
    registerIdentity({ id: "ops", label: "Ops", description: "Operations tooling.", provider: ambientProvider(),
        policy: { canBind: principal => principal?.subject === BOB.subject } });
    // Security's list: a surface-dependent row (the portal picker only) and a row the picker shows disabled.
    registerIdentity({ id: "portal-only", label: "Portal", description: "Portal only.", provider: ambientProvider(),
        policy: { canBind: (_principal, ctx) => ctx?.surface === "portal" } });
    registerIdentity({ id: "setup", label: "Setup", description: "Needs setup.", provider: ambientProvider(),
        policy: { bindPrerequisite: () => ({ ok: false, code: BIND_SETUP_REQUIRED }) } });
    declareNoInteractionPolicy();
    return sealIdentityRegistry();
}
afterAll(() => resetIdentityRegistryForTests());

async function caught(call) {
    try { await call(); return null; } catch (error) { return error; }
}

/** The owner's picker for a context, projected as the contract says: the rows the picker offers, [id, description]. */
/** The live picker of a caller kind ({ live: [surface, personSignedIn] }), as the portal and direct-store pickers call it. */
function picker(owner, ctx) {
    return identityRegistry().listBindable({ provider: owner.provider, subject: owner.subject }, discoveryContext(...ctx.live))
        .identities.filter(row => row.available !== false).map(row => [row.id, row.description ?? row.label]);
}

const WRITE = /^(create|update|set|save|delete|record|upsert|mark|claim|insert|append|write|bind|rebind|touch)/i;

async function workerProcess(env, stateDir, cleanup, catalogHook) {
    const real = await PgSessionCatalog.create(env.store, env.cmsSchema);
    await real.initialize();
    const writes = [];
    let counting = false;
    // Every catalog call goes to the real catalog; while a tool call runs, a write-shaped call is recorded.
    const catalog = new Proxy(real, { get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        return (...args) => { if (counting && WRITE.test(String(prop))) writes.push(String(prop)); return value.apply(target, args); };
    } });
    const contexts = [];
    // Every read of a tree's stored picker context is recorded (and may be replaced by a test).
    const observed = new Proxy(catalog, { get(target, prop, receiver) {
        if (prop === "getTreeBindContext") {
            return async (sessionId) => { contexts.push(sessionId); return catalogHook ? catalogHook(sessionId, real) : real.getTreeBindContext(sessionId); };
        }
        return Reflect.get(target, prop, receiver);
    } });
    const manager = new SessionManager(undefined, null, { frameworkBasePrompt: "base", nativeSubagents: "off" }, stateDir);
    manager.setSessionCatalog(observed);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }) });
    const opened = new Map();
    const handle = config => ({ sessionId: config.sessionId, disconnect: async () => {}, registerTools: () => {},
        rpc: { tasks: { list: async () => ({ tasks: [] }) } } });
    manager.ensureClient = async () => ({
        createSession: async config => { mkdirSync(join(stateDir, config.sessionId), { recursive: true }); opened.set(config.sessionId, config); return handle(config); },
        resumeSession: async (id, config) => { opened.set(id, config); return handle(config); },
        deleteSession: async () => {},
    });
    cleanup.push(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        await real.close();
    });
    /**
     * Calls the session's list_logical_identities tool as a turn dispatches it: offered in the session's CLI config, its
     * handler built for the turn (buildToolHandlers), behind the Run-as-me guard when the session is one, and the tool
     * identity check. The answer, or the refusal's code.
     */
    const call = async sessionId => {
        const offered = (opened.get(sessionId)?.tools ?? []).some(t => t.name === "list_logical_identities");
        const managed = manager.sessions.get(sessionId);
        if (!offered || !managed) return { offered: false };
        const built = managed.buildToolHandlers({ pendingActions: [], queuedActions: [], session: managed.copilotSession,
            waitThreshold: 30, stop: new AbortController(), toolCallCounts: new Map() });
        const turnTools = managed.config.identityRestricted === true
            ? guardIdentitySessionToolHandlers(built, { durableSessionId: sessionId }, managed.config.workflowAgentChild === true ? "workflow-agent-step" : "root")
            : built;
        const tool = managed.guardToolIdentity(turnTools).find(t => t.name === "list_logical_identities");
        if (!tool) return { offered: false };
        counting = true;
        try {
            const out = await tool.handler({}, { sessionId, toolCallId: `call-${randomUUID()}`, toolName: "list_logical_identities", arguments: {} });
            if (typeof out === "string") return { ok: JSON.parse(out), raw: out };
            const text = String(out?.textResultForLlm ?? out?.error ?? "");
            return { code: /([A-Z][A-Z_]+):/.exec(text)?.[1] ?? null, raw: JSON.stringify(out) };
        } finally { counting = false; }
    };
    return { catalog: real, manager, opened, contexts, writes, call };
}

async function sdkClient(env) {
    const modelProvidersPath = await registerScriptedProvider(env, "http://127.0.0.1:9/v1");
    const client = new PilotSwarmClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
        factsSchema: env.factsSchema, modelProvidersPath });
    await client.start();
    return client;
}

// Caller kinds: the create context a root is created in, and the live picker of that caller kind (REQ16 rule).
const CONTEXTS = [
    { kind: "portal person", create: { surface: "portal", personSignedIn: true }, live: ["portal", true] },
    { kind: "portal, no person", create: { surface: "portal" }, live: ["portal", false] },
    // A direct-store SDK root bound to an owner is no person, even when its caller claims one.
    { kind: "direct-store sdk", create: { surface: "sdk", personSignedIn: true }, live: ["sdk", false] },
];

describe.each(CONTEXTS)("list_logical_identities for a root created by $kind", (ctx) => {
    const cleanup = [];
    const stateDirs = [];
    afterAll(async () => {
        while (cleanup.length) await cleanup.pop()();
        for (const dir of stateDirs) rmSync(dir, { recursive: true, force: true });
    });

    async function setup() {
        const env = getEnv();
        const stateDir = mkdtempSync(join(tmpdir(), "ps-li-catalog-"));
        stateDirs.push(stateDir);
        MAY_CHOOSE_ME.clear(); MAY_CHOOSE_ME.add(ALICE.subject); MAY_CHOOSE_ME.add(BOB.subject);
        sealRegistry();
        const client = await sdkClient(env);
        cleanup.push(() => client.stop());
        const worker = await workerProcess(env, stateDir, cleanup);
        return { env, client, worker, stateDir };
    }

    it("a root, a sub-agent, a Workflow agent step and a resumed turn all answer the owner's picker and the bound identity",
        { timeout: TIMEOUT }, async () => {
            const { client, worker } = await setup();
            const root = randomUUID();
            await client.createSession({ sessionId: root, owner: ALICE, identityId: "default", identityBindContext: { ...ctx.create, route: "generic" } });
            const child = randomUUID();
            await client.createSession({ sessionId: child, parentSessionId: root, nestingLevel: 1, owner: ALICE, identityAccess: { sessionId: root } });
            const workflowSessionId = randomUUID();
            expect(await worker.catalog.createWorkflowSession(workflowSessionId, { parentSessionId: root, owner: ALICE,
                creationConfig: { workflow: { requestSha256: "li-catalog" } } })).toEqual({ created: true });
            const hostClient = () => ({ start: async () => {}, stop: async () => {},
                createSession: async config => { await client.createSession(config); return { send: async () => {} }; } });
            const step = { sessionId: randomUUID(), parentSessionId: workflowSessionId, nestingLevel: 2, owner: ALICE, title: "Workflow step: li",
                prompt: "li", clientMessageId: `cm-${randomUUID()}`, sender: { kind: "agent", sessionId: workflowSessionId, display: "Workflow" } };
            await clientWorkflowAgentChildCreator(hostClient, worker.catalog)(step);

            const expected = { selectable: picker(ALICE, ctx), current: ["default", "The deployment's shared environment."] };
            const identityBefore = await worker.catalog.getSessionIdentity(root);

            await worker.manager.getOrCreate(root, { model: "gpt-test" }, { turnIndex: 0 });
            expect(await worker.call(root)).toMatchObject({ ok: expected });
            await worker.manager.getOrCreate(child, { model: "gpt-test" }, { turnIndex: 0 });
            expect(await worker.call(child)).toMatchObject({ ok: expected });
            await worker.manager.getOrCreate(step.sessionId, { model: "gpt-test", workflowAgentChild: true },
                { turnIndex: 0, workflowAgentTools: { workflowSessionId, nodeExecutionId: step.clientMessageId } });
            expect(await worker.call(step.sessionId)).toMatchObject({ ok: expected });
            // A scheduled wake: the warm session is gone, the next turn resumes it with no user in the call.
            await worker.manager.dropWarmSession(root);
            await worker.manager.getOrCreate(root, { model: "gpt-test" }, { turnIndex: 1 });
            expect(await worker.call(root)).toMatchObject({ ok: expected });

            // Each call read the tree's stored context; Security's rows follow it.
            expect(worker.contexts.length).toBeGreaterThanOrEqual(4);
            const names = expected.selectable.map(([name]) => name);
            expect(names).not.toContain("setup");
            expect(names.includes("portal-only")).toBe(ctx.live[0] === "portal");
            expect(names.includes("me")).toBe(ctx.live[1] === true);
            // Read only: nothing written, the binding unchanged.
            expect(worker.writes).toEqual([]);
            expect(await worker.catalog.getSessionIdentity(root)).toEqual(identityBefore);
        });

    it("a session Bob views, or that Bob's message wakes, answers Alice's choices, never Bob's", { timeout: TIMEOUT }, async () => {
        const { client, worker } = await setup();
        const root = randomUUID();
        await client.createSession({ sessionId: root, owner: ALICE, identityId: "default", identityBindContext: { ...ctx.create, route: "generic" } });
        await worker.manager.getOrCreate(root, { model: "gpt-test" }, { turnIndex: 0 });
        const answer = await worker.call(root);
        expect(answer.ok.selectable).toEqual(picker(ALICE, ctx));
        expect(answer.ok.selectable.map(([name]) => name)).not.toContain("ops");
        expect(picker(BOB, ctx).map(([name]) => name)).toContain("ops");
        expect(answer.raw).not.toContain(BOB.subject);
        expect(answer.raw).not.toContain(ALICE.subject);
    });

    // A restricted client cannot create an owner-bound root at all (the picker withholds it), so this case needs one that can.
    it.skipIf(ctx.create.restrictedClient === true)("an owner-bound session whose owner lost the right keeps it as current only", { timeout: TIMEOUT }, async () => {
        const { client, worker } = await setup();
        const root = randomUUID();
        await client.createSession({ sessionId: root, owner: ALICE, identityId: "me", identityBindContext: { ...ctx.create, route: "generic" } });
        await worker.manager.getOrCreate(root, { model: "gpt-test" }, { turnIndex: 0 });
        expect(await worker.call(root)).toMatchObject({ ok: { selectable: picker(ALICE, ctx), current: ["me", "Your own sign-in."] } });
        MAY_CHOOSE_ME.delete(ALICE.subject);
        const revoked = await worker.call(root);
        expect(revoked.ok).toEqual({ selectable: picker(ALICE, ctx), current: ["me", "Your own sign-in."] });
        expect(revoked.ok.selectable.map(([name]) => name)).not.toContain("me");
        expect(Object.keys(revoked.ok).sort()).toEqual(["current", "selectable"]);
    });
});

describe("list_logical_identities refusals", () => {
    const cleanup = [];
    const stateDirs = [];
    afterAll(async () => {
        while (cleanup.length) await cleanup.pop()();
        for (const dir of stateDirs) rmSync(dir, { recursive: true, force: true });
    });

    async function setup(catalogHook) {
        const env = getEnv();
        const stateDir = mkdtempSync(join(tmpdir(), "ps-li-refuse-"));
        stateDirs.push(stateDir);
        MAY_CHOOSE_ME.clear(); MAY_CHOOSE_ME.add(ALICE.subject);
        sealRegistry();
        const client = await sdkClient(env);
        cleanup.push(() => client.stop());
        return { env, client, worker: await workerProcess(env, stateDir, cleanup, catalogHook) };
    }

    it("a session without an owner, and a system session, refuse LOGICAL_IDENTITY_OWNER_UNKNOWN, never default", { timeout: TIMEOUT }, async () => {
        const { worker } = await setup();
        const ownerless = randomUUID();
        await worker.catalog.createSession(ownerless, { model: "gpt-test", ...rootBinding() });
        const system = randomUUID();
        await worker.catalog.createSession(system, { model: "gpt-test", isSystem: true, ...rootBinding() });
        for (const id of [ownerless, system]) {
            await worker.manager.getOrCreate(id, { model: "gpt-test" }, { turnIndex: 0 });
            const answer = await worker.call(id);
            expect(answer.code, answer.raw).toBe("LOGICAL_IDENTITY_OWNER_UNKNOWN");
            expect(answer.raw).not.toMatch(/"selectable"|"current"/);
        }
    });

    it("a root without a stored picker context, or a failed read of it, refuses LOGICAL_IDENTITY_CONTEXT_UNAVAILABLE; it never assumes one",
        { timeout: TIMEOUT }, async () => {
        const { env, client } = await setup();
        for (const catalogHook of [() => null, () => { throw new Error("context store down"); }]) {
            const stateDir = mkdtempSync(join(tmpdir(), "ps-li-refuse-"));
            stateDirs.push(stateDir);
            const worker = await workerProcess(env, stateDir, cleanup, catalogHook);
            const root = randomUUID();
            await client.createSession({ sessionId: root, owner: ALICE, identityId: "default", identityBindContext: { surface: "portal", route: "generic" } });
            await worker.manager.getOrCreate(root, { model: "gpt-test" }, { turnIndex: 0 });
            const answer = await worker.call(root);
            expect(answer.code, answer.raw).toBe("LOGICAL_IDENTITY_CONTEXT_UNAVAILABLE");
            expect(answer.raw).not.toContain("context store down");
        }
    });

    it("a policy that throws refuses IDENTITY_BIND_CHECK_UNAVAILABLE with no partial list and no token request", { timeout: TIMEOUT }, async () => {
        const { client, worker } = await setup();
        const root = randomUUID();
        // A person's root: only there is the owner-bound policy consulted (REQ16: no person never sees As Me).
        await client.createSession({ sessionId: root, owner: ALICE, identityId: "default", identityBindContext: { surface: "portal", route: "generic", personSignedIn: true } });
        await worker.manager.getOrCreate(root, { model: "gpt-test" }, { turnIndex: 0 });
        // The registry's providers are frozen; no provider is reachable from here but through fetch, which is watched.
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        try {
            const fine = await worker.call(root);
            expect(fine.ok.current).toEqual(["default", "The deployment's shared environment."]);
            // canBind of "me" now throws.
            MAY_CHOOSE_ME.has = () => { throw new Error("policy backend down tenant 0a1b2c3d"); };
            try {
                const refused = await worker.call(root);
                expect(refused.code, refused.raw).toBe("IDENTITY_BIND_CHECK_UNAVAILABLE");
                expect(refused.raw).not.toMatch(/"selectable"|tenant 0a1b2c3d|policy backend/);
            } finally { delete MAY_CHOOSE_ME.has; }
            expect(fetchSpy).not.toHaveBeenCalled();
        } finally {
            fetchSpy.mockRestore();
        }
    });
});
