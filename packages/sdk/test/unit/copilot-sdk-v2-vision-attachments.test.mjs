/**
 * Issue #518: Copilot SDK 2 image attachments on per-session GitHub tokens,
 * failed model-list reporting, and image count limits across both SDKs.
 *
 * Exercises the real SessionManager + registerActivities(runTurn) + ManagedSession
 * path with mocked CopilotClient (v1) and CopilotClient (v2) transports — no live
 * model or PostgreSQL required.
 *
 * Run: node --test test/unit/copilot-sdk-v2-vision-attachments.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CopilotClient as CopilotClientV1 } from "@github/copilot-sdk";
import { CopilotClient as CopilotClientV2 } from "@microsoft/copilot-sdk";
import { SessionManager } from "../../dist/session-manager.js";
import { ModelProviderRegistry } from "../../dist/model-providers.js";
import { registerActivities } from "../../dist/session-proxy.js";
import { ATTACHMENTS_MAX_COUNT } from "../../dist/types.js";
import {
    ambientProvider, ownerTokenBrokerProvider, registerIdentity, resetIdentityRegistryForTests, sealIdentityRegistry,
} from "../../dist/identity-registry.js";
import { registerRunAsMeIdentities } from "../helpers/identity-registry.mjs";

const MODEL = "claude-sonnet-5";
const MODEL_REF = `github-copilot:${MODEL}`;
const PNG_BYTES = Buffer.from("fake-png-image-payload");

function makeModelEntry(id, { vision = true, maxImages = 5, maxImageBytes = 4 * 1024 * 1024, mediaTypes = ["image/png", "image/jpeg"] } = {}) {
    return {
        id,
        name: id,
        capabilities: {
            supports: { vision, reasoningEffort: false },
            limits: {
                max_context_window_tokens: 200000,
                ...(vision ? {
                    vision: {
                        supported_media_types: mediaTypes,
                        max_prompt_images: maxImages,
                        max_prompt_image_size: maxImageBytes,
                    },
                } : {}),
            },
        },
    };
}

function makeAttachmentRefs(names) {
    return names.map((filename) => ({
        filename,
        contentType: "image/png",
        sizeBytes: PNG_BYTES.length,
    }));
}

function makeArtifactStore() {
    const downloads = [];
    return {
        downloads,
        downloadArtifact: async (sessionId, filename) => {
            downloads.push({ sessionId, filename });
            return { body: PNG_BYTES, contentType: "image/png" };
        },
    };
}

function makeHarness(t, {
    sdkVersion = "v2",
    workerDefaultToken = undefined,
    providers = [{ id: "github-copilot", type: "github", models: [MODEL] }],
    defaultModel = MODEL_REF,
    userTokens = {},
    sessionOwners = {},
    sessionModels = {},
    catalogByToken = {},
    defaultListModels = undefined,
    rpcModelsList = undefined,
    identities = undefined,
    sessionParents = {},
    keyRead = undefined,
} = {}) {
    const home = mkdtempSync(join(tmpdir(), "ps-issue-518-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));

    const runtimes = [];
    const sendsBySession = new Map();
    const listModelsCalls = [];
    const rpcModelsListCalls = [];
    const createdSessions = [];

    const runtimeEntry = (client) => {
        let entry = runtimes.find((r) => r.client === client);
        if (!entry) {
            const isV2 = client instanceof CopilotClientV2;
            const token = isV2
                // The SDK 2 client keeps its token as options.gitHubToken (options.github is not retained).
                ? (client.options?.github?.token ?? client.options?.gitHubToken)
                : (client.options?.gitHubToken ?? client.options?.githubToken);
            entry = { client, id: runtimes.length + 1, sdk: isV2 ? "v2" : "v1", token, connected: false };
            runtimes.push(entry);
        }
        return entry;
    };

    const openFakeSession = (client, kind, config) => {
        const entry = runtimeEntry(client);
        createdSessions.push({ kind, sessionId: config.sessionId, sdk: entry.sdk, token: config.github?.token ?? entry.token, config });
        const catchAll = [];
        const listeners = new Map();
        const sends = sendsBySession.get(config.sessionId) ?? [];
        sendsBySession.set(config.sessionId, sends);

        const emit = (type, payload = {}) => {
            const event = { type, data: payload.data ?? payload };
            for (const fn of [...catchAll]) fn(event);
            for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
        };

        const handle = {
            sessionId: config.sessionId,
            on(typeOrFn, handler) {
                if (typeof typeOrFn === "function") {
                    catchAll.push(typeOrFn);
                    return () => {
                        const idx = catchAll.indexOf(typeOrFn);
                        if (idx >= 0) catchAll.splice(idx, 1);
                    };
                }
                const list = listeners.get(typeOrFn) ?? [];
                list.push(handler);
                listeners.set(typeOrFn, list);
                return () => {
                    const current = listeners.get(typeOrFn) ?? [];
                    listeners.set(typeOrFn, current.filter((h) => h !== handler));
                };
            },
            registerTools() {},
            async send(options) {
                const normalized = typeof options === "string" ? { prompt: options } : options;
                sends.push(normalized);
                setImmediate(() => {
                    emit("assistant.message", { data: { content: "Acknowledged." } });
                    emit("session.idle", { data: {} });
                });
            },
            abort() {},
            async disconnect() {},
            rpc: {
                tasks: {
                    list: async () => ({ tasks: [] }),
                    cancel: async () => ({ cancelled: true }),
                    remove: async () => ({ removed: true }),
                },
                tools: {
                    initializeAndValidate: async () => ({}),
                    getCurrentMetadata: async () => ({ tools: [] }),
                },
            },
        };
        mkdirSync(join(home, config.sessionId), { recursive: true });
        return handle;
    };

    const resolveModelsForToken = (token) => {
        const key = token ?? "__default__";
        const entry = Object.prototype.hasOwnProperty.call(catalogByToken, key)
            ? catalogByToken[key]
            : catalogByToken.__default__;
        if (typeof entry === "function") return entry(token);
        if (entry instanceof Error) throw entry;
        if (Array.isArray(entry)) return entry;
        throw new Error(`No catalog configured for token key=${key}`);
    };

    for (const Ctor of [CopilotClientV1, CopilotClientV2]) {
        t.mock.method(Ctor.prototype, "start", async function () {
            const entry = runtimeEntry(this);
            entry.connected = true;
        });
        t.mock.method(Ctor.prototype, "stop", async function () {
            const entry = runtimeEntry(this);
            entry.connected = false;
            return [];
        });
        t.mock.method(Ctor.prototype, "forceStop", async function () {
            const entry = runtimeEntry(this);
            entry.connected = false;
        });
        t.mock.method(Ctor.prototype, "createSession", async function (config) {
            return openFakeSession(this, "create", config);
        });
        t.mock.method(Ctor.prototype, "resumeSession", async function (_id, config) {
            return openFakeSession(this, "resume", config);
        });
        t.mock.method(Ctor.prototype, "deleteSession", async function () {});
        t.mock.method(Ctor.prototype, "listModels", async function () {
            const entry = runtimeEntry(this);
            if (!entry.connected) throw new Error("Client not connected. Call start() first.");
            listModelsCalls.push({ sdk: entry.sdk, runtimeId: entry.id, clientToken: entry.token });
            if (defaultListModels) return defaultListModels(entry);
            return resolveModelsForToken(entry.token);
        });
    }

    const origRpcDescriptor = Object.getOwnPropertyDescriptor(CopilotClientV2.prototype, "rpc");
    Object.defineProperty(CopilotClientV2.prototype, "rpc", {
        configurable: true,
        get() {
            const entry = runtimeEntry(this);
            if (!entry.connected) throw new Error("Client is not connected. Call start() first.");
            return {
                models: {
                    list: async (params = {}) => {
                        rpcModelsListCalls.push({ runtimeId: entry.id, clientToken: entry.token, params });
                        if (rpcModelsList) return rpcModelsList(params, entry);
                        const models = await resolveModelsForToken(params.gitHubToken ?? entry.token);
                        return { models };
                    },
                },
            };
        },
    });
    t.after(() => {
        if (origRpcDescriptor) Object.defineProperty(CopilotClientV2.prototype, "rpc", origRpcDescriptor);
    });

    const registry = new ModelProviderRegistry({ providers, defaultModel });
    const recordedEvents = [];
    const keyReads = [];
    const sessionCatalog = {
        getSession: async (sessionId) => ({
            sessionId,
            model: sessionModels[sessionId] ?? defaultModel,
            owner: sessionOwners[sessionId] ?? null,
            ...(sessionParents[sessionId] ? { parentSessionId: sessionParents[sessionId] } : {}),
        }),
        getUserGitHubCopilotKey: async (principal) => {
            keyReads.push(principal.subject);
            if (keyRead) return keyRead(principal, keyReads.length);
            return userTokens[principal.subject] ?? null;
        },
        // The persisted identity of each session (the catalog's row), only when the test names identities.
        ...(identities ? {
            getSessionIdentity: async (sessionId) => {
                const row = Object.prototype.hasOwnProperty.call(identities, sessionId)
                    ? identities[sessionId]
                    : { identity: "default", binding: "ambient", mode: "default", provider: null, subject: null, rootSessionId: sessionId };
                if (row instanceof Error) throw row;
                return row;
            },
        } : {}),
        recordEvents: async (sessionId, events) => {
            for (const ev of events) recordedEvents.push({ sessionId, ...ev });
        },
        getSessionEventsBefore: async () => [],
        upsertSessionMetricSummary: async () => {},
        updateSession: async () => {},
        setActiveTurnIndex: async () => {},
    };

    const manager = new SessionManager(
        workerDefaultToken,
        null,
        {
            copilotClientIdleStopMs: 0,
            modelProviders: registry,
            frameworkBasePrompt: "Issue 518 test assistant.",
        },
        home,
    );
    manager.setFactStore({
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    });
    manager.setSessionCatalog(sessionCatalog);
    // Counters only (each calls through to the real code): client creation and model-catalog cache reads.
    const ensureClientCalls = [];
    const realEnsureClient = manager.ensureClient.bind(manager);
    manager.ensureClient = async (...args) => {
        ensureClientCalls.push({ token: args[0], sdkVersion: args[3] });
        return realEnsureClient(...args);
    };
    const cacheReads = [];
    const caches = manager.modelCatalogCaches;
    const realCacheGet = caches.get.bind(caches);
    caches.get = (key) => {
        cacheReads.push(key);
        return realCacheGet(key);
    };
    manager.setFeatureFlagCache({
        resolve: (key) => ({ enabled: key === "copilot.sdk_v2" ? sdkVersion === "v2" : false }),
        onChange: () => () => {},
    });

    const artifactStore = makeArtifactStore();
    const handlers = {};
    const runtime = { registerActivity(name, handler) { handlers[name] = handler; } };
    registerActivities(
        runtime,
        manager,
        null,
        undefined,
        sessionCatalog,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "worker-518",
        undefined,
        artifactStore,
    );

    const traces = { info: [], warn: [] };
    const activityCtx = {
        traceInfo: (msg) => traces.info.push(String(msg)),
        traceWarn: (msg) => traces.warn.push(String(msg)),
        isCancelled: () => false,
    };

    const runTurn = (sessionId, { prompt = "Describe the image", attachments = [], turnIndex = 0, model = defaultModel, config = {} } = {}) =>
        handlers.runTurn(activityCtx, {
            sessionId,
            prompt,
            turnIndex,
            attachments,
            config: {
                model,
                ignoreCopilotSdkEnvOverride: true,
                ...config,
            },
        });

    t.after(async () => {
        await manager.shutdown();
    });

    return {
        manager,
        runtimes,
        sendsBySession,
        listModelsCalls,
        rpcModelsListCalls,
        createdSessions,
        recordedEvents,
        traces,
        artifactStore,
        runTurn,
        keyReads,
        ensureClientCalls,
        cacheReads,
    };
}

test("SDK 2: session token differs from missing worker default token — vision check uses session token and image is not dropped", async (t) => {
    const h = makeHarness(t, {
        sdkVersion: "v2",
        workerDefaultToken: undefined,
        sessionOwners: { "s-alice": { provider: "aad", subject: "alice" } },
        userTokens: { alice: "tok-alice" },
        catalogByToken: {
            __default__: new Error("401 Unauthorized: worker has no default GitHub token"),
            "tok-alice": [makeModelEntry(MODEL, { vision: true, maxImages: 4 })],
        },
    });

    // Cold lookup (before getOrCreate)
    const cold = await h.manager.getModelVisionInfo(MODEL_REF, { sessionId: "s-alice" });
    assert.equal(cold.known, true);
    assert.equal(cold.vision, true);
    assert.equal(cold.lookupError, undefined);
    assert.equal(h.runtimes.length, 1, "stays on the shared SDK 2 runtime instead of spawning an SDK 1 client");
    assert.equal(h.runtimes[0].sdk, "v2");
    assert.equal(h.rpcModelsListCalls.length, 1);
    assert.equal(h.rpcModelsListCalls[0].params.gitHubToken, "tok-alice");

    // Full runTurn with image attachment
    const result = await h.runTurn("s-alice", { attachments: makeAttachmentRefs(["chart.png"]) });
    assert.equal(result.type, "completed");
    const sends = h.sendsBySession.get("s-alice");
    assert.equal(sends.length, 1);
    assert.equal(sends[0].attachments?.length, 1);
    assert.equal(sends[0].attachments[0].displayName, "chart.png");
    assert.equal(h.recordedEvents.filter((e) => e.eventType === "runtime.attachment_dropped").length, 0);
});

test("SDK 2: session token differs from rejected worker default token — vision check uses session token and image is not dropped", async (t) => {
    const h = makeHarness(t, {
        sdkVersion: "v2",
        workerDefaultToken: "tok-rejected-default",
        sessionOwners: { "s-alice": { provider: "aad", subject: "alice" } },
        userTokens: { alice: "tok-alice" },
        catalogByToken: {
            "tok-rejected-default": new Error("401 Bad credentials"),
            "tok-alice": [makeModelEntry(MODEL, { vision: true, maxImages: 3 })],
        },
    });

    const result = await h.runTurn("s-alice", { attachments: makeAttachmentRefs(["diagram.png"]) });
    assert.equal(result.type, "completed");
    const sends = h.sendsBySession.get("s-alice");
    assert.equal(sends.length, 1);
    assert.equal(sends[0].attachments?.length, 1);
    assert.equal(sends[0].attachments[0].displayName, "diagram.png");
    assert.equal(h.listModelsCalls.length, 0, "did not fall back to worker-default listModels()");
    assert.equal(h.rpcModelsListCalls.length, 1);
    assert.equal(h.rpcModelsListCalls[0].params.gitHubToken, "tok-alice");
    assert.equal(h.recordedEvents.filter((e) => e.eventType === "runtime.attachment_dropped").length, 0);
});

test("SDK 2: valid worker default token of another account — each session gets its own account list with no cache bleed", async (t) => {
    const h = makeHarness(t, {
        sdkVersion: "v2",
        workerDefaultToken: "tok-default-acct",
        sessionOwners: {
            "s-default": { provider: "aad", subject: "charlie" },
            "s-alice": { provider: "aad", subject: "alice" },
            "s-bob": { provider: "aad", subject: "bob" },
        },
        userTokens: {
            alice: "tok-alice-acct",
            bob: "tok-bob-acct",
        },
        catalogByToken: {
            "tok-default-acct": [makeModelEntry(MODEL, { vision: false })],
            "tok-alice-acct": [makeModelEntry(MODEL, { vision: true, maxImages: 3 })],
            "tok-bob-acct": [makeModelEntry(MODEL, { vision: false })],
        },
    });

    // Warm all three sessions on the shared SDK 2 client first (exact production order in runTurn).
    await h.runTurn("s-default", { attachments: makeAttachmentRefs(["default.png"]) });
    await h.runTurn("s-alice", { attachments: makeAttachmentRefs(["alice.png"]) });
    await h.runTurn("s-bob", { attachments: makeAttachmentRefs(["bob.png"]) });
    // Second turn for Alice must hit Alice's cache without re-querying RPC.
    await h.runTurn("s-alice", { attachments: makeAttachmentRefs(["alice-2.png"]), turnIndex: 1 });

    // Default account (vision: false) dropped its image as no_vision_support.
    assert.equal(h.sendsBySession.get("s-default")[0].attachments, undefined);
    // Alice (vision: true) received BOTH images across turns 0 and 1.
    assert.equal(h.sendsBySession.get("s-alice")[0].attachments?.length, 1);
    assert.equal(h.sendsBySession.get("s-alice")[0].attachments[0].displayName, "alice.png");
    assert.equal(h.sendsBySession.get("s-alice")[1].attachments?.length, 1);
    assert.equal(h.sendsBySession.get("s-alice")[1].attachments[0].displayName, "alice-2.png");
    // Bob (vision: false) did NOT inherit Alice's vision: true cache.
    assert.equal(h.sendsBySession.get("s-bob")[0].attachments, undefined);

    // Only one shared SDK 2 runtime was started for all three accounts.
    assert.equal(h.runtimes.length, 1);
    assert.equal(h.runtimes[0].sdk, "v2");

    // Default-token session used client.listModels() once and never called rpc.models.list.
    assert.equal(h.listModelsCalls.length, 1, "SDK 2 default-token session uses client.listModels()");
    // Only distinct-token accounts called rpc.models.list (Alice once across turns 0-1, Bob once).
    assert.equal(h.rpcModelsListCalls.length, 2);
    const aliceRpcCalls = h.rpcModelsListCalls.filter((c) => c.params.gitHubToken === "tok-alice-acct");
    const bobRpcCalls = h.rpcModelsListCalls.filter((c) => c.params.gitHubToken === "tok-bob-acct");
    assert.equal(aliceRpcCalls.length, 1);
    assert.equal(bobRpcCalls.length, 1);
});

test("SDK 2: per-provider GitHub token differing from worker default uses provider token and isolates cache", async (t) => {
    const h = makeHarness(t, {
        sdkVersion: "v2",
        workerDefaultToken: "tok-default-acct",
        providers: [
            { id: "github-copilot", type: "github", models: [MODEL] },
            { id: "github-team-b", type: "github", githubToken: "tok-team-b", models: [MODEL] },
        ],
        defaultModel: MODEL_REF,
        sessionModels: { "s-team-b": `github-team-b:${MODEL}` },
        catalogByToken: {
            "tok-default-acct": [makeModelEntry(MODEL, { vision: false })],
            "tok-team-b": [makeModelEntry(MODEL, { vision: true, maxImages: 2 })],
        },
    });

    const defaultInfo = await h.manager.getModelVisionInfo(MODEL_REF, { sessionId: "s-def" });
    const teamBInfo = await h.manager.getModelVisionInfo(`github-team-b:${MODEL}`, { sessionId: "s-team-b" });
    assert.equal(defaultInfo.vision, false);
    assert.equal(teamBInfo.vision, true);
    assert.equal(teamBInfo.maxImages, 2);
    assert.equal(h.runtimes.length, 1);
    assert.equal(h.runtimes[0].sdk, "v2");
    assert.equal(h.listModelsCalls.length, 1, "default provider uses client.listModels()");
    assert.equal(h.rpcModelsListCalls.length, 1, "distinct provider token uses rpc.models.list");
    assert.equal(h.rpcModelsListCalls[0].params.gitHubToken, "tok-team-b");

    await h.runTurn("s-team-b", {
        model: `github-team-b:${MODEL}`,
        attachments: makeAttachmentRefs(["provider-b.png"]),
    });
    assert.equal(h.sendsBySession.get("s-team-b")[0].attachments?.length, 1);
    assert.equal(h.sendsBySession.get("s-team-b")[0].attachments[0].displayName, "provider-b.png");
    assert.ok(h.createdSessions.every((c) => c.sdk === "v2"));
});

test("SDK 2: distinct session token fails closed (vision_check_failed) if client lacks rpc.models.list instead of leaking default account", async (t) => {
    const warnings = [];
    t.mock.method(console, "warn", (...args) => warnings.push(args.map(String).join(" ")));

    const h = makeHarness(t, {
        sdkVersion: "v2",
        workerDefaultToken: "tok-default-acct",
        sessionOwners: { "s-no-rpc": { provider: "aad", subject: "alice" } },
        userTokens: { alice: "tok-alice" },
        catalogByToken: {
            "tok-default-acct": [makeModelEntry(MODEL, { vision: true, maxImages: 4 })],
        },
    });
    // Replace rpc on the v2 client prototype with an object missing models.list.
    Object.defineProperty(CopilotClientV2.prototype, "rpc", {
        configurable: true,
        get() { return {}; },
    });

    await h.runTurn("s-no-rpc", { attachments: makeAttachmentRefs(["leak-guard.png"]) });
    assert.equal(h.listModelsCalls.length, 0, "must never fall back to worker-default listModels()");
    assert.equal(h.sendsBySession.get("s-no-rpc")[0].attachments, undefined);
    const drops = h.recordedEvents.filter((e) => e.eventType === "runtime.attachment_dropped");
    assert.equal(drops.length, 1);
    assert.equal(drops[0].data.reason, "vision_check_failed");
    assert.ok(warnings.some((w) => w.includes("rpc.models.list")));
});

test("SDK 1 guard: missing/rejected worker default token and valid different-account default stay isolated", async (t) => {
    // Arrangement A: worker default missing/rejected, session has its own token.
    const a = makeHarness(t, {
        sdkVersion: "v1",
        workerDefaultToken: "tok-rejected-default",
        sessionOwners: { "s-alice": { provider: "aad", subject: "alice" } },
        userTokens: { alice: "tok-alice" },
        catalogByToken: {
            "tok-rejected-default": new Error("401 Bad credentials"),
            "tok-alice": [makeModelEntry(MODEL, { vision: true, maxImages: 4 })],
        },
    });
    const resA = await a.runTurn("s-alice", { attachments: makeAttachmentRefs(["v1-a.png"]) });
    assert.equal(resA.type, "completed");
    assert.equal(a.sendsBySession.get("s-alice")[0].attachments?.length, 1);
    assert.equal(a.sendsBySession.get("s-alice")[0].attachments[0].displayName, "v1-a.png");
    assert.ok(a.createdSessions.every((c) => c.sdk === "v1"));

    // Arrangement B: valid default token of another account.
    const b = makeHarness(t, {
        sdkVersion: "v1",
        workerDefaultToken: "tok-default-acct",
        sessionOwners: {
            "s-default": { provider: "aad", subject: "charlie" },
            "s-alice": { provider: "aad", subject: "alice" },
            "s-bob": { provider: "aad", subject: "bob" },
        },
        userTokens: { alice: "tok-alice-acct", bob: "tok-bob-acct" },
        catalogByToken: {
            "tok-default-acct": [makeModelEntry(MODEL, { vision: false })],
            "tok-alice-acct": [makeModelEntry(MODEL, { vision: true, maxImages: 4 })],
            "tok-bob-acct": [makeModelEntry(MODEL, { vision: false })],
        },
    });
    await b.runTurn("s-default", { attachments: makeAttachmentRefs(["def.png"]) });
    await b.runTurn("s-alice", { attachments: makeAttachmentRefs(["alice.png"]) });
    await b.runTurn("s-bob", { attachments: makeAttachmentRefs(["bob.png"]) });
    assert.equal(b.sendsBySession.get("s-default")[0].attachments, undefined);
    assert.equal(b.sendsBySession.get("s-alice")[0].attachments?.length, 1);
    assert.equal(b.sendsBySession.get("s-bob")[0].attachments, undefined);
});

test("SDK 2 whole turn path: image blob reaches copilotSession.send on turn 0 and turn 1 for per-session token", async (t) => {
    const h = makeHarness(t, {
        sdkVersion: "v2",
        workerDefaultToken: undefined,
        sessionOwners: { "s-turn": { provider: "aad", subject: "alice" } },
        userTokens: { alice: "tok-alice-turns" },
        catalogByToken: {
            __default__: new Error("401 missing default"),
            "tok-alice-turns": [makeModelEntry(MODEL, { vision: true, maxImages: 4 })],
        },
    });

    const t0 = await h.runTurn("s-turn", {
        prompt: "Turn 0 prompt",
        attachments: makeAttachmentRefs(["turn0.png"]),
        turnIndex: 0,
    });
    assert.equal(t0.type, "completed");

    const t1 = await h.runTurn("s-turn", {
        prompt: "Turn 1 prompt",
        attachments: makeAttachmentRefs(["turn1.png"]),
        turnIndex: 1,
    });
    assert.equal(t1.type, "completed");

    const sends = h.sendsBySession.get("s-turn");
    assert.equal(sends.length, 2);
    assert.deepEqual(sends[0].attachments, [{
        type: "blob",
        data: PNG_BYTES.toString("base64"),
        mimeType: "image/png",
        displayName: "turn0.png",
    }]);
    assert.deepEqual(sends[1].attachments, [{
        type: "blob",
        data: PNG_BYTES.toString("base64"),
        mimeType: "image/png",
        displayName: "turn1.png",
    }]);
    assert.equal(h.recordedEvents.filter((e) => e.eventType === "runtime.attachment_dropped").length, 0);
    assert.ok(h.createdSessions.every((c) => c.sdk === "v2"));
});

for (const sdkVersion of ["v1", "v2"]) {
    test(`${sdkVersion}: failed model list read is logged and reported as vision_check_failed, not no_vision_support`, async (t) => {
        const secretToken = "ghu_super_secret_token_never_log";
        const warnings = [];
        t.mock.method(console, "warn", (...args) => warnings.push(args.map(String).join(" ")));

        const h = makeHarness(t, {
            sdkVersion,
            workerDefaultToken: undefined,
            sessionOwners: { "s-fail": { provider: "aad", subject: "alice" } },
            userTokens: { alice: secretToken },
            catalogByToken: {
                __default__: new Error("CAPI 503 service unavailable"),
                [secretToken]: new Error("CAPI 503 service unavailable"),
            },
        });

        const result = await h.runTurn("s-fail", { attachments: makeAttachmentRefs(["broken.png"]) });
        assert.equal(result.type, "completed");

        // Error is logged (without leaking the raw GitHub token).
        assert.ok(
            warnings.some((w) => w.includes("CAPI 503 service unavailable")),
            `expected console.warn to include error text; got: ${JSON.stringify(warnings)}`,
        );
        assert.ok(
            !warnings.some((w) => w.includes(secretToken)),
            "console.warn must never leak raw GitHub tokens",
        );
        assert.ok(
            h.traces.warn.some((w) => w.includes("CAPI 503 service unavailable")),
            `expected activity traceWarn to include error text; got: ${JSON.stringify(h.traces.warn)}`,
        );

        // Event says check failed, NOT no_vision_support.
        const drops = h.recordedEvents.filter((e) => e.eventType === "runtime.attachment_dropped");
        assert.equal(drops.length, 1);
        assert.equal(drops[0].data.reason, "vision_check_failed");
        assert.notEqual(drops[0].data.reason, "no_vision_support");
        // The upstream error text stays in the trace. The stored event does not carry it.
        assert.deepEqual(Object.keys(drops[0].data).sort(), ["contentType", "filename", "modelId", "reason"]);
        assert.ok(!JSON.stringify(drops[0].data).includes("CAPI 503"));

        // Prompt note says the check failed, NOT that the model does not support image input.
        const sent = h.sendsBySession.get("s-fail")[0];
        assert.equal(sent.attachments, undefined);
        assert.match(sent.prompt, /vision capability check failed/i);
        assert.doesNotMatch(sent.prompt, /does not support image input/i);
    });

    test(`${sdkVersion}: genuine vision:false model still reports no_vision_support`, async (t) => {
        const h = makeHarness(t, {
            sdkVersion,
            workerDefaultToken: undefined,
            sessionOwners: { "s-novis": { provider: "aad", subject: "alice" } },
            userTokens: { alice: "tok-alice" },
            catalogByToken: {
                "tok-alice": [makeModelEntry(MODEL, { vision: false })],
            },
        });

        await h.runTurn("s-novis", { attachments: makeAttachmentRefs(["no-vis.png"]) });
        const drops = h.recordedEvents.filter((e) => e.eventType === "runtime.attachment_dropped");
        assert.equal(drops.length, 1);
        assert.equal(drops[0].data.reason, "no_vision_support");
        assert.match(h.sendsBySession.get("s-novis")[0].prompt, /does not support image input/);
    });

    test(`${sdkVersion}: catalog max_prompt_images=1 with 3 images sends first and drops others as too_many_images`, async (t) => {
        const h = makeHarness(t, {
            sdkVersion,
            workerDefaultToken: undefined,
            sessionOwners: { "s-limit": { provider: "aad", subject: "alice" } },
            userTokens: { alice: "tok-alice" },
            catalogByToken: {
                __default__: new Error("401 missing default"),
                "tok-alice": [makeModelEntry(MODEL, { vision: true, maxImages: 1 })],
            },
        });

        await h.runTurn("s-limit", { attachments: makeAttachmentRefs(["one.png", "two.png", "three.png"]) });

        const sent = h.sendsBySession.get("s-limit")[0];
        assert.equal(sent.attachments?.length, 1);
        assert.equal(sent.attachments[0].displayName, "one.png");

        const drops = h.recordedEvents.filter((e) => e.eventType === "runtime.attachment_dropped");
        assert.equal(drops.length, 2);
        assert.deepEqual(drops.map((d) => ({ filename: d.data.filename, reason: d.data.reason })), [
            { filename: "two.png", reason: "too_many_images" },
            { filename: "three.png", reason: "too_many_images" },
        ]);
        assert.match(sent.prompt, /\[image attachment 'two\.png' omitted — too many images\]/);
        assert.match(sent.prompt, /\[image attachment 'three\.png' omitted — too many images\]/);
    });

    test(`${sdkVersion}: declared vision.maxImages=4 wins over catalog max_prompt_images=1 and sends all 4 images`, async (t) => {
        const h = makeHarness(t, {
            sdkVersion,
            workerDefaultToken: undefined,
            providers: [{
                id: "github-copilot",
                type: "github",
                models: [{ name: MODEL, vision: { maxImages: 4 } }],
            }],
            sessionOwners: { "s-decl": { provider: "aad", subject: "alice" } },
            userTokens: { alice: "tok-alice" },
            catalogByToken: {
                "tok-alice": [makeModelEntry(MODEL, { vision: true, maxImages: 1 })],
            },
        });

        await h.runTurn("s-decl", { attachments: makeAttachmentRefs(["a.png", "b.png", "c.png", "d.png"]) });

        const sent = h.sendsBySession.get("s-decl")[0];
        assert.deepEqual(sent.attachments?.map((a) => a.displayName), ["a.png", "b.png", "c.png", "d.png"]);
        assert.equal(h.recordedEvents.filter((e) => e.eventType === "runtime.attachment_dropped").length, 0);
        assert.equal(h.listModelsCalls.length, 0);
        assert.equal(h.rpcModelsListCalls.length, 0);
    });

    test(`${sdkVersion}: declared vision with no count applies PilotSwarm's own cap of ${ATTACHMENTS_MAX_COUNT}`, async (t) => {
        const h = makeHarness(t, {
            sdkVersion,
            workerDefaultToken: undefined,
            providers: [{
                id: "github-copilot",
                type: "github",
                models: [{ name: MODEL, vision: {} }],
            }],
            sessionOwners: { "s-cap": { provider: "aad", subject: "alice" } },
            userTokens: { alice: "tok-alice" },
            catalogByToken: {
                "tok-alice": [makeModelEntry(MODEL, { vision: true, maxImages: 1 })],
            },
        });

        await h.runTurn("s-cap", {
            attachments: makeAttachmentRefs(["a.png", "b.png", "c.png", "d.png", "e.png"]),
        });

        const sent = h.sendsBySession.get("s-cap")[0];
        assert.equal(sent.attachments?.length, 4);
        assert.deepEqual(sent.attachments?.map((a) => a.displayName), ["a.png", "b.png", "c.png", "d.png"]);
    });
}

// ─── R1-TOKEN: model metadata for a session without the ambient provider never uses the worker's credential ───
//
// Only the external edges are faked: the owner's key read (getUserGitHubCopilotKey, with the real driver error shapes)
// and the Copilot model-list endpoint (listModels / rpc.models.list, with the real response and 401 shapes). The
// SessionManager, the sealed identity registry, the identity selection and runTurn are the real ones. Each refusal
// warms or leaves cold the worker's own catalog cache and then counts, after the failure point, every model-list call,
// every client created and every model-catalog cache read: all must be zero.

const WORKER_TOKEN = "tok-worker";
const ALICE = { provider: "aad", subject: "alice" };
const DORA = { provider: "aad", subject: "dora" };
const asMeRow = (id, identity = "user") => ({ identity, binding: "owner-token-broker", mode: "user", provider: ALICE.provider, subject: ALICE.subject, rootSessionId: id });
const defaultRow = (id, identity = "default") => ({ identity, binding: "ambient", mode: "default", provider: null, subject: null, rootSessionId: id });
// The pg driver's errors: an insufficient-privilege SQLSTATE (not transient) and a dropped connection (transient).
const keyReadDenied = () => Object.assign(new Error("permission denied for function cms_get_user_github_copilot_key"), { code: "42501" });
const keyReadDropped = () => new Error("Connection terminated unexpectedly");
// The Copilot model-list endpoint's answer to a revoked token.
const providerUnauthorized = () => Object.assign(new Error("Unauthorized"), { status: 401 });

/** The sealed registry for one test: { default, user } plus `extra`; reset after it. */
function sealRunAsMe(t, extra = []) {
    resetIdentityRegistryForTests();
    registerRunAsMeIdentities();
    for (const reg of extra) registerIdentity(reg);
    sealIdentityRegistry();
    t.after(() => resetIdentityRegistryForTests());
}

