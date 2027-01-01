/**
 * Turn start on a resumed session, through a real worker's turn path: the durable session orchestration, its runTurn
 * activity, the real SessionManager, the real PgSessionCatalog, Duroxide and the Copilot CLI. Only the model is faked
 * (scripted-model.mjs). The identity registry is per process, so each phase stops the worker, seals the next process's
 * registry and starts a replacement worker, which rehydrates the session.
 *
 * - Process 1 registers `x` (ambient). Sessions bound to `x` are created on the normal create path and each runs a turn
 *   that calls a counting tool.
 * - Process 2 registers no `x` (removed). A message to a session bound to `x` is refused with
 *   IDENTITY_LOOKUP_UNAVAILABLE at turn start: no model request, no tool call, no CMS event row and no Duroxide enqueue
 *   follow the message, and the session's state says why.
 * - Process 3 registers `x` on the owner-token broker (rebound to the other mode). Refused the same way.
 * - Control: process 4 registers `x` again. The same resume of a session bound to `x` runs a turn (model request, tool
 *   call, events).
 *
 * The edges are counted where they leave the worker: the scripted model's requests, the counting tool's handler,
 * PgSessionCatalog.recordEvents calls and event rows, and Duroxide Client enqueues (enqueueEvent, raiseEvent,
 * startOrchestration). SessionManager.getOrCreate is observed (not replaced) to read the refusal's code.
 *
 * Run: npx vitest run test/local/identity-turn-start-worker-resume.test.js
 */
import { describe, it, expect, afterAll, vi } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PilotSwarmClient, PilotSwarmWorker, defineTool } from "../helpers/local-workers.js";
import { registerScriptedProvider, FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { startScriptedModel } from "../helpers/scripted-model.mjs";
import { createCatalog } from "../helpers/cms-helpers.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { SessionManager } from "../../src/session-manager.ts";
import * as ownerAccess from "../../src/identity-user-fetch.ts";
import { createDelegatedCredentialRegistry } from "../../src/identity-credential-provider.ts";
import { registerBuiltinDelegatedCredentialProviders } from "../../src/identity-providers/index.ts";
import { serviceCredential, _setDefaultServiceCredentialFactoryForTests, _resetServiceCredentialForTests } from "../../src/service-credential.ts";
import {
    ambientProvider, declareNoInteractionPolicy, declareToolIdentity, ownerTokenBrokerProvider, registerIdentity,
    resetIdentityRegistryForTests, sealIdentityRegistry,
} from "../../src/identity-registry.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 300_000;
const TURN_TIMEOUT = 90_000;
const ALICE = Object.freeze({ provider: "test", subject: "alice-worker-resume" });
const PROBE = "turn_probe";

const AMBIENT = id => ({ id, label: id.toUpperCase(), provider: ambientProvider() });
const OWNER_BOUND = id => ({ id, label: id.toUpperCase(), provider: ownerTokenBrokerProvider(),
    policy: { ownerBound: true, sharing: "private", canBind: principal => principal !== null } });
const DEFAULT = { id: "default", label: "Default", provider: ambientProvider(), default: true };

/** A new process's registry: reset, register exactly `entries`, name the rule, seal; `x` may call the probe tool when registered ambient. */
function sealRegistry(...entries) {
    resetIdentityRegistryForTests();
    for (const entry of [DEFAULT, ...entries]) registerIdentity(entry);
    declareNoInteractionPolicy();
    const sealed = sealIdentityRegistry();
    if (sealed.get("x") && !sealed.get("x").ownerBound) declareToolIdentity(`tool:${PROBE}`, { visibleTo: ["default", "x"], runAs: "inherit" });
    return sealed;
}
afterAll(() => resetIdentityRegistryForTests());

const duroxide = createRequire(import.meta.url)("duroxide");

/** Counters at the worker's external edges. */
function edges() {
    const toolCalls = [];
    const eventWrites = [];
    const enqueues = [];
    const opens = [];
    const probe = defineTool(PROBE, {
        description: "Counts its calls.",
        parameters: { type: "object", properties: {} },
        handler: async (_args, invocation) => { toolCalls.push(invocation?.sessionId ?? null); return "PROBE_OK"; },
    });
    const record = PgSessionCatalog.prototype.recordEvents;
    vi.spyOn(PgSessionCatalog.prototype, "recordEvents").mockImplementation(async function (sessionId, events, ...rest) {
        eventWrites.push({ sessionId, types: (events ?? []).map(e => e?.eventType) });
        return record.call(this, sessionId, events, ...rest);
    });
    for (const method of ["enqueueEvent", "raiseEvent", "startOrchestration"]) {
        const original = duroxide.Client?.prototype?.[method];
        if (typeof original !== "function") continue;
        vi.spyOn(duroxide.Client.prototype, method).mockImplementation(function (...args) {
            enqueues.push({ method, instance: args[0] });
            return original.apply(this, args);
        });
    }
    const getOrCreate = SessionManager.prototype.getOrCreate;
    vi.spyOn(SessionManager.prototype, "getOrCreate").mockImplementation(async function (sessionId, ...rest) {
        try {
            const session = await getOrCreate.call(this, sessionId, ...rest);
            opens.push({ sessionId, ok: true });
            return session;
        } catch (error) {
            opens.push({ sessionId, ok: false, code: error?.code ?? null, message: String(error?.message ?? error) });
            throw error;
        }
    });
    return { probe, toolCalls, eventWrites, enqueues, opens };
}

function startWorker(env, modelProvidersPath, probe, nodeId) {
    const worker = new PilotSwarmWorker({
        store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema, factsSchema: env.factsSchema,
        sessionStateDir: env.sessionStateDir, workerNodeId: nodeId, disableManagementAgents: true,
        logLevel: process.env.DUROXIDE_LOG_LEVEL || "error", modelProvidersPath,
    });
    worker.registerTools([probe]);
    return worker;
}

async function waitFor(check, timeoutMs, what) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise(resolve => setTimeout(resolve, 250));
    }
}

