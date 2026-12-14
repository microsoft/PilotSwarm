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
                ? client.options?.github?.token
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
    const sessionCatalog = {
        getSession: async (sessionId) => ({
            sessionId,
            model: sessionModels[sessionId] ?? defaultModel,
            owner: sessionOwners[sessionId] ?? null,
        }),
        getUserGitHubCopilotKey: async (principal) => userTokens[principal.subject] ?? null,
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