function asMeHarness(t, { sdkVersion = "v2", keyRead, identities = { "s-alice": asMeRow("s-alice") }, sessionOwners, sessionParents,
    catalogByToken, rpcModelsList, providers, sessionModels } = {}) {
    return makeHarness(t, {
        sdkVersion,
        workerDefaultToken: WORKER_TOKEN,
        sessionOwners: sessionOwners ?? { "s-alice": ALICE, "s-default": DORA },
        identities,
        sessionParents,
        keyRead,
        rpcModelsList,
        ...(providers ? { providers } : {}),
        ...(sessionModels ? { sessionModels } : {}),
        catalogByToken: catalogByToken ?? {
            [WORKER_TOKEN]: [makeModelEntry(MODEL, { vision: true, maxImages: 9 })],
            "tok-alice": [makeModelEntry(MODEL, { vision: true, maxImages: 2 })],
        },
    });
}

/** Warm control: a default session fills the worker's own catalog cache first. */
async function warmWorkerCache(h) {
    const info = await h.manager.getModelVisionInfo(MODEL_REF, { sessionId: "s-default" });
    assert.equal(info.known, true);
    assert.equal(info.maxImages, 9, "the default session read the worker's catalog");
    assert.ok(h.cacheReads.length > 0);
}

function callMarks(h) {
    return { list: h.listModelsCalls.length, rpc: h.rpcModelsListCalls.length, ensure: h.ensureClientCalls.length, cache: h.cacheReads.length };
}