describe("a worker resumes a session whose identity id a later registry removed or rebound", () => {
    const cleanup = [];
    afterAll(async () => {
        while (cleanup.length) await cleanup.pop()().catch(() => {});
        vi.restoreAllMocks();
    });

    it("refuses the turn with IDENTITY_LOOKUP_UNAVAILABLE before any model request, tool call, event or enqueue; runs it while x is registered",
        { timeout: TIMEOUT }, async () => {
            const env = await getEnv();
            const edge = edges();
            const model = await startScriptedModel({
                respond: (_body, position) => (position.step === 0
                    ? { tools: [{ name: PROBE, args: {} }] }
                    : { content: position.toolResults.some(r => r.includes("PROBE_OK")) ? "TURN_RAN" : "PROBE_MISSING" }),
            });
            cleanup.push(() => model.close());
            const modelProvidersPath = await registerScriptedProvider(env, model.baseUrl);
            const catalog = await createCatalog(env);
            cleanup.push(() => catalog.close());

            // Process 1: x registered. Three sessions bound to x, each created on the normal create path and run once.
            sealRegistry(AMBIENT("x"));
            let worker = startWorker(env, modelProvidersPath, edge.probe, "resume-p1");
            await worker.start();
            const client = new PilotSwarmClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
                factsSchema: env.factsSchema, modelProvidersPath });
            await client.start();
            cleanup.push(() => client.stop());
            cleanup.push(() => worker.stop());
            const bound = {};
            for (const name of ["removed", "rebound", "control"]) {
                bound[name] = await client.createSession({ sessionId: randomUUID(), owner: ALICE, identityId: "x", model: FIXTURE_QUALIFIED_MODEL,
                    toolNames: [PROBE] });
                expect(await bound[name].sendAndWait(`first turn of ${name}`, TURN_TIMEOUT)).toBe("TURN_RAN");
                expect(await catalog.getSessionIdentity(bound[name].sessionId)).toMatchObject({ mode: "default", identity: "x" });
            }
            expect(edge.toolCalls).toHaveLength(3);
            await worker.stop();

            /** Sends one message to a bound session on a new worker process sealed with `entries`; returns what crossed each edge. */
            const resumeOn = async (name, nodeId, entries, settle) => {
                sealRegistry(...entries);
                worker = startWorker(env, modelProvidersPath, edge.probe, nodeId);
                await worker.start();
                const session = bound[name];
                const before = {
                    model: model.requests.length, tools: edge.toolCalls.length, writes: edge.eventWrites.length,
                    enqueues: edge.enqueues.length, opens: edge.opens.length,
                    rows: (await catalog.getSessionEvents(session.sessionId)).length,
                };
                await session.send(`second turn of ${name}`);
                const sentAt = { enqueues: edge.enqueues.length, writes: edge.eventWrites.length };
                await settle(session, before);
                // Anything still in flight after the outcome lands too.
                await new Promise(resolve => setTimeout(resolve, 3_000));
                const after = {
                    model: model.requests.slice(before.model),
                    tools: edge.toolCalls.slice(before.tools),
                    writesBySend: edge.eventWrites.slice(before.writes, sentAt.writes),
                    writes: edge.eventWrites.slice(sentAt.writes).filter(w => w.sessionId === session.sessionId),
                    enqueuesBySend: edge.enqueues.slice(before.enqueues, sentAt.enqueues),
                    enqueues: edge.enqueues.slice(sentAt.enqueues),
                    opens: edge.opens.slice(before.opens).filter(o => o.sessionId === session.sessionId),
                    rows: (await catalog.getSessionEvents(session.sessionId)).slice(before.rows),
                    row: await catalog.getSession(session.sessionId),
                };
                await worker.stop();
                return after;
            };
            // Settles on the refusal (state error), or on the turn running (a model request or a tool call after the message).
            const refusal = (session, before) => waitFor(async () => {
                const row = await catalog.getSession(session.sessionId);
                return row?.state === "error" || model.requests.length > before.model || edge.toolCalls.length > before.tools ? row : null;
            }, TURN_TIMEOUT, "the resumed turn's outcome");

            const assertRefused = (seen, label) => {
                // The message itself reached the session's orchestration (the counting Duroxide client saw its enqueue).
                expect(seen.enqueuesBySend.length, `${label}: the message's enqueue`).toBeGreaterThan(0);
                // The edges: nothing crossed them after the message.
                expect(seen.model.length, `${label}: model requests`).toBe(0);
                expect(seen.tools, `${label}: tool calls`).toEqual([]);
                expect(seen.writes, `${label}: event writes`).toEqual([]);
                expect(seen.rows.map(r => r.eventType), `${label}: event rows`).toEqual([]);
                expect(seen.enqueues, `${label}: enqueues after the message`).toEqual([]);
                // The worker's turn path opened the session and was refused with IDENTITY_LOOKUP_UNAVAILABLE every time.
                const refusedOpens = seen.opens.filter(o => !o.ok);
                expect(refusedOpens.length, `${label}: the turn path opened the session ${JSON.stringify(seen.opens)}`).toBeGreaterThan(0);
                for (const open of seen.opens) expect(open, label).toMatchObject({ ok: false, code: "IDENTITY_LOOKUP_UNAVAILABLE" });
                expect(seen.row).toMatchObject({ state: "error" });
                expect(String(seen.row.lastError)).toMatch(/no longer registered/);
            };

            // Process 2: x removed.
            const removed = await resumeOn("removed", "resume-p2", [AMBIENT("reader")], refusal);
            assertRefused(removed, "removed");

            // Process 3: x rebound to the owner-token broker (the other mode).
            const rebound = await resumeOn("rebound", "resume-p3", [OWNER_BOUND("x")], refusal);
            assertRefused(rebound, "rebound");
            expect(await catalog.getSessionIdentity(bound.rebound.sessionId)).toMatchObject({ mode: "default", identity: "x" });

            // Control, process 4: x registered again; the same resume runs a turn.
            let answer;
            const control = await resumeOn("control", "resume-p4", [AMBIENT("x"), AMBIENT("reader")], async (session, before) => {
                answer = await waitFor(async () => {
                    const row = await catalog.getSession(session.sessionId);
                    return row?.state === "error" ? `error: ${row.lastError}` : edge.toolCalls.length > before.tools && row?.state === "idle" ? "ran" : null;
                }, TURN_TIMEOUT, "the control turn");
            });
            expect(answer).toBe("ran");
            expect(control.opens.length).toBeGreaterThan(0);
            for (const open of control.opens) expect(open).toMatchObject({ ok: true });
            expect(control.enqueuesBySend.length).toBeGreaterThan(0);
            expect(control.model.length).toBeGreaterThan(0);
            expect(control.writes.length).toBeGreaterThan(0);
            expect(control.tools).toHaveLength(1);
            expect(control.rows.some(r => r.eventType === "assistant.message")).toBe(true);
            expect(control.row.state).not.toBe("error");
        });
});

