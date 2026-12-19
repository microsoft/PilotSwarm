/**
 * Item 17 on PostgreSQL: changing only the logical identity (same owner, provider rows, budget and Decision default) does
 * not change the decide offer, the guarded invocation, the admitted model and provider, the ledger row, or the
 * regeneration distiller's model and provider. Three sessions of one owner: default, As Me (owner-bound "user", admitted
 * through the normal root admission) and a third registered identity ("reader", no model rows).
 *
 * Real: the CMS catalog and its provider store (budget admission, ledger claim and settle), the SessionManager offer and
 * its identity guards, the decide tool, the systemone adapter, regen admission. Fake: only the Decision endpoint (an
 * injected fetch) and the Copilot client the in-process distiller would open (the provider edge).
 *
 * Every module is the src build, so the identity registry the catalog checks admissions against is the one this file seals.
 *
 * Run from packages/sdk: node --env-file-if-exists=../../.env ../../node_modules/vitest/vitest.mjs run test/local/identity-model-parity.test.js
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { PgSessionCatalog } from "../../src/cms.ts";
import { loadModelProviderTypes } from "../../src/model-providers.ts";
import { SessionManager } from "../../src/session-manager.ts";
import { guardAgentCeilingToolHandlers } from "../../src/managed-session.ts";
import { guardIdentitySessionToolHandlers } from "../../src/identity-sessions.ts";
import { createDecisionProvider } from "../../src/decision-provider.ts";
import { resolveRuntimeDecisionProvider } from "../../src/provider-catalog.ts";
import { runRegenDistill, distillInputName } from "../../src/regen-worker.ts";
import { registerActivities } from "../../src/session-proxy.ts";
import { FilesystemArtifactStore } from "../../src/session-store.ts";
import { eligibleModelProviderIds } from "../../src/model-eligibility.ts";
import { createDistillerTools, distillerSessionIdFor, REGEN_DISTILLER_SERVICE_KIND } from "../../src/distiller-tools.ts";
import {
    ambientProvider, registerIdentity, resetIdentityRegistryForTests, sealIdentityRegistry, validateToolIdentityDeclarations,
} from "../../src/identity-registry.ts";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../src/builtin-tool-names.ts";
import { resetUserSessionSettingsForTests } from "../../src/user-session-settings.ts";
import { admittedUserRoot, registerRunAsMeIdentities } from "../helpers/run-as-me-src.js";
import { useSuiteEnv } from "../helpers/local-env.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const DEPLOYMENT = "ps-decision-1-1";
const IDENTITIES = ["default", "user", "reader"];
const bob = { provider: "test-idp", subject: `bob-parity-${randomUUID().slice(0, 8)}`, email: "bob-parity@example.test", displayName: "Bob" };
const alice = { provider: "test-idp", subject: `alice-parity-${randomUUID().slice(0, 8)}`, email: "alice-parity@example.test", displayName: "Alice" };
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-model-parity-"));
const CONFIG = { providers: [
    { id: "foundry-type", type: "openai", baseUrl: "https://foundry-decision.example.invalid/openai/v1",
        models: [{ name: "chat-model" }], decisionModels: [{ name: DEPLOYMENT, description: "Microsoft Decision 1.1" }] },
] };
const CHOICE = { type: "choice", instructions: "Which team should handle this ticket?",
    criteria: { engineering: "Bugs and outages", billing: "Charges and refunds", support: "How-to questions" } };
const BODY = { answers: { decision: { type: "choice", choice: "billing", probabilities: { engineering: 0.03, billing: 0.93, support: 0.04 } } },
    usage: { input_tokens: 412, output_tokens: 6 } };

const previousFlag = process.env.PILOTSWARM_IDENTITY_SESSIONS;
beforeAll(() => {
    process.env.PILOTSWARM_IDENTITY_SESSIONS = "1";
    resetIdentityRegistryForTests();
    registerRunAsMeIdentities();
    registerIdentity({ id: "reader", label: "Reader", provider: ambientProvider() });
    sealIdentityRegistry();
    resetUserSessionSettingsForTests();
});
afterAll(() => {
    if (previousFlag === undefined) delete process.env.PILOTSWARM_IDENTITY_SESSIONS; else process.env.PILOTSWARM_IDENTITY_SESSIONS = previousFlag;
    resetUserSessionSettingsForTests();
    resetIdentityRegistryForTests();
    fs.rmSync(root, { recursive: true, force: true });
});

/** The deployment's toolScopeOverrides entry for decide (undefined: no entry, the built-in rule). */
function setDecideCallers(callers) {
    validateToolIdentityDeclarations({
        builtins: [...new Set([...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])], tools: [], mcpServers: [],
        ...(callers ? { toolScopeOverrides: { decide: callers } } : {}),
    });
}