/** After `mark`: no model-list call of any kind, no client created, no model-catalog cache read. */
function assertNoCredentialUse(h, mark, label) {
    assert.deepEqual(h.listModelsCalls.slice(mark.list), [], `${label}: no client.listModels() (the worker's credential)`);
    assert.deepEqual(h.rpcModelsListCalls.slice(mark.rpc), [], `${label}: no rpc.models.list`);
    assert.deepEqual(h.ensureClientCalls.slice(mark.ensure), [], `${label}: no client created`);
    assert.deepEqual(h.cacheReads.slice(mark.cache), [], `${label}: no model-catalog cache read (the warm worker cache included)`);
}

/** After `mark`: only the owner's token reaches the model-list endpoint, and only its own cache entry is read. */
function assertOnlyOwnerCredential(h, mark, ownerToken, label) {
    assert.deepEqual(h.listModelsCalls.slice(mark.list).filter((c) => c.clientToken !== ownerToken), [],
        `${label}: no listModels() on any other token`);
    for (const c of h.rpcModelsListCalls.slice(mark.rpc)) {
        assert.equal(c.params.gitHubToken, ownerToken, `${label}: rpc.models.list carries the owner's token`);
    }
    for (const c of h.ensureClientCalls.slice(mark.ensure)) {
        if (c.sdkVersion !== "v2") assert.equal(c.token, ownerToken, `${label}: an SDK 1 client only for the owner's token`);
    }
    for (const key of h.cacheReads.slice(mark.cache)) {
        assert.ok(key.includes("\0tok:") || key.includes(ownerToken), `${label}: no read of the default cache entry (${JSON.stringify(key)})`);
    }
}