it("keeps the owner's binding when the resumed worker receives a 401; only a default session calls as default",
    { timeout: TIMEOUT }, async () => {
        await using resources = new AsyncDisposableStack();
        const env = getEnv();
        const toolName = "owner_status_probe";
        const ownerId = randomUUID(), controlId = randomUUID();
        const seed = `prime ${ownerId}`, resume = `probe ${ownerId}`, control = `probe ${controlId}`;
        const { scopedFixtureKeyProviderEnv, BEARER_CREDENTIAL, FIXTURE_RESOURCE, FIXTURE_RESOURCE_KEY, FIXTURE_RESOURCE_HOST,
            FIXTURE_KEY_ID, FIXTURE_TENANT_ID }
            = await import("../support/identity-token-fixture.mjs");
        const credentialEnv = scopedFixtureKeyProviderEnv(resources);
        const providers = registerBuiltinDelegatedCredentialProviders(createDelegatedCredentialRegistry(), credentialEnv);
        const target = `https://${FIXTURE_RESOURCE_HOST}/status`;
        const token = `fixture-owner-${randomUUID()}`, defaultToken = `fixture-default-${randomUUID()}`;
        const sends = [], handlers = [], blocked = [];
        const service = async (route, input, init) => {
            const request = new Request(input, init);
            const header = request.headers.get("authorization");
            const actor = header === `Bearer ${token}` ? "owner" : header === `Bearer ${defaultToken}` ? "default" : "other";
            sends.push({ route, url: request.url, actor });
            return new Response(null, { status: actor === "owner" ? 401 : actor === "default" ? 200 : 403 });
        };
        const injectedFetch = (input, init) => service("injected", input, init);
        const defaultGetToken = vi.fn(async () => ({ token: defaultToken, expiresOnTimestamp: Date.now() + 3_600_000 }));
        _resetServiceCredentialForTests();
        resources.defer(_resetServiceCredentialForTests);
        _setDefaultServiceCredentialFactoryForTests(() => ({ getToken: defaultGetToken }));

        // The broker represents a granted credential, not a pending approval. Keep the real dispatch and credential guards.
        const lease = {};
        const broker = {
            getToken: vi.fn(async ({ sessionId, rootSessionId, owner, resourceKey }) => {
                expect({ sessionId, rootSessionId, owner, resourceKey }).toEqual({
                    sessionId: ownerId, rootSessionId: ownerId, owner: ALICE, resourceKey: FIXTURE_RESOURCE_KEY,
                });
                return { token, credential: BEARER_CREDENTIAL, expiresAt: Date.now() + 3_600_000, lease };
            }),
            assertCurrent: vi.fn(async supplied => { expect(supplied).toBe(lease); }),
        };
        const makeDelegation = ownerAccess.createIdentityUserDelegation;
        resources.defer(() => vi.restoreAllMocks());
        vi.spyOn(ownerAccess, "createIdentityUserDelegation").mockImplementation(options =>
            makeDelegation({ ...options, env: credentialEnv, providers, broker, fetch: injectedFetch }));

        const model = resources.adopt(await startScriptedModel({ respond: (_body, p) => {
            if (p.lastUserText.includes(seed)) return { content: "primed" };
            if (p.step === 0) return { tools: [{ name: toolName, args: {} }] };
            const result = p.toolResults.join("\n");
            return { content: result.includes("probe-http:401") ? "received 401"
                : result.includes("probe-http:200") ? "received 200" : "unexpected tool result" };
        } }), m => m.close());
        // Global fetch is independent of the injected owner transport. Only the loopback model uses a socket.
        const fixtureFetch = globalThis.fetch;
        const modelOrigin = new URL(model.baseUrl).origin;
        const tokenEndpoint = `https://login.microsoftonline.com/${FIXTURE_TENANT_ID}/oauth2/v2.0/token`;
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input);
            if (url.hostname === FIXTURE_RESOURCE_HOST) return service("global", input, init);
            if (url.origin === modelOrigin) return fixtureFetch(input, { ...init, redirect: "error" });
            const endpoint = url.origin + url.pathname;
            if (endpoint === tokenEndpoint || endpoint === `${FIXTURE_KEY_ID}/wrapkey` || endpoint === `${FIXTURE_KEY_ID}/unwrapkey`) {
                return fixtureFetch(input, init);
            }
            blocked.push(url.origin);
            throw new Error("Unexpected global fetch destination in the resumed-owner fixture");
        });
        // Cross the two routes deliberately: route and credential are independent observations.
        expect((await injectedFetch(target, { headers: { authorization: `Bearer ${defaultToken}` } })).status).toBe(200);
        expect((await globalThis.fetch(target, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
        expect(sends).toEqual([{ route: "injected", url: target, actor: "default" }, { route: "global", url: target, actor: "owner" }]);
        const controlsEnd = sends.length;
        const modelPath = await registerScriptedProvider(env, model.baseUrl);
        const catalog = resources.adopt(await createCatalog(env), c => c.close());
        const start = async (scope, nodeId) => {
            sealRegistry(OWNER_BOUND("x"));
            declareToolIdentity(`tool:${toolName}`, { visibleTo: ["x", "default"], runAs: "inherit" });
            const probe = { ...defineTool(toolName, {
                description: "Read the fixture service status.", parameters: { type: "object", properties: {} },
                handler: async (_args, inv) => {
                    handlers.push([nodeId, inv.durableSessionId, inv.callerIdentityId, inv.runAsIdentityId]);
                    const send = ownerAccess.currentIdentityUserFetch();
                    let response;
                    if (send) {
                        response = await send({ audience: FIXTURE_RESOURCE }, target);
                    } else {
                        const credential = await serviceCredential(toolName).getToken(FIXTURE_RESOURCE);
                        response = await globalThis.fetch(new Request(target, { headers: { authorization: `Bearer ${credential.token}` } }));
                    }
                    return `probe-http:${response.status}`;
                },
            }), identityCredential: "user" };
            const worker = scope.adopt(startWorker(env, modelPath, probe, nodeId), w => w.stop());
            await worker.start();
        };
        const client = resources.adopt(new PilotSwarmClient({ store: env.store, duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema, factsSchema: env.factsSchema, modelProvidersPath: modelPath }), c => c.stop());
        let ownerSession, binding;
        const options = { owner: ALICE, model: FIXTURE_QUALIFIED_MODEL, toolNames: [toolName] };
        {
            await using first = new AsyncDisposableStack();
            await start(first, "row4-first");
            await client.start();
            ownerSession = await client.createSession({ ...options, sessionId: ownerId, identityId: "x" });
            expect(await ownerSession.sendAndWait(seed, TURN_TIMEOUT)).toBe("primed");
            binding = await catalog.getSessionIdentity(ownerId);
            expect(binding).toMatchObject({ mode: "user", identity: "x", binding: "owner-token-broker", rootSessionId: ownerId, ...ALICE });
            expect(sends.slice(controlsEnd)).toEqual([]);
        }
        await using replacement = new AsyncDisposableStack();
        await start(replacement, "row4-replacement");
        const enqueue = vi.spyOn(duroxide.Client.prototype, "enqueueEvent");
        const startInstance = vi.spyOn(duroxide.Client.prototype, "startOrchestrationVersioned");
        const defaultSession = await client.createSession({ ...options, sessionId: controlId, identityId: "default" });
        expect(await defaultSession.sendAndWait(control, TURN_TIMEOUT)).toBe("received 200");
        expect(sends.slice(controlsEnd)).toEqual([{ route: "global", url: target, actor: "default" }]);
        expect(defaultGetToken.mock.calls).toEqual([[FIXTURE_RESOURCE]]);
        expect(broker.getToken).not.toHaveBeenCalled();
        expect(startInstance.mock.calls.some(([id]) => id === `session-${controlId}`)).toBe(true);

        expect(await ownerSession.sendAndWait(resume, TURN_TIMEOUT)).toBe("received 401");
        expect(model.sessionRequests(seed).some(r => r.position.lastUserText.includes(resume))).toBe(true);
        expect(await catalog.getSessionIdentity(ownerId)).toEqual(binding);
        expect(handlers).toEqual([
            ["row4-replacement", controlId, "default", "default"], ["row4-replacement", ownerId, "x", "x"],
        ]);
        expect(broker.getToken).toHaveBeenCalledTimes(1);
        expect(broker.assertCurrent).toHaveBeenCalledTimes(1);
        // Through the reply only: these are JS client calls and a CMS child-row read, not native queue observations.
        // The reused client already knows the owner's orchestration; a versioned start is not needed for this input.
        const attributable = args => args[0] === `session-${ownerId}` || JSON.stringify(args.slice(1)).includes(ownerId);
        expect(enqueue.mock.calls.filter(attributable).map(([id, queue, payload]) => [id, queue, JSON.parse(payload).prompt]))
            .toEqual([[`session-${ownerId}`, "messages", resume]]);
        expect(startInstance.mock.calls.filter(attributable)).toEqual([]);
        expect((await catalog.listSessions()).filter(row => row.parentSessionId === ownerId)).toEqual([]);
        await replacement.disposeAsync();
        expect(defaultGetToken.mock.calls).toEqual([[FIXTURE_RESOURCE]]);
        expect(sends.slice(controlsEnd)).toEqual([
            { route: "global", url: target, actor: "default" }, { route: "injected", url: target, actor: "owner" },
        ]);
        expect(blocked).toEqual([]);
    });