/**
 * The decide a turn dispatches: the warm ManagedSession's own handlers for one turn, behind the same guards and in the
 * same order as ManagedSession._runTurnInner registers them (buildToolHandlers, the identity session guard, the agent
 * ceiling guard, then the tool identity check, which runs first on each call).
 */
function turnDecide(manager, sessionId) {
    const managed = manager.sessions.get(sessionId);
    const c = managed.config;
    const counts = new Map();
    const turnState = { pendingActions: [], queuedActions: [], session: null, waitThreshold: 30, stop: new AbortController(), toolCallCounts: counts };
    const all = managed.buildToolHandlers(turnState, { toolCallCounts: counts });
    const identityTools = c.identityRestricted === true ? guardIdentitySessionToolHandlers(all, { durableSessionId: sessionId,
        treeCanvasEnabled: c.identityTreeCanvas === true, treeWorkflowsEnabled: c.identityTreeWorkflows === true, treeFactsEnabled: c.identityTreeFacts,
        treeCanvasKvEnabled: c.identityTreeCanvasKv, treeCanvasAppsEnabled: c.identityTreeCanvasApps }, c.workflowAgentChild === true ? "workflow-agent-step" : "root") : all;
    return managed.guardToolIdentity(guardAgentCeilingToolHandlers(identityTools, c.agentToolCeilingAllowlist)).find((tool) => tool.name === "decide") ?? null;
}

async function withParity(fn) {
    const env = getEnv();
    const typesFile = path.join(root, `${randomUUID()}.json`);
    fs.writeFileSync(typesFile, JSON.stringify(CONFIG));
    const types = loadModelProviderTypes(typesFile);
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    await catalog.initialize();
    const db = new pg.Pool({ connectionString: env.store, max: 2 });
    const home = fs.mkdtempSync(path.join(root, "home-"));
    const manager = new SessionManager(undefined, null, {}, home);
    try {
        const provider = `parity-${randomUUID().slice(0, 8)}`;
        await catalog.providers.createProvider({ name: provider, typeId: "foundry-type", class: "shared", secretRef: { apiKey: "parity-test-key" } }, null, true);
        await catalog.providers.setClusterDecisionDefault({ provider, model: `${provider}:${DEPLOYMENT}` }, true);
        const store = catalog.providers;
        const requests = [];
        const fetch = async (_url, init) => {
            requests.push(JSON.parse(init.body));
            return new Response(JSON.stringify(BODY), { status: 200, headers: { "content-type": "application/json" } });
        };
        // The worker's own provider resolution (worker.ts _decisionProviderFor), over the injected endpoint.
        const host = {
            providerStore: store,
            providerTypes: () => types,
            providerFor: async (qualified, instanceId, updatedAt) => {
                const credential = await store.getCredentialByInstanceId(instanceId);
                if (!credential || credential.instanceId !== instanceId || credential.updatedAt !== (updatedAt ?? undefined)) return null;
                const resolved = resolveRuntimeDecisionProvider(types, credential, qualified, instanceId, updatedAt);
                return resolved ? createDecisionProvider(resolved, { fetch }) : null;
            },
        };
        manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
        manager.setSessionCatalog(catalog);
        manager.setDecideToolHost(host);
        const configs = new Map();
        const open = (config) => {
            configs.set(config.sessionId, config);
            fs.mkdirSync(path.join(home, config.sessionId), { recursive: true });
            return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
        };
        manager.ensureClient = async () => ({
            createSession: async (config) => open(config), resumeSession: async (_id, config) => open(config), deleteSession: async () => {},
        });
        const sessions = {};
        for (const identity of IDENTITIES) {
            const id = randomUUID();
            await catalog.createSession(id, identity === "user"
                ? admittedUserRoot(id, { owner: alice, model: "unused:chat", agentId: "triage-agent" })
                : { owner: alice, model: "unused:chat", agentId: "triage-agent", identityId: identity });
            sessions[identity] = id;
        }
        const offers = async () => {
            const out = {};
            for (const identity of IDENTITIES) {
                await manager.dropWarmSession(sessions[identity]).catch(() => {});
                await manager.getOrCreate(sessions[identity], { toolNames: [] }, { turnIndex: 0 });
                const declared = (configs.get(sessions[identity])?.tools ?? []).some((tool) => tool.name === "decide");
                out[identity] = declared ? turnDecide(manager, sessions[identity]) : null;
            }
            return out;
        };
        const ledger = async (sessionId) => (await db.query(
            `SELECT provider_name, model_qualified, capability, purpose, owner_user_id, charge_class, settled_at IS NOT NULL AS settled
               FROM "${env.cmsSchema}".provider_inference_operations WHERE session_id = $1 ORDER BY created_at`, [sessionId])).rows;
        await fn({ env, typesFile, catalog, store, host, provider, requests, sessions, offers, ledger, manager });
    } finally {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id).catch(() => {});
        await db.end();
        await catalog.close?.();
    }
}