function refusal(code, { status, retryable = false, notIn = [] } = {}) {
    return (err) => {
        assert.equal(err?.name, "IdentitySessionError", String(err?.stack ?? err));
        assert.equal(err.code, code, err.message);
        if (status !== undefined) assert.equal(err.status, status);
        assert.equal(err.retryable, retryable);
        assert.match(err.message, /nothing was run/i);
        for (const text of notIn) assert.ok(!err.message.includes(text), `the message does not carry "${text}"`);
        return true;
    };
}

test("R1-TOKEN U1 SDK 2: an As Me session whose owner key read fails (not transient) is refused; the warm worker cache is not read", async (t) => {
    sealRunAsMe(t);
    const h = asMeHarness(t, { keyRead: () => { throw keyReadDenied(); } });
    await warmWorkerCache(h);
    const mark = callMarks(h);
    await assert.rejects(h.manager.getModelVisionInfo(MODEL_REF, { sessionId: "s-alice" }),
        refusal("IDENTITY_LOOKUP_UNAVAILABLE", { status: 503, retryable: false, notIn: ["permission denied", "tok-"] }));
    assert.ok(h.keyReads.includes("alice"), "the owner's key was read");
    assertNoCredentialUse(h, mark, "U1");
});

test("R1-TOKEN U2 SDK 2: a transient owner key read failure is refused as retryable, with no worker call", async (t) => {
    sealRunAsMe(t);
    const h = asMeHarness(t, { keyRead: () => { throw keyReadDropped(); } });
    await warmWorkerCache(h);
    const mark = callMarks(h);
    await assert.rejects(h.manager.getModelVisionInfo(MODEL_REF, { sessionId: "s-alice" }),
        refusal("IDENTITY_LOOKUP_UNAVAILABLE", { status: 503, retryable: true, notIn: ["Connection terminated"] }));
    assertNoCredentialUse(h, mark, "U2");
});

test("R1-TOKEN U3 SDK 2: an As Me owner with no stored key (null) is refused GHCP_KEY_MISSING 400; cold cache, no worker call", async (t) => {
    sealRunAsMe(t);
    const h = asMeHarness(t, { keyRead: () => null });
    const mark = callMarks(h);
    await assert.rejects(h.manager.getModelVisionInfo(MODEL_REF, { sessionId: "s-alice" }),
        refusal("GHCP_KEY_MISSING", { status: 400, retryable: false, notIn: ["aad"] }));
    assertNoCredentialUse(h, mark, "U3");
});

test("R1-TOKEN U4 SDK 1: an As Me owner key read failure is refused; no token-less (default-credential) client or cache", async (t) => {
    sealRunAsMe(t);
    const h = asMeHarness(t, { sdkVersion: "v1", keyRead: () => { throw keyReadDenied(); } });
    await warmWorkerCache(h);
    const mark = callMarks(h);
    await assert.rejects(h.manager.getModelVisionInfo(MODEL_REF, { sessionId: "s-alice" }),
        refusal("IDENTITY_LOOKUP_UNAVAILABLE", { status: 503 }));
    assertNoCredentialUse(h, mark, "U4");
});

test("R1-TOKEN U4b SDK 1: an As Me owner with no stored key is refused GHCP_KEY_MISSING, cold, with no client", async (t) => {
    sealRunAsMe(t);
    const h = asMeHarness(t, { sdkVersion: "v1", keyRead: () => null });
    const mark = callMarks(h);
    await assert.rejects(h.manager.getModelVisionInfo(MODEL_REF, { sessionId: "s-alice" }),
        refusal("GHCP_KEY_MISSING", { status: 400 }));
    assertNoCredentialUse(h, mark, "U4b");
});