describe("item 17: model and provider parity across logical identities on PostgreSQL", () => {
    it("decide: the same offer, admitted model and provider, ledger row and owner for default, As Me and a third identity", { timeout: TIMEOUT }, async () => {
        setDecideCallers(IDENTITIES);
        await withParity(async ({ offers, sessions, requests, ledger, provider }) => {
            const tools = await offers();
            const rows = {};
            for (const identity of IDENTITIES) {
                expect(tools[identity], `${identity}: decide is offered`).toBeTruthy();
                const before = requests.length;
                const result = await tools[identity].handler({ question: CHOICE }, { toolCallId: `parity-${identity}` });
                expect(result?.ok, `${identity}: ${JSON.stringify(result)}`).toBe(true);
                expect(result.model_source).toBe("cluster_decision_default");
                expect(requests.length - before).toBe(1);
                expect(JSON.stringify(result)).not.toMatch(/parity-test-key/);
                const [row] = await ledger(sessions[identity]);
                rows[identity] = { ...row, owner_user_id: Number(row.owner_user_id) };
            }
            expect(rows.default).toMatchObject({ provider_name: provider, model_qualified: `${provider}:${DEPLOYMENT}`, capability: "decision", settled: true });
            expect(rows.user).toEqual(rows.default);
            expect(rows.reader).toEqual(rows.default);
        });
    });

    it("decide: a held provider refuses every identity the same way, with no claim and no call", { timeout: TIMEOUT }, async () => {
        setDecideCallers(IDENTITIES);
        await withParity(async ({ offers, sessions, requests, ledger, store, provider }) => {
            await store.setHold(provider, { indefinite: true }, null, true);
            const tools = await offers();
            for (const identity of IDENTITIES) {
                const result = await tools[identity].handler({ question: CHOICE }, { toolCallId: `held-${identity}` });
                expect(result.error, identity).toMatchObject({ code: "budget_exceeded", reason: "budget_paused", retryable: false });
                expect(await ledger(sessions[identity])).toHaveLength(0);
            }
            expect(requests).toHaveLength(0);
        });
    });

    it("decide: a deployment override that leaves an identity out keeps it out, at the offer and at an already-offered tool", { timeout: TIMEOUT }, async () => {
        setDecideCallers(IDENTITIES);
        await withParity(async ({ offers, sessions, requests, ledger }) => {
            const tools = await offers();
            setDecideCallers(["default"]);
            const cached = await tools.user.handler({ question: CHOICE }, { toolCallId: "cached-user" });
            expect(cached?.ok, JSON.stringify(cached)).not.toBe(true);
            expect(await ledger(sessions.user)).toHaveLength(0);
            const fresh = await offers();
            for (const identity of ["user", "reader"]) {
                const refused = await fresh[identity].handler({ question: CHOICE }, { toolCallId: `fresh-${identity}` });
                expect(refused?.ok, `${identity}: ${JSON.stringify(refused)}`).not.toBe(true);
                expect(await ledger(sessions[identity])).toHaveLength(0);
            }
            expect(requests).toHaveLength(0);
            expect((await fresh.default.handler({ question: CHOICE }, { toolCallId: "fresh-default" }))?.ok).toBe(true);
        });
    });

    it("models: the picker's eligible providers, the session's eligibility, a switch and a stored durable child's model are the same for every identity", { timeout: TIMEOUT }, async () => {
        await withParity(async ({ catalog, store, provider, sessions, manager }) => {
            // Another user's personal provider: a real row the owner may not use.
            await catalog.createSession(randomUUID(), { owner: bob, model: "unused:chat" });
            const bobId = await store.lookupUserId(bob);
            const denied = `denied-${randomUUID().slice(0, 8)}`;
            await store.createProvider({ name: denied, typeId: "foundry-type", class: "personal", ownerUserId: bobId, secretRef: { apiKey: "denied-key" } }, bobId, false);
            // The portal picker offers what mgmt.listProviders(viewer) marks usableByMe (controller _buildProviderPickerGroups).
            const actor = await store.lookupUserId(alice);
            const picker = new Set((await store.listProviders(actor, false)).filter((row) => row.usableByMe !== false).map((row) => row.name));
            expect(picker.has(provider)).toBe(true);
            expect(picker.has(denied), "another user's personal provider is not in the owner's picker").toBe(false);
            // The model registry is the worker's provider-type edge (a stand-in naming the runtime providers); eligibility,
            // normalization and the switch resolver are the real SessionManager code over the real provider rows.
            manager.workerDefaults.modelProviders = { allProviders: [{ id: provider }, { id: denied }], defaultModel: `${provider}:chat-model`,
                getModelSummaryForLLM: (allowed) => [...(allowed ?? [])].sort().join(","), getDescriptor: () => ({ supportedReasoningEfforts: [], supportedContextTiers: [] }) };
            manager.normalizeModelRef = (ref) => (ref === `${provider}:chat-model` || ref === `${denied}:chat-model` ? ref : undefined);
            const seen = {};
            for (const identity of IDENTITIES) {
                const sid = sessions[identity];
                const eligible = await eligibleModelProviderIds(catalog, sid);
                expect([...eligible].sort(), `${identity}: the session's eligibility is the picker's`).toEqual([...picker].sort());
                const switched = await manager.resolveModelSwitchConfigForSession(sid, `${provider}:chat-model`);
                // spawn_agent's bridge (session-proxy.ts, the child config) normalizes the child's model for the parent
                // session, then resolves it, then creates the child with it; the child row stores that model.
                const childModel = await manager.normalizeModelRefForSession(sid, `${provider}:chat-model`, { requireQualified: true });
                const child = randomUUID();
                await catalog.createSession(child, { parentSessionId: sid, owner: alice, model: childModel, agentId: "child-agent" });
                const stored = await catalog.getSession(child);
                expect(stored.model, identity).toBe(`${provider}:chat-model`);
                expect((await catalog.getSessionIdentity(child))?.rootSessionId, `${identity}: the child is in the parent's tree`).toBe(sid);
                const refused = await manager.normalizeModelRefForSession(sid, `${denied}:chat-model`, { requireQualified: true }).then(() => null, (e) => e);
                expect(String(refused?.message), `${identity}: a provider the owner cannot use`).toMatch(/Unknown model/);
                seen[identity] = { switched: switched.model, child: stored.model, eligible: [...eligible].sort() };
            }
            expect(seen.user).toEqual(seen.default);
            expect(seen.reader).toEqual(seen.default);
        });
    });

    it("regeneration: the in-process distiller admits and sends to the same model and provider for every identity", { timeout: TIMEOUT }, async () => {
        await withParity(async ({ catalog, provider, sessions }) => {
            const previous = process.env.PILOTSWARM_REGEN_LLM_DISTILLER;
            process.env.PILOTSWARM_REGEN_LLM_DISTILLER = "1";
            try {
                const sent = {};
                for (const identity of IDENTITIES) {
                    const opened = [];
                    const sends = [];
                    const files = new Map();
                    const deps = {
                        catalog,
                        artifactStore: {
                            listArtifacts: async () => [],
                            uploadArtifact: async (sid, name, body) => { files.set(`${sid}/${name}`, body); },
                            downloadArtifact: async (sid, name) => ({ body: files.get(`${sid}/${name}`) }),
                        },
                        resolveModelOptions: (ref) => (ref ? { model: ref.slice(ref.indexOf(":") + 1), providerId: ref.slice(0, ref.indexOf(":")),
                            provider: { type: "openai", baseUrl: "https://foundry-decision.example.invalid/openai/v1" } } : null),
                        resolveSdkVersion: () => "v1",
                        createCopilotClient: () => ({
                            start: async () => {}, stop: async () => {}, deleteSession: async () => {},
                            createSession: async (opts) => {
                                opened.push(opts.model);
                                const h = {};
                                return { id: "eph", on: (n, f) => { h[n] = f; }, send: async () => {
                                    sends.push(opts.model);
                                    h["assistant.message"]?.({ data: { content: JSON.stringify({ mission: "m" }) } });
                                    h["session.idle"]?.();
                                } };
                            },
                        }),
                        trace() {},
                    };
                    const out = await runRegenDistill(deps, { sessionId: sessions[identity], epoch: 0, attemptId: `p-${identity}`,
                        distillerModel: "not-a-provider:distill-1", sessionModel: `${provider}:chat-model`, requestedMode: "llm" });
                    sent[identity] = { model: out.distillerModel, opened, sends };
                }
                expect(sent.default).toEqual({ model: `${provider}:chat-model`, opened: ["chat-model"], sends: ["chat-model"] });
                expect(sent.user).toEqual(sent.default);
                expect(sent.reader).toEqual(sent.default);
            } finally {
                if (previous === undefined) delete process.env.PILOTSWARM_REGEN_LLM_DISTILLER; else process.env.PILOTSWARM_REGEN_LLM_DISTILLER = previous;
            }
        });
    });

    it("regeneration with disclosure off (deterministic-only): an eligible provider receives zero sends for every identity", { timeout: TIMEOUT }, async () => {
        await withParity(async ({ catalog, provider, sessions }) => {
            const saved = { d: process.env.PILOTSWARM_REGEN_DETERMINISTIC_ONLY, l: process.env.PILOTSWARM_REGEN_LLM_DISTILLER };
            process.env.PILOTSWARM_REGEN_DETERMINISTIC_ONLY = "1";
            process.env.PILOTSWARM_REGEN_LLM_DISTILLER = "1";
            try {
                for (const identity of IDENTITIES) {
                    const opened = [];
                    const files = new Map();
                    const out = await runRegenDistill({
                        catalog,
                        artifactStore: { listArtifacts: async () => [], uploadArtifact: async (sid, name, body) => { files.set(`${sid}/${name}`, body); },
                            downloadArtifact: async (sid, name) => ({ body: files.get(`${sid}/${name}`) }) },
                        resolveModelOptions: (ref) => (ref ? { model: ref.slice(ref.indexOf(":") + 1), providerId: ref.slice(0, ref.indexOf(":")),
                            provider: { type: "openai", baseUrl: "https://foundry-decision.example.invalid/openai/v1" } } : null),
                        resolveSdkVersion: () => "v1",
                        createCopilotClient: () => ({ start: async () => {}, stop: async () => {}, deleteSession: async () => {},
                            createSession: async (opts) => { opened.push(opts.model); throw new Error("no send expected"); } }),
                        trace() {},
                    }, { sessionId: sessions[identity], epoch: 0, attemptId: `do-${identity}`, sessionModel: `${provider}:chat-model`, requestedMode: "llm" });
                    expect(opened, identity).toEqual([]);
                    expect(out.distillerModel, identity).toBe("(deterministic)");
                }
            } finally {
                for (const [k, v] of [["PILOTSWARM_REGEN_DETERMINISTIC_ONLY", saved.d], ["PILOTSWARM_REGEN_LLM_DISTILLER", saved.l]]) {
                    if (v === undefined) delete process.env[k]; else process.env[k] = v;
                }
            }
        });
    });

    it("regeneration: a deterministic request and an old unmarked request send nothing in process for every identity; the current llm mark sends once", { timeout: TIMEOUT }, async () => {
        await withParity(async ({ catalog, provider, sessions }) => {
            const saved = { d: process.env.PILOTSWARM_REGEN_DETERMINISTIC_ONLY, l: process.env.PILOTSWARM_REGEN_LLM_DISTILLER };
            delete process.env.PILOTSWARM_REGEN_DETERMINISTIC_ONLY;
            process.env.PILOTSWARM_REGEN_LLM_DISTILLER = "1";
            try {
                for (const identity of IDENTITIES) {
                    for (const requestedMode of ["deterministic", undefined, "llm"]) {
                        const opened = [];
                        const sends = [];
                        const files = new Map();
                        const out = await runRegenDistill({
                            catalog,
                            artifactStore: { listArtifacts: async () => [], uploadArtifact: async (sid, name, body) => { files.set(`${sid}/${name}`, body); },
                                downloadArtifact: async (sid, name) => ({ body: files.get(`${sid}/${name}`) }) },
                            resolveModelOptions: (ref) => (ref ? { model: ref.slice(ref.indexOf(":") + 1), providerId: ref.slice(0, ref.indexOf(":")),
                                provider: { type: "openai", baseUrl: "https://foundry-decision.example.invalid/openai/v1" } } : null),
                            resolveSdkVersion: () => "v1",
                            createCopilotClient: () => ({ start: async () => {}, stop: async () => {}, deleteSession: async () => {},
                                createSession: async (opts) => { opened.push(opts.model); const h = {};
                                    return { id: "eph", on: (n, f) => { h[n] = f; }, send: async () => {
                                        sends.push(opts.model);
                                        h["assistant.message"]?.({ data: { content: JSON.stringify({ mission: "m" }) } }); h["session.idle"]?.(); } }; } }),
                            trace() {},
                        }, { sessionId: sessions[identity], epoch: 0, attemptId: `rq-${identity}-${requestedMode ?? "unmarked"}`, sessionModel: `${provider}:chat-model`,
                            ...(requestedMode ? { requestedMode } : {}) });
                        const llm = requestedMode === "llm";
                        expect(opened, `${identity} ${requestedMode ?? "unmarked"}: sessions opened`).toEqual(llm ? ["chat-model"] : []);
                        expect(sends, `${identity} ${requestedMode ?? "unmarked"}: sends`).toEqual(llm ? ["chat-model"] : []);
                        expect(out.distillerModel, identity).toBe(llm ? `${provider}:chat-model` : "(deterministic)");
                    }
                }
            } finally {
                for (const [k, v] of [["PILOTSWARM_REGEN_DETERMINISTIC_ONLY", saved.d], ["PILOTSWARM_REGEN_LLM_DISTILLER", saved.l]]) {
                    if (v === undefined) delete process.env[k]; else process.env[k] = v;
                }
            }
        });
    });

    it("regeneration: a fresh authorized distiller spawn is created and seeded in the served tree, on the admitted model, for every identity", { timeout: TIMEOUT }, async () => {
        await withParity(async ({ env, typesFile, catalog, provider, sessions }) => {
            const artifacts = new FilesystemArtifactStore(fs.mkdtempSync(path.join(root, "artifacts-")));
            const handlers = new Map();
            // The model-options resolver is the worker's provider registry edge; admission (eligibility) is the real code.
            const manager = { resolveModelSessionOptions: (ref) => (ref && ref.startsWith(`${provider}:`)
                ? { model: ref.slice(ref.indexOf(":") + 1), providerId: provider, provider: { type: "openai", baseUrl: "https://foundry-decision.example.invalid/openai/v1" } }
                : null) };
            const args = [{ registerActivity: (name, f) => handlers.set(name, f) }, manager, null, undefined, catalog, undefined, env.store, env.cmsSchema,
                { duroxideSchema: env.duroxideSchema, factsSchema: env.factsSchema, modelProvidersPath: typesFile }];
            args[15] = artifacts;
            registerActivities(...args);
            const spawn = handlers.get("runRegenSpawnDistiller");
            const rows = {};
            for (const identity of IDENTITIES) {
                const sid = sessions[identity];
                const attemptId = `fresh-${identity}`;
                const result = await spawn({ traceInfo() {}, traceWarn() {} }, { sessionId: sid, epoch: 0, attemptId, requestedMode: "llm",
                    distillerModel: `${provider}:chat-model` });
                expect(result.reused, identity).toBeUndefined();
                expect(result.distillerModel, identity).toBe(`${provider}:chat-model`);
                const row = await catalog.getSession(result.distillerSessionId);
                expect(row, identity).toMatchObject({ parentSessionId: sid, serviceKind: "regen-distiller", serviceOf: sid, model: `${provider}:chat-model` });
                expect(row.owner?.subject, identity).toBe(alice.subject);
                // The seed: the exact distiller input is stored on the served session before it is sent.
                const seed = (await artifacts.downloadArtifact(sid, distillInputName(0, attemptId))).body.toString("utf8");
                expect(seed, identity).toContain(attemptId);
                rows[identity] = { model: row.model, visibility: identity === "user" ? row.visibility : "n/a" };
                expect((await catalog.getSessionIdentity(result.distillerSessionId))?.rootSessionId, identity).toBe(sid);
            }
            expect(rows.user.visibility).toBe("private");
            expect(rows.default.model).toBe(rows.user.model);
            expect(rows.reader.model).toBe(rows.user.model);
        });
    });

    it("regeneration in an identity tree: the distiller is private to the tree owner, and its pager never reads another tree's transcript", { timeout: TIMEOUT }, async () => {
        await withParity(async ({ catalog, sessions }) => {
            // A second Run-as-me tree of the same owner, and a regular session of the same owner: both are other trees.
            const otherRoot = randomUUID();
            await catalog.createSession(otherRoot, admittedUserRoot(otherRoot, { owner: alice, model: "unused:chat" }));
            const asMeRoot = sessions.user;
            // The distiller row as runRegenSpawnDistiller creates it: under the served tree's root, for its owner.
            const distiller = distillerSessionIdFor(asMeRoot, 0, "pb-1");
            await catalog.createSession(distiller, { model: "unused:chat", parentSessionId: asMeRoot, owner: alice, agentId: REGEN_DISTILLER_SERVICE_KIND });
            await catalog.markSessionService(distiller, REGEN_DISTILLER_SERVICE_KIND, asMeRoot);
            const row = await catalog.getSession(distiller);
            expect(row.visibility).toBe("private");
            expect(row.owner?.subject).toBe(alice.subject);
            expect(await catalog.getSessionIdentity(distiller)).toMatchObject({ mode: "user", rootSessionId: asMeRoot });
            // Another owner never gets a distiller (or any session) in this tree.
            const foreign = distillerSessionIdFor(asMeRoot, 0, "pb-bob");
            await expect(catalog.createSession(foreign, { model: "unused:chat", parentSessionId: asMeRoot, owner: bob, agentId: REGEN_DISTILLER_SERVICE_KIND })).rejects.toThrow();
            expect(await catalog.getSession(foreign)).toBeNull();

            const reads = [];
            const blobStore = { downloadArtifact: async (sessionId, filename) => {
                reads.push(`${sessionId}/${filename}`);
                return { body: Buffer.from('{"seq":1,"type":"user.message","data":{"content":"hi"}}') };
            } };
            const [pager] = createDistillerTools({ catalog, blobStore });
            const own = await pager.handler({ artifact: "transcript-e0-pb-1.jsonl", page: 1 }, { durableSessionId: distiller });
            expect(own.error, JSON.stringify(own)).toBeUndefined();
            expect(reads).toEqual([`${asMeRoot}/transcript-e0-pb-1.jsonl`]);
            reads.length = 0;
            // Its service row repointed at another tree (another As Me root, a regular session): refused, nothing read.
            for (const other of [otherRoot, sessions.default]) {
                await catalog.markSessionService(distiller, REGEN_DISTILLER_SERVICE_KIND, other);
                const res = await pager.handler({ artifact: "transcript-e0-pb-1.jsonl", page: 1 }, { durableSessionId: distiller });
                expect(String(res.error), other).toMatch(/assigned archive|own session tree/);
            }
            // A distiller assigned to the other tree's archive, but created in this tree: refused by the tree check.
            const crossed = distillerSessionIdFor(otherRoot, 0, "pb-2");
            await catalog.createSession(crossed, { model: "unused:chat", parentSessionId: asMeRoot, owner: alice, agentId: REGEN_DISTILLER_SERVICE_KIND });
            await catalog.markSessionService(crossed, REGEN_DISTILLER_SERVICE_KIND, otherRoot);
            const res = await pager.handler({ artifact: "transcript-e0-pb-2.jsonl", page: 1 }, { durableSessionId: crossed });
            expect(String(res.error)).toMatch(/own session tree/);
            expect(reads).toEqual([]);
        });
    });
});