test("R1-TOKEN U5 SDK 2: an ownerless As Me child reads its lineage owner's key, never the worker's", async (t) => {
    sealRunAsMe(t);
    const h = asMeHarness(t, {
        identities: { "s-alice": asMeRow("s-alice"), "s-child": asMeRow("s-child") },
        sessionOwners: { "s-alice": ALICE, "s-default": DORA },
        sessionParents: { "s-child": "s-alice" },
        keyRead: (principal) => (principal.subject === "alice" ? "tok-alice" : null),
    });
    await warmWorkerCache(h);
    const mark = callMarks(h);
    const info = await h.manager.getModelVisionInfo(MODEL_REF, { sessionId: "s-child" });
    assert.equal(info.known, true);
    assert.equal(info.maxImages, 2, "the owner's own catalog");
    assert.equal(h.rpcModelsListCalls.slice(mark.rpc).length, 1);
    assertOnlyOwnerCredential(h, mark, "tok-alice", "U5");
});

test("R1-TOKEN U5b SDK 1: an ownerless As Me child reads its lineage owner's key on its own client", async (t) => {
    sealRunAsMe(t);
    const h = asMeHarness(t, {
        sdkVersion: "v1",
        identities: { "s-alice": asMeRow("s-alice"), "s-child": asMeRow("s-child") },
        sessionOwners: { "s-alice": ALICE, "s-default": DORA },
        sessionParents: { "s-child": "s-alice" },
        keyRead: (principal) => (principal.subject === "alice" ? "tok-alice" : null),
    });
    await warmWorkerCache(h);
    const mark = callMarks(h);
    const info = await h.manager.getModelVisionInfo(MODEL_REF, { sessionId: "s-child" });
    assert.equal(info.maxImages, 2, "the owner's own catalog");
    assert.equal(h.listModelsCalls.slice(mark.list).length, 1);
    assertOnlyOwnerCredential(h, mark, "tok-alice", "U5b");
});

test("R1-TOKEN U6 SDK 2: a session whose identity cannot be read is refused before any key read or worker call", async (t) => {
    sealRunAsMe(t);
    const h = asMeHarness(t, { identities: { "s-alice": keyReadDropped() }, keyRead: () => null });
    await warmWorkerCache(h);
    const mark = callMarks(h);
    const reads = h.keyReads.length;
    await assert.rejects(h.manager.getModelVisionInfo(MODEL_REF, { sessionId: "s-alice" }), (err) => {
        assert.equal(err?.name, "IdentitySessionError", String(err?.stack ?? err));
        assert.equal(err.code, "IDENTITY_LOOKUP_UNAVAILABLE");
        assert.ok(!err.message.includes("Connection terminated"));
        return true;
    });
    assert.equal(h.keyReads.length, reads, "no key read");
    assertNoCredentialUse(h, mark, "U6");
});

test("R1-TOKEN U6b SDK 2: an unknown (unregistered) identity is not ambient: refused, no worker call", async (t) => {
    sealRunAsMe(t);
    const h = asMeHarness(t, { identities: { "s-alice": defaultRow("s-alice", "ghost") }, keyRead: () => null });
    await warmWorkerCache(h);
    const mark = callMarks(h);
    await assert.rejects(h.manager.getModelVisionInfo(MODEL_REF, { sessionId: "s-alice" }), (err) => {
        assert.equal(err?.name, "IdentitySessionError", String(err?.stack ?? err));
        assert.equal(err.code, "IDENTITY_LOOKUP_UNAVAILABLE");
        return true;
    });
    assertNoCredentialUse(h, mark, "U6b");
});

test("R1-TOKEN U7 SDK 2: a warm route with no token is not used; the owner's missing key refuses", async (t) => {
    sealRunAsMe(t);
    const h = asMeHarness(t, { keyRead: () => null });
    await warmWorkerCache(h);
    // A warm SDK 2 route of this session on the Copilot API with no session token (as turn start built it before).
    h.manager.sessionModelRoutings.set("s-alice", { model: MODEL, github: { capi: { enabled: true } } });
    const mark = callMarks(h);
    await assert.rejects(h.manager.getModelVisionInfo(MODEL_REF, { sessionId: "s-alice" }),
        refusal("GHCP_KEY_MISSING", { status: 400 }));
    assertNoCredentialUse(h, mark, "U7");
});

test("R1-TOKEN U7b SDK 2: a warm route's token alone is not proof; the owner's current key is read and used", async (t) => {
    sealRunAsMe(t);
    const h = asMeHarness(t, {
        keyRead: (principal) => (principal.subject === "alice" ? "tok-alice" : null),
        catalogByToken: {
            [WORKER_TOKEN]: [makeModelEntry(MODEL, { vision: true, maxImages: 9 })],
            "tok-alice": [makeModelEntry(MODEL, { vision: true, maxImages: 2 })],
            "tok-stale": [makeModelEntry(MODEL, { vision: true, maxImages: 7 })],
        },
    });
    h.manager.sessionModelRoutings.set("s-alice", { model: MODEL, github: { capi: { enabled: true }, token: "tok-stale" } });
    const mark = callMarks(h);
    const info = await h.manager.getModelVisionInfo(MODEL_REF, { sessionId: "s-alice" });
    assert.equal(info.maxImages, 2);
    assert.ok(h.keyReads.includes("alice"));
    assertOnlyOwnerCredential(h, mark, "tok-alice", "U7b");
});

test("R1-TOKEN U8 SDK 2 runTurn: an image turn whose owner key read fails at the vision check refuses the whole turn", async (t) => {
    sealRunAsMe(t);
    // The failure point: the second key read (the vision check). Turn start's own work before it (its key read, the
    // shared SDK 2 client) is legitimate and stays before the mark.
    let mark;
    const h = asMeHarness(t, {
        keyRead: (principal, n) => {
            if (n === 1) return "tok-alice"; // turn start
            mark = callMarks(h);
            throw keyReadDenied(); // the vision check
        },
    });
    const result = await h.runTurn("s-alice", { attachments: makeAttachmentRefs(["chart.png"]) });
    assert.ok(mark, "the vision check read the owner's key a second time (the failure point was reached)");
    assertNoCredentialUse(h, mark, "U8 after the vision-check refusal");
    assert.equal(result.type, "error", JSON.stringify(result));
    assert.equal(result.retryable, false);
    assert.match(result.message, /model credential could not be read/);
    assert.ok(!result.message.includes("permission denied"));
    assert.ok(h.keyReads.length >= 2, "the vision check read the owner's key again");
    assert.equal(h.recordedEvents.filter((e) => e.eventType === "runtime.attachment_dropped").length, 0, "no images dropped: the turn did not run");
    assert.equal((h.sendsBySession.get("s-alice") ?? []).length, 0, "nothing was sent");
    assert.deepEqual(h.listModelsCalls, [], "no listModels() on the worker's credential");
    assert.deepEqual(h.rpcModelsListCalls, [], "no model list at all");
});

test("R1-TOKEN U8 control SDK 2 runTurn: an As Me image turn with its owner's key reaches the vision check and sends the image", async (t) => {
    sealRunAsMe(t);
    const h = asMeHarness(t, { keyRead: (principal) => (principal.subject === "alice" ? "tok-alice" : null) });
    const result = await h.runTurn("s-alice", { attachments: makeAttachmentRefs(["chart.png"]) });
    assert.equal(result.type, "completed", JSON.stringify(result));
    assert.equal(h.sendsBySession.get("s-alice")[0].attachments?.length, 1);
    assert.deepEqual(h.listModelsCalls, []);
    // The vision check (cold cache) really asked the model-list endpoint, on the owner's token only.
    assert.ok(h.rpcModelsListCalls.length >= 1, "the vision check listed models through an owner RPC");
    for (const c of h.rpcModelsListCalls) assert.equal(c.params.gitHubToken, "tok-alice");
});

test("R1-TOKEN U9 SDK 2: a revoked owner key (model list answers 401) reports lookupError; no retry on the worker's token", async (t) => {
    sealRunAsMe(t);
    const h = asMeHarness(t, {
        keyRead: (principal) => (principal.subject === "alice" ? "tok-alice-revoked" : null),
        rpcModelsList: (params) => {
            if (params.gitHubToken === "tok-alice-revoked") throw providerUnauthorized();
            return { models: [makeModelEntry(MODEL, { vision: true, maxImages: 9 })] };
        },
    });
    await warmWorkerCache(h);
    const mark = callMarks(h);
    const info = await h.manager.getModelVisionInfo(MODEL_REF, { sessionId: "s-alice" });
    assert.equal(info.known, false);
    assert.equal(info.vision, false);
    assert.match(info.lookupError ?? "", /Unauthorized/);
    assert.equal(h.rpcModelsListCalls.slice(mark.rpc).length, 1, "one call, no retry");
    assertOnlyOwnerCredential(h, mark, "tok-alice-revoked", "U9");
});

test("R1-TOKEN U10 control SDK 2: a default session keeps the worker's token when its owner key read fails or is missing", async (t) => {
    sealRunAsMe(t);
    for (const keyRead of [() => { throw keyReadDenied(); }, () => null]) {
        const h = asMeHarness(t, { keyRead });
        const info = await h.manager.getModelVisionInfo(MODEL_REF, { sessionId: "s-default" });
        assert.equal(info.known, true);
        assert.equal(info.maxImages, 9, "the worker's catalog");
        assert.equal(h.listModelsCalls.length, 1);
        assert.equal(h.listModelsCalls[0].clientToken, WORKER_TOKEN);
    }
});

test("R1-TOKEN U11 control SDK 2: a third identity on the ambient provider keeps the worker's token", async (t) => {
    sealRunAsMe(t, [{ id: "reader", label: "Reader", provider: ambientProvider() }]);
    const h = asMeHarness(t, {
        identities: { "s-reader": defaultRow("s-reader", "reader") },
        sessionOwners: { "s-reader": ALICE },
        keyRead: () => null,
    });
    const info = await h.manager.getModelVisionInfo(MODEL_REF, { sessionId: "s-reader" });
    assert.equal(info.maxImages, 9);
    assert.equal(h.listModelsCalls.length, 1);
    assert.equal(h.listModelsCalls[0].clientToken, WORKER_TOKEN);
});

test("R1-TOKEN U12 SDK 2: a second owner-bound broker identity is refused like As Me", async (t) => {
    sealRunAsMe(t, [{ id: "user2", label: "Run as me (second)", provider: ownerTokenBrokerProvider(),
        policy: { ownerBound: true, sharing: "private" } }]);
    const h = asMeHarness(t, { identities: { "s-alice": asMeRow("s-alice", "user2") }, keyRead: () => null });
    await warmWorkerCache(h);
    const mark = callMarks(h);
    await assert.rejects(h.manager.getModelVisionInfo(MODEL_REF, { sessionId: "s-alice" }),
        refusal("GHCP_KEY_MISSING", { status: 400 }));
    assertNoCredentialUse(h, mark, "U12");
});

test("R1-TOKEN U13 SDK 2: an As Me session on a non-GitHub provider model never reads the worker's Copilot catalog", async (t) => {
    sealRunAsMe(t);
    const h = asMeHarness(t, {
        providers: [
            { id: "github-copilot", type: "github", models: [MODEL] },
            { id: "byok", type: "openai", baseUrl: "https://example.invalid/v1", apiKey: "k", models: [MODEL] },
        ],
        keyRead: () => null,
    });
    await warmWorkerCache(h);
    const mark = callMarks(h);
    const info = await h.manager.getModelVisionInfo(`byok:${MODEL}`, { sessionId: "s-alice" });
    assert.equal(info.known, false);
    assert.equal(info.vision, false);
    assertNoCredentialUse(h, mark, "U13");
});
