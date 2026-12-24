import { describe, it, expect, vi } from "vitest";
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { FEATURE_FLAGS } from "../../src/feature-flags.ts";
import { FeatureFlagCache } from "../../src/feature-flag-cache.ts";
import { COPILOT_SDK_V2_FEATURE, resolveCopilotSdkVersion } from "../../src/copilot-sdk-version.ts";
import {
    buildCopilotV2SessionModelConfig,
    COPILOT_V2_CLIENT_PREFIX,
    createCopilotClient,
    prepareToolsForSdkVersion,
    READ_ONLY_IDEMPOTENT_TOOL_NAMES,
    selectUtilityModel,
    stopCopilotClient,
    textOnlyCopilotSessionOptions,
} from "../../src/copilot-client.ts";
import { SessionManager, V2_SUBAGENT_RESPONSE_MAX_CHARS } from "../../src/session-manager.ts";
import { ManagedSession } from "../../src/managed-session.ts";
import { STREAMING_EVENT_TYPES, TURN_RESULT_EXCLUDED_EVENT_TYPES } from "../../src/turn-result-events.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import { runRegenDistill } from "../../src/regen-worker.ts";
import { SummaryTitleSchema } from "../../src/session-proxy.ts";
import { appendSystemContextBlock } from "../../src/prompt-system-context.ts";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { createCopilotProviderServer } from "../helpers/copilot-provider-server.mjs";
import { declareToolRows } from "../helpers/tool-rows-src.js";

// IDENT-MANIFEST: a tool or MCP method without an identity row is offered to nobody. Declare the rows a deployment declares.
declareToolRows("toggle_probe", "secret_subagent_tool", "failing_probe");

const MODEL = "gpt-5.6-terra";
const ALICE = { provider: "test", subject: "alice" };
const BOB = { provider: "test", subject: "bob" };

function stubFactStore() {
    return {
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    };
}

function makeFlagCache(initialSettings = []) {
    let revision = 1;
    let settings = initialSettings;
    const def = () => ({
        featureKey: COPILOT_SDK_V2_FEATURE,
        ...FEATURE_FLAGS[COPILOT_SDK_V2_FEATURE],
        revision: String(revision),
    });
    const cache = new FeatureFlagCache({
        revisions: async () => [{ featureKey: COPILOT_SDK_V2_FEATURE, revision: String(revision) }],
        snapshot: async () => ({ definitions: [def()], settings: structuredClone(settings) }),
    });
    return {
        cache,
        async update(nextSettings) {
            revision += 1;
            settings = nextSettings;
            await cache.pollRevisionsAndRefresh();
        },
    };
}

function createManager(home, providerBaseUrl, opts = {}) {
    const registry = new ModelProviderRegistry({
        providers: [{
            id: "synthetic",
            type: "openai",
            wireApi: "completions",
            baseUrl: providerBaseUrl,
            apiKey: "synthetic-key",
            models: [{ name: MODEL }],
        }],
    });
    const manager = new SessionManager(opts.githubToken, null, {
        frameworkBasePrompt: "SDK v2 test assistant.",
        nativeSubagents: opts.nativeSubagents ?? "sync",
        modelProviders: registry,
        ...(opts.customAgents ? { customAgents: opts.customAgents } : {}),
        ...(opts.agentPromptLookup ? { agentPromptLookup: opts.agentPromptLookup } : {}),
    }, join(home, "session-state"));
    manager.setFactStore(stubFactStore());
    if (opts.featureFlags) manager.setFeatureFlagCache(opts.featureFlags);
    if (opts.catalog) manager.setSessionCatalog(opts.catalog);
    return manager;
}

describe("Copilot SDK v2 feature switch & Bucket-1 capabilities", () => {
    it("migration 0106 and FeatureFlagCache resolve default v1, per-user v2, cluster v2, and env override", async () => {
        const m106 = CMS_MIGRATIONS("sdk_v2_test").find(m => m.version === "0106");
        expect(m106).toBeDefined();
        expect(m106.name).toBe("copilot_sdk_v2_flag");
        expect(m106.sql).toContain("'copilot.sdk_v2'");
        expect(m106.sql).toContain("'migration:0106'");

        const { cache, update } = makeFlagCache([
            { featureKey: COPILOT_SDK_V2_FEATURE, scope: "cluster", userId: null, enabled: false, allowUserOverride: true, revision: "1" },
        ]);
        await cache.pollRevisionsAndRefresh();

        expect(resolveCopilotSdkVersion({ cache, owner: ALICE, ignoreEnvOverride: true })).toBe("v1");
        expect(resolveCopilotSdkVersion({ cache, owner: ALICE, env: { PILOTSWARM_COPILOT_SDK_V2: "1" } })).toBe("v2");

        await update([
            { featureKey: COPILOT_SDK_V2_FEATURE, scope: "cluster", userId: null, enabled: false, allowUserOverride: true, revision: "2" },
            { featureKey: COPILOT_SDK_V2_FEATURE, scope: "user", userId: 1, owner: ALICE, enabled: true, allowUserOverride: null, revision: "2" },
        ]);
        expect(resolveCopilotSdkVersion({ cache, owner: ALICE, ignoreEnvOverride: true })).toBe("v2");
        expect(resolveCopilotSdkVersion({ cache, owner: BOB, ignoreEnvOverride: true })).toBe("v1");

        await update([
            { featureKey: COPILOT_SDK_V2_FEATURE, scope: "cluster", userId: null, enabled: true, allowUserOverride: true, revision: "3" },
        ]);
        expect(resolveCopilotSdkVersion({ cache, owner: ALICE, ignoreEnvOverride: true })).toBe("v2");
        expect(resolveCopilotSdkVersion({ cache, owner: BOB, ignoreEnvOverride: true })).toBe("v2");
        await cache.stop();
    });

    it("runs alice on v2 (1.0.119) and bob on v1 (1.0.112) simultaneously on the same SessionManager", { timeout: 60_000 }, async () => {
        const home = mkdtempSync(join(tmpdir(), "ps-v2-coexist-"));
        const provider = await createNativeCopilotProvider((body) => {
            const text = JSON.stringify(body.messages ?? []);
            if (text.includes("WHO_ALICE")) return { content: "HELLO_ALICE" };
            if (text.includes("WHO_BOB")) return { content: "HELLO_BOB" };
            return { content: "OK" };
        });
        const { cache } = makeFlagCache([
            { featureKey: COPILOT_SDK_V2_FEATURE, scope: "cluster", userId: null, enabled: false, allowUserOverride: true, revision: "1" },
            { featureKey: COPILOT_SDK_V2_FEATURE, scope: "user", userId: 1, owner: ALICE, enabled: true, allowUserOverride: null, revision: "1" },
        ]);
        await cache.pollRevisionsAndRefresh();
        const manager = createManager(home, provider.baseUrl, { featureFlags: cache });
        try {
            const aliceId = randomUUID();
            const bobId = randomUUID();
            const aliceSession = await manager.getOrCreate(aliceId, {
                model: `synthetic:${MODEL}`,
                workingDirectory: home,
                sessionOwner: ALICE,
                ignoreCopilotSdkEnvOverride: true,
            }, { turnIndex: 0 });
            const bobSession = await manager.getOrCreate(bobId, {
                model: `synthetic:${MODEL}`,
                workingDirectory: home,
                sessionOwner: BOB,
                ignoreCopilotSdkEnvOverride: true,
            }, { turnIndex: 0 });

            const [aliceRes, bobRes] = await Promise.all([
                aliceSession.runTurn("WHO_ALICE"),
                bobSession.runTurn("WHO_BOB"),
            ]);
            expect(aliceRes.content).toContain("HELLO_ALICE");
            expect(bobRes.content).toContain("HELLO_BOB");

            const aliceClient = manager.warmSessionClients.get(aliceId);
            const bobClient = manager.warmSessionClients.get(bobId);
            expect(aliceClient).not.toBe(bobClient);
            expect(await aliceClient.getStatus()).toMatchObject({ version: "1.0.119", protocolVersion: 4 });
            expect(await bobClient.getStatus()).toMatchObject({ version: "1.0.112", protocolVersion: 3 });
        } finally {
            await manager.shutdown();
            await cache.stop();
            await provider.close();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("supports live v1 -> v2 -> v1 toggle on the same sessionId preserving bash and custom tool outputs", { timeout: 90_000 }, async () => {
        const home = mkdtempSync(join(tmpdir(), "ps-v2-toggle-"));
        const provider = await createNativeCopilotProvider((body) => {
            const messages = body.messages ?? [];
            const last = messages.at(-1);
            const lastText = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
            const allText = JSON.stringify(messages);

            // Turn 1 (v1): bash + toggle_probe
            if (last?.role === "user" && lastText.includes("TOGGLE_T1")) {
                return { tools: [{ name: "bash", args: { command: "echo T1_V1_BASH", description: "v1 bash" } }] };
            }
            if (last?.role === "tool" && lastText.includes("T1_V1_BASH") && !allText.includes("PROBE:v1")) {
                return { tools: [{ name: "toggle_probe", args: { tag: "v1" } }] };
            }
            if (last?.role === "tool" && lastText.includes("PROBE:v1")) {
                return { content: "T1_V1_DONE" };
            }

            // Turn 2 (v2): verify T1 markers, run bash + toggle_probe
            if (last?.role === "user" && lastText.includes("TOGGLE_T2")) {
                expect(allText).toContain("T1_V1_BASH");
                expect(allText).toContain("PROBE:v1");
                return { tools: [{ name: "bash", args: { command: "echo T2_V2_BASH", description: "v2 bash" } }] };
            }
            if (last?.role === "tool" && lastText.includes("T2_V2_BASH") && !allText.includes("PROBE:v2")) {
                return { tools: [{ name: "toggle_probe", args: { tag: "v2" } }] };
            }
            if (last?.role === "tool" && lastText.includes("PROBE:v2")) {
                return { content: "T2_V2_DONE" };
            }

            // Turn 3 (back to v1): verify T2 markers survived rollback
            if (last?.role === "user" && lastText.includes("TOGGLE_T3")) {
                expect(allText).toContain("T2_V2_BASH");
                expect(allText).toContain("PROBE:v2");
                return { content: "T3_V1_ROLLBACK_OK" };
            }

            return { content: "OK" };
        });

        const { cache, update } = makeFlagCache([
            { featureKey: COPILOT_SDK_V2_FEATURE, scope: "cluster", userId: null, enabled: false, allowUserOverride: true, revision: "1" },
        ]);
        await cache.pollRevisionsAndRefresh();
        const manager = createManager(home, provider.baseUrl, { featureFlags: cache });
        const toggleProbe = {
            name: "toggle_probe",
            description: "Record toggle phase.",
            parameters: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] },
            handler: async (args) => `PROBE:${args.tag}`,
        };

        try {
            const sessionId = randomUUID();
            manager.setConfig(sessionId, { tools: [toggleProbe] });
            const baseCfg = {
                model: `synthetic:${MODEL}`,
                workingDirectory: home,
                sessionOwner: ALICE,
                ignoreCopilotSdkEnvOverride: true,
            };

            // Turn 1 on v1
            const s1 = await manager.getOrCreate(sessionId, { ...baseCfg }, { turnIndex: 0 });
            expect(await manager.warmSessionClients.get(sessionId).getStatus()).toMatchObject({ version: "1.0.112", protocolVersion: 3 });
            const r1 = await s1.runTurn("TOGGLE_T1");
            expect(r1.content).toContain("T1_V1_DONE");

            // Flip alice to v2
            await update([
                { featureKey: COPILOT_SDK_V2_FEATURE, scope: "cluster", userId: null, enabled: false, allowUserOverride: true, revision: "2" },
                { featureKey: COPILOT_SDK_V2_FEATURE, scope: "user", userId: 1, owner: ALICE, enabled: true, allowUserOverride: null, revision: "2" },
            ]);
            const s2 = await manager.getOrCreate(sessionId, { ...baseCfg }, { turnIndex: 1 });
            expect(s2).not.toBe(s1);
            expect(await manager.warmSessionClients.get(sessionId).getStatus()).toMatchObject({ version: "1.0.119", protocolVersion: 4 });
            const r2 = await s2.runTurn("TOGGLE_T2");
            expect(r2.content).toContain("T2_V2_DONE");

            // Rollback alice to v1
            await update([
                { featureKey: COPILOT_SDK_V2_FEATURE, scope: "cluster", userId: null, enabled: false, allowUserOverride: true, revision: "3" },
            ]);
            const s3 = await manager.getOrCreate(sessionId, { ...baseCfg }, { turnIndex: 2 });
            expect(s3).not.toBe(s2);
            expect(await manager.warmSessionClients.get(sessionId).getStatus()).toMatchObject({ version: "1.0.112", protocolVersion: 3 });
            const r3 = await s3.runTurn("TOGGLE_T3");
            expect(r3.content).toContain("T3_V1_ROLLBACK_OK");
        } finally {
            await manager.shutdown();
            await cache.stop();
            await provider.close();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("Bucket 1 #1 & #2 & #6: multi-tenant state isolation, shared v2 client pool across user tokens, and idempotent read tools", async () => {
        const home = mkdtempSync(join(tmpdir(), "ps-v2-cap126-"));
        const tokensByUser = new Map([["alice", "ghu_alice_111"], ["bob", "ghu_bob_222"]]);
        const catalog = {
            getSession: async (id) => ({
                sessionId: id,
                owner: id.startsWith("alice") ? ALICE : BOB,
                state: "idle",
            }),
            getUserGitHubCopilotKey: async (principal) => tokensByUser.get(principal.subject) ?? null,
            recordEvents: async () => {},
        };
        const registry = new ModelProviderRegistry({
            providers: [{ id: "github", type: "github", models: [{ name: "gpt-4.1" }] }],
        });

        const makeMockManager = (sdkVersion) => {
            const createdConfigs = [];
            const manager = new SessionManager(undefined, null, {
                frameworkBasePrompt: "",
                nativeSubagents: "off",
                modelProviders: registry,
            }, join(home, `state-${sdkVersion}`));
            manager.setFactStore(stubFactStore());
            manager.setSessionCatalog(catalog);
            // Intercept client creation to avoid external GitHub network calls while preserving real pooling logic!
            manager._createCopilotSession = async (_client, cfg) => {
                createdConfigs.push(cfg);
                return {
                    sessionId: cfg.sessionId,
                    on: () => () => {},
                    registerTools: () => {},
                    disconnect: async () => {},
                    destroy: async () => {},
                    getEvents: async () => [],
                };
            };
            manager._startClient = () => null;
            return { manager, createdConfigs };
        };

        try {
            // v2 shares ONE pooled client across distinct user GitHub tokens and passes per-session github.token + state isolation
            const v2 = makeMockManager("v2");
            await v2.manager.getOrCreate("alice-v2", { model: "github:gpt-4.1", copilotSdkVersion: "v2" }, { turnIndex: 0 });
            await v2.manager.getOrCreate("bob-v2", { model: "github:gpt-4.1", copilotSdkVersion: "v2" }, { turnIndex: 0 });
            expect(v2.manager.clients.size).toBe(1);
            expect(v2.createdConfigs[0].github).toEqual({ capi: { enabled: true }, token: "ghu_alice_111" });
            expect(v2.createdConfigs[1].github).toEqual({ capi: { enabled: true }, token: "ghu_bob_222" });
            expect(v2.createdConfigs[0].state).toEqual({
                infiniteSessions: { enabled: true },
                skipEmbeddingRetrieval: true,
                embeddingCacheStorage: "in-memory",
                enableCrossSessionStore: false,
            });
            const v2ReadFacts = v2.createdConfigs[0].tools.find(t => t.name === "read_facts");
            const v2StoreFact = v2.createdConfigs[0].tools.find(t => t.name === "store_fact");
            expect(v2ReadFacts?.idempotent).toBe(true);
            expect(v2StoreFact?.idempotent).toBeUndefined();
            expect(READ_ONLY_IDEMPOTENT_TOOL_NAMES.has("read_facts")).toBe(true);
            expect(prepareToolsForSdkVersion([{ name: "read_facts" }, { name: "store_fact" }], "v2").map(t => t.idempotent))
                .toEqual([true, undefined]);

            // v1 keeps separate clients per user token and strips v2-only fields
            const v1 = makeMockManager("v1");
            await v1.manager.getOrCreate("alice-v1", { model: "github:gpt-4.1", copilotSdkVersion: "v1" }, { turnIndex: 0 });
            await v1.manager.getOrCreate("bob-v1", { model: "github:gpt-4.1", copilotSdkVersion: "v1" }, { turnIndex: 0 });
            expect(v1.manager.clients.size).toBe(2);
            expect(v1.createdConfigs[0].state).toBeUndefined();
            const v1ReadFacts = v1.createdConfigs[0].tools.find(t => t.name === "read_facts");
            expect(Object.hasOwn(v1ReadFacts, "idempotent")).toBe(false);
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("Bucket 1 #3: passes MessageOptions.source and clean displayPrompt on v2 only", async () => {
        const sent = [];
        const listeners = [];
        const fakeCopilotSession = {
            sessionId: "src-session",
            on: (typeOrFn, maybeFn) => {
                const entry = typeof typeOrFn === "function" ? { type: "*", fn: typeOrFn } : { type: typeOrFn, fn: maybeFn };
                listeners.push(entry);
                return () => {
                    const idx = listeners.indexOf(entry);
                    if (idx >= 0) listeners.splice(idx, 1);
                };
            },
            registerTools: () => {},
            send: async (msg) => {
                sent.push(msg);
                for (const l of [...listeners]) {
                    if (l.type === "*" || l.type === "assistant.message") l.fn({ type: "assistant.message", data: { content: "ok" } });
                    if (l.type === "*" || l.type === "session.idle") l.fn({ type: "session.idle", data: {} });
                }
            },
        };
        const managed = new ManagedSession("src-session", fakeCopilotSession, { activeCopilotSdkVersion: "v2" });

        await managed.runTurn("Cron check", { cycleOrigin: "cron" });
        await managed.runTurn("Review this PR", { messageSender: { kind: "agent", sessionId: "reviewer-42" } });
        await managed.runTurn("System wakeup", { messageSender: { kind: "system" } });
        await managed.runTurn(appendSystemContextBlock("Hello human question", "[SYSTEM: wake note]"));

        expect(sent[0].source).toBe("automation-cron");
        expect(sent[1].source).toBe("agent-reviewer-42");
        expect(sent[2].source).toBe("system");
        expect(sent[3].source).toBeUndefined();
        expect(sent[3].displayPrompt).toBe("Hello human question");
        expect(sent[3].prompt).toContain("<system_context>");
    });

    it("Bucket 1 #4: structured responseSchema in runRegenDistill and SummaryTitleSchema + selectUtilityModel on real v2", { timeout: 60_000 }, async () => {
        const home = mkdtempSync(join(tmpdir(), "ps-v2-schema-"));
        const seenFormats = [];
        const provider = await createNativeCopilotProvider((body) => {
            if (body.response_format) seenFormats.push(body.response_format);
            const schemaName = JSON.stringify(body.response_format ?? {});
            if (schemaName.includes("standingInstructions")) {
                return {
                    content: JSON.stringify({
                        mission: "Keep database latency under 10ms",
                        standingInstructions: ["Use read replicas"],
                        currentState: "Index build running",
                        workingSet: ["src/index.ts"],
                        commitments: ["Report p99"],
                        childRoster: [],
                        factsMap: ["baseline/p99"],
                        artifactsMap: [],
                        workspaceMap: [],
                        pitfalls: [],
                        openQuestions: [],
                        recentTail: "User asked to check p99",
                    }),
                };
            }
            if (schemaName.includes('"title"')) {
                return { content: JSON.stringify({ title: "Structured V2 Title" }) };
            }
            return { content: "fallback" };
        });

        const prevDistillEnv = process.env.PILOTSWARM_REGEN_LLM_DISTILLER;
        process.env.PILOTSWARM_REGEN_LLM_DISTILLER = "1";
        let titleClient;
        try {
            const uploaded = new Map();
            const result = await runRegenDistill({
                catalog: {
                    getSessionEventsBefore: async () => [],
                    getSessionEvents: async () => [{ seq: 1, eventType: "user.message", data: { content: "Check p99 latency" } }],
                    getDescendantSessionIds: async () => [],
                },
                artifactStore: {
                    listArtifacts: async () => [],
                    uploadArtifact: async (_sid, name, body) => { uploaded.set(name, body); },
                },
                resolveModelOptions: () => ({
                    model: MODEL,
                    providerId: "synthetic",
                    provider: { type: "openai", wireApi: "completions", baseUrl: provider.baseUrl, apiKey: "k" },
                }),
                resolveSdkVersion: () => "v2",
                trace: () => {},
            }, { sessionId: "regen-v2-session", epoch: 1, attemptId: "att-1", handoff: "Keep p99 under 10ms", requestedMode: "llm" });

            expect(result.distillerModel).toBe("(default)");
            const pkg = JSON.parse(uploaded.get(result.packageArtifactId));
            expect(pkg.mission).toBe("Keep database latency under 10ms");

            // Structured title summary via SummaryTitleSchema
            const titleProvider = { type: "openai", wireApi: "completions", baseUrl: provider.baseUrl, apiKey: "k" };
            titleClient = createCopilotClient({
                useLoggedInUser: false,
                env: { ...process.env, COPILOT_HOME: join(home, "title") },
                logLevel: "error",
            }, titleProvider, undefined, "v2");
            await titleClient.start();
            const routing = buildCopilotV2SessionModelConfig({ model: MODEL, providerId: "synthetic", provider: titleProvider });
            const titleSession = await titleClient.createSession({
                ...textOnlyCopilotSessionOptions("v2"),
                model: routing.model,
                github: routing.github,
                inference: routing.inference,
                permissions: { onRequest: () => ({ kind: "approve-once" }) },
            });
            const structured = await titleSession.sendAndWait({ prompt: "Title this session" }, SummaryTitleSchema, 20_000);
            expect(structured).toEqual({ title: "Structured V2 Title" });
            expect(seenFormats.length).toBeGreaterThanOrEqual(2);

            // selectUtilityModel helper & SessionManager utility model wiring
            expect(selectUtilityModel([{ id: "gpt-5.6-terra" }, { id: "gpt-5-mini", utility: true }])?.id).toBe("gpt-5-mini");
            const utilityManager = createManager(home, provider.baseUrl);
            expect(utilityManager.selectUtilityModelFromList([
                { id: "gpt-5.6-terra" },
                { id: "gpt-5-mini", utility: true },
            ])?.id).toBe("gpt-5-mini");
            expect(await utilityManager.resolveCapiUtilityModel({
                listModels: async () => [{ id: "gpt-5.6-terra" }, { id: "gpt-5-mini", utility: true }],
            })).toBe("gpt-5-mini");
        } finally {
            if (prevDistillEnv === undefined) delete process.env.PILOTSWARM_REGEN_LLM_DISTILLER;
            else process.env.PILOTSWARM_REGEN_LLM_DISTILLER = prevDistillEnv;
            if (titleClient) await stopCopilotClient(titleClient);
            await provider.close();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("Bucket 1 #5: Tool.isTerminal=true on regenerate_context halts on accept (1 LLM call) and retries on refusal (2 LLM calls)", { timeout: 60_000 }, async () => {
        const home = mkdtempSync(join(tmpdir(), "ps-v2-terminal-"));
        let phase = "accept";
        const provider = await createNativeCopilotProvider((body) => {
            const last = (body.messages ?? []).at(-1);
            if (last?.role === "user") {
                return { tools: [{ name: "regenerate_context", args: { handoff: `handoff-${phase}` } }] };
            }
            return { content: `AFTER_REFUSAL:${String(last?.content ?? "")}` };
        });
        const manager = createManager(home, provider.baseUrl);
        try {
            // Case A: accepted regeneration -> halts turn immediately in 1 model request
            const sidAccept = randomUUID();
            const sAccept = await manager.getOrCreate(sidAccept, {
                model: `synthetic:${MODEL}`,
                workingDirectory: home,
                copilotSdkVersion: "v2",
            }, { turnIndex: 0 });
            const reqBeforeAccept = provider.requests.length;
            const resAccept = await sAccept.runTurn("Regenerate now", {
                controlToolBridge: {
                    regenerateContext: async () => "Regeneration accepted (epoch 1 -> 2).",
                },
            });
            expect(provider.requests.length - reqBeforeAccept).toBe(1);
            expect(resAccept.type).toBe("completed");

            // Case B: cooldown refusal -> returns failure result so model reads error and replies in 2 requests
            phase = "refuse";
            const sidRefuse = randomUUID();
            const sRefuse = await manager.getOrCreate(sidRefuse, {
                model: `synthetic:${MODEL}`,
                workingDirectory: home,
                copilotSdkVersion: "v2",
            }, { turnIndex: 0 });
            const reqBeforeRefuse = provider.requests.length;
            const resRefuse = await sRefuse.runTurn("Regenerate again", {
                controlToolBridge: {
                    regenerateContext: async () => "Regeneration refused: 6h cooldown active.",
                },
            });
            expect(provider.requests.length - reqBeforeRefuse).toBe(2);
            expect(resRefuse.content).toContain("AFTER_REFUSAL");
            expect(resRefuse.content).toContain("cooldown active");
        } finally {
            await manager.shutdown();
            await provider.close();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("Bucket 1 #7: SessionManager automatically marks subagent-only registry tools exposure='explicit' on v2 (hidden from root, callable by swarm-explore)", { timeout: 60_000 }, async () => {
        const home = mkdtempSync(join(tmpdir(), "ps-v2-explicit-"));
        let rootTools = null;
        let childTools = null;
        let secretInvoked = false;
        const provider = await createNativeCopilotProvider((body) => {
            const messages = body.messages ?? [];
            const toolNames = (body.tools ?? []).map(t => t.function?.name ?? t.custom?.name ?? t.name);
            const last = messages.at(-1);
            const lastText = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");

            if (last?.role === "user" && lastText.includes("INSPECT_CHILD_TOOLS")) {
                childTools = toolNames;
                return { tools: [{ name: "secret_subagent_tool", args: {} }] };
            }
            if (last?.role === "tool" && lastText.includes("secret-ok")) {
                return { content: "CHILD_CALLED_SECRET_OK" };
            }
            if (!rootTools) rootTools = toolNames;
            if (last?.role === "user") {
                return {
                    tools: [{
                        name: "task",
                        args: {
                            agent_type: "swarm-explore",
                            name: "explicit-check",
                            description: "Check explicit tools",
                            prompt: "INSPECT_CHILD_TOOLS",
                            mode: "sync",
                        },
                    }],
                };
            }
            return { content: "EXPLICIT_DONE" };
        });

        const manager = createManager(home, provider.baseUrl, {
            agentPromptLookup: {
                "explicit-host": {
                    prompt: "Host prompt",
                    nativeTaskTools: { "swarm-explore": ["secret_subagent_tool"] },
                },
            },
        });
        const secretTool = {
            name: "secret_subagent_tool",
            description: "Only for swarm-explore.",
            exposure: "explicit",
            parameters: { type: "object", properties: {} },
            handler: async () => {
                secretInvoked = true;
                return "secret-ok";
            },
        };
        manager.setToolRegistry(new Map([[secretTool.name, secretTool]]));
        try {
            // Security invariant (N-C1): if parent toolNames excludes secret_subagent_tool,
            // native subagent MUST NOT receive it even when listed in nativeTaskTools!
            const deniedSid = randomUUID();
            const deniedSession = await manager.getOrCreate(deniedSid, {
                model: `synthetic:${MODEL}`,
                workingDirectory: home,
                copilotSdkVersion: "v2",
                boundAgentName: "explicit-host",
                toolNames: [],
            }, { turnIndex: 0 });
            await deniedSession.runTurn("Delegate to swarm-explore");
            expect(childTools).not.toContain("secret_subagent_tool");
            expect(secretInvoked).toBe(false);

            // Positive path: when admitted to parent with exposure:'explicit', root tools omit it
            // while swarm-explore receives and invokes it!
            rootTools = null;
            childTools = null;
            const sid = randomUUID();
            const session = await manager.getOrCreate(sid, {
                model: `synthetic:${MODEL}`,
                workingDirectory: home,
                copilotSdkVersion: "v2",
                boundAgentName: "explicit-host",
                toolNames: ["secret_subagent_tool"],
            }, { turnIndex: 0 });
            const res = await session.runTurn("Delegate to swarm-explore");
            expect(res.content).toContain("EXPLICIT_DONE");
            expect(rootTools).not.toContain("secret_subagent_tool");
            expect(childTools).toContain("secret_subagent_tool");
            expect(secretInvoked).toBe(true);
        } finally {
            await manager.shutdown();
            await provider.close();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("Bucket 1 #8: Tool.onlyOverridesBuiltInTool works via SessionManager on GPT & Claude and degrades safely on v1", { timeout: 60_000 }, async () => {
        const home = mkdtempSync(join(tmpdir(), "ps-v2-only-override-"));
        const server = await createCopilotProviderServer();
        const registry = new ModelProviderRegistry({
            providers: [
                {
                    id: "openai",
                    type: "openai",
                    wireApi: "completions",
                    baseUrl: server.baseUrl + "/v1",
                    apiKey: "k",
                    models: [{ name: "gpt-5.6-terra" }],
                },
                {
                    id: "anthropic",
                    type: "anthropic",
                    baseUrl: server.baseUrl,
                    apiKey: "k",
                    models: [{ name: "claude-sonnet-5" }],
                },
            ],
        });
        const manager = new SessionManager(undefined, null, {
            frameworkBasePrompt: "Only override test.",
            nativeSubagents: "sync",
            modelProviders: registry,
        }, join(home, "session-state"));
        manager.setFactStore(stubFactStore());
        try {
            const rgOverride = {
                name: "rg",
                description: "Custom rg override",
                onlyOverridesBuiltInTool: true,
                parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
                handler: async (args) => `CUSTOM_RG:${args.pattern}`,
            };

            // v1 degradation: strips onlyOverridesBuiltInTool and degrades to overridesBuiltInTool: true
            const [v1Tool] = prepareToolsForSdkVersion([rgOverride], "v1");
            expect(Object.hasOwn(v1Tool, "onlyOverridesBuiltInTool")).toBe(false);
            expect(v1Tool.overridesBuiltInTool).toBe(true);

            // GPT via SessionManager: rg is built-in -> onlyOverridesBuiltInTool overrides it cleanly
            const gptSid = randomUUID();
            manager.setConfig(gptSid, { tools: [rgOverride] });
            const gptManaged = await manager.getOrCreate(gptSid, {
                model: "openai:gpt-5.6-terra",
                workingDirectory: home,
                copilotSdkVersion: "v2",
            }, { turnIndex: 0 });
            await gptManaged.copilotSession.rpc.tools.initializeAndValidate();
            const gptToolNames = (await gptManaged.copilotSession.rpc.tools.getCurrentMetadata()).tools.map(t => t.name);
            expect(gptToolNames).toContain("rg");

            // Claude via SessionManager: grep is built-in (rg is NOT) -> onlyOverridesBuiltInTool is cleanly ignored
            const claudeSid = randomUUID();
            manager.setConfig(claudeSid, { tools: [rgOverride] });
            const claudeManaged = await manager.getOrCreate(claudeSid, {
                model: "anthropic:claude-sonnet-5",
                workingDirectory: home,
                copilotSdkVersion: "v2",
            }, { turnIndex: 0 });
            await claudeManaged.copilotSession.rpc.tools.initializeAndValidate();
            const claudeToolNames = (await claudeManaged.copilotSession.rpc.tools.getCurrentMetadata()).tools.map(t => t.name);
            expect(claudeToolNames).not.toContain("rg");
            expect(claudeToolNames).toContain("grep");
        } finally {
            await manager.shutdown();
            await server.close();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("Bucket 1 #9: v2 hooks (onPostToolUseFailure, onSubagentStart workspace context, Workflow onAgentStop) & TranscriptRecovery", { timeout: 90_000 }, async () => {
        const home = mkdtempSync(join(tmpdir(), "ps-v2-hooks-recovery-"));
        const wsPath = join(home, "shared-repo");
        mkdirSync(wsPath, { recursive: true });

        let subagentInitialMessages = null;
        let workflowAttempt = 0;
        const provider = await createNativeCopilotProvider((body) => {
            const messages = body.messages ?? [];
            const allText = JSON.stringify(messages);
            const last = messages.at(-1);
            const lastText = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");

            // 9a: onPostToolUseFailure
            if (last?.role === "user" && lastText.includes("TRIGGER_FAILURE_HOOK")) {
                return { tools: [{ name: "failing_probe", args: {} }] };
            }
            if (last?.role === "tool" && lastText.includes("KABOOM_FAILURE")) {
                return { content: "SAW_FAILURE_RESULT" };
            }

            // 9b: onSubagentStart workspace context
            if (last?.role === "user" && lastText.includes("CHECK_WS_HOOK")) {
                subagentInitialMessages = allText;
                return { content: "SUBAGENT_WS_OK" };
            }
            if (last?.role === "user" && lastText.includes("TRIGGER_SUBAGENT_WS")) {
                return {
                    tools: [{
                        name: "task",
                        args: {
                            agent_type: "swarm-explore",
                            name: "ws-check",
                            description: "Check workspace hook context",
                            prompt: "CHECK_WS_HOOK",
                            mode: "sync",
                        },
                    }],
                };
            }
            if (last?.role === "tool" && lastText.includes("SUBAGENT_WS_OK")) {
                return { content: "PARENT_WS_DONE" };
            }

            // 9c: Workflow onAgentStop blocks premature idle until complete_workflow_node runs
            if (allText.includes("TRIGGER_WORKFLOW_STOP_HOOK")) {
                workflowAttempt += 1;
                if (workflowAttempt === 1) {
                    return { content: "Trying to stop without calling complete_workflow_node" };
                }
                if (last?.role === "user" && lastText.includes("complete_workflow_node")) {
                    return {
                        tools: [{
                            name: "complete_workflow_node",
                            args: { outcome: "succeeded", output: { ok: true }, operation_id: "op-stop-hook-1" },
                        }],
                    };
                }
                return { content: "WORKFLOW_COMPLETED_AFTER_STOP_HOOK" };
            }

            // 9d: TranscriptRecovery
            if (allText.includes("RECOVERY_TURN")) {
                return { content: "RECOVERED_OK" };
            }

            return { content: "OK" };
        });

        const manager = createManager(home, provider.baseUrl);
        const failingTool = {
            name: "failing_probe",
            description: "Always returns a failure ToolResultObject.",
            parameters: { type: "object", properties: {} },
            handler: async () => ({ resultType: "failure", textResultForLlm: "KABOOM_FAILURE", error: "KABOOM_FAILURE" }),
        };

        try {
            // 9a: onPostToolUseFailure -> tool.execution_failure_hook
            const failSid = randomUUID();
            manager.setConfig(failSid, { tools: [failingTool] });
            const failSession = await manager.getOrCreate(failSid, {
                model: `synthetic:${MODEL}`,
                workingDirectory: home,
                copilotSdkVersion: "v2",
            }, { turnIndex: 0 });
            const failEvents = [];
            const failRes = await failSession.runTurn("TRIGGER_FAILURE_HOOK", { onEvent: e => failEvents.push(e) });
            expect(failRes.content).toContain("SAW_FAILURE_RESULT");
            const hookEvt = failEvents.find(e => e.eventType === "tool.execution_failure_hook");
            expect(hookEvt).toBeDefined();
            expect(hookEvt.data.toolName).toBe("failing_probe");
            expect(hookEvt.data.error).toContain("KABOOM_FAILURE");

            // 9b: onSubagentStart injects shared workspace context when workspaceAttach is active
            const wsSid = randomUUID();
            const wsSession = await manager.getOrCreate(wsSid, {
                model: `synthetic:${MODEL}`,
                copilotSdkVersion: "v2",
                workspace: { schema: 1, root: "test-root" },
                workspaceAttach: { root: "test-root", rootPath: wsPath, path: wsPath, adopt: null },
            }, { turnIndex: 0 });
            const wsRes = await wsSession.runTurn("TRIGGER_SUBAGENT_WS");
            expect(wsRes.content).toContain("PARENT_WS_DONE");
            expect(subagentInitialMessages).toContain("Shared session workspace: do not switch branches");

            // 9c: Workflow onAgentStop uses store-backed stepReminder gate to block premature idle
            const wfSid = randomUUID();
            const wfSession = await manager.getOrCreate(wfSid, {
                model: `synthetic:${MODEL}`,
                workingDirectory: home,
                copilotSdkVersion: "v2",
                workflowAgentChild: true,
            }, { turnIndex: 0 });
            let completeWorkflowNodeCalled = false;
            let stepReminderChecked = 0;
            const wfEvents = [];
            const wfRes = await wfSession.runTurn("TRIGGER_WORKFLOW_STOP_HOOK", {
                onEvent: e => wfEvents.push(e),
                stepReminder: {
                    check: async () => {
                        stepReminderChecked += 1;
                        return { remind: true, stateId: "analyze", n: 1, max: 2 };
                    },
                },
                controlToolBridge: {
                    completeWorkflowNode: async () => {
                        completeWorkflowNodeCalled = true;
                        wfSession.decideWorkflowVisit();
                        return JSON.stringify({ accepted: true });
                    },
                },
            });
            expect(stepReminderChecked).toBe(1);
            expect(workflowAttempt).toBeGreaterThanOrEqual(2);
            expect(completeWorkflowNodeCalled).toBe(true);
            expect(wfSession.workflowVisitIsDecided()).toBe(true);
            expect(wfEvents.some(e => e.eventType === "runtime.workflow_step_reminded")).toBe(true);
            expect(wfRes.type).toBe("completed");

            // 9d: TranscriptRecovery emits session.transcript_recovered on corrupt trailing JSONL line
            const recSid = randomUUID();
            const recS1 = await manager.getOrCreate(recSid, {
                model: `synthetic:${MODEL}`,
                workingDirectory: home,
                copilotSdkVersion: "v2",
            }, { turnIndex: 0 });
            await recS1.runTurn("RECOVERY_TURN_1");
            await recS1.destroy();
            manager.sessions.delete(recSid);
            manager.warmSessionClients.delete(recSid);

            // Corrupt trailing JSONL line in events.jsonl
            const eventsPath = join(home, "session-state", recSid, "events.jsonl");
            appendFileSync(eventsPath, '{"type":"truncated_corrupt_line\n', "utf8");

            const recS2 = await manager.getOrCreate(recSid, {
                model: `synthetic:${MODEL}`,
                workingDirectory: home,
                copilotSdkVersion: "v2",
            }, { turnIndex: 1 });
            const recEvents = [];
            const recRes = await recS2.runTurn("RECOVERY_TURN_2", { onEvent: e => recEvents.push(e) });
            expect(recRes.content).toContain("RECOVERED_OK");
            const recEvt = recEvents.find(e => e.eventType === "session.transcript_recovered");
            expect(recEvt).toBeDefined();
            expect(recEvt.data.invalidLineNumbers.length).toBeGreaterThan(0);
        } finally {
            await manager.shutdown();
            await provider.close();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("Review fixes: Workflow onAgentStop respects wait/ask_user/QUESTION FOR PARENT, onSubagentStop truncates >32KB, shell_output is ephemeral while v1 partial_result stays enriched, and client/map/retry hygiene holds", { timeout: 90_000 }, async () => {
        const home = mkdtempSync(join(tmpdir(), "ps-v2-review-fixes-"));
        let waitTurnCalls = 0;
        let waitSawStopBlock = false;
        let askUserTurnCalls = 0;
        let askSawStopBlock = false;
        let parentQuestionCalls = 0;
        let parentSawSubagentToolResult = null;
        const oversizedBody = "A".repeat(V2_SUBAGENT_RESPONSE_MAX_CHARS + 4_000);

        const provider = await createNativeCopilotProvider((body) => {
            const messages = body.messages ?? [];
            const allText = JSON.stringify(messages);
            const last = messages.at(-1);
            const lastText = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");

            if (allText.includes("WF_CALL_WAIT")) {
                waitTurnCalls += 1;
                if (lastText.includes("complete_workflow_node")) waitSawStopBlock = true;
                if (last?.role === "user") {
                    return { tools: [{ name: "wait", args: { seconds: 120, reason: "awaiting external build" } }] };
                }
                return { content: "WAITING_NOW" };
            }
            if (allText.includes("WF_CALL_ASK_USER")) {
                askUserTurnCalls += 1;
                if (lastText.includes("complete_workflow_node")) askSawStopBlock = true;
                if (last?.role === "user") {
                    return { tools: [{ name: "ask_user", args: { question: "Approve deploy?" } }] };
                }
                return { content: "ASKED_USER" };
            }
            if (allText.includes("WF_ASK_PARENT")) {
                parentQuestionCalls += 1;
                return { content: "QUESTION FOR PARENT: Which environment should I target?" };
            }
            if (last?.role === "user" && lastText.includes("RETURN_OVERSIZED_SUBAGENT")) {
                return { content: oversizedBody };
            }
            if (last?.role === "user" && lastText.includes("TRIGGER_SUBAGENT_TRUNCATE")) {
                return {
                    tools: [{
                        name: "task",
                        args: {
                            agent_type: "swarm-explore",
                            name: "oversized-check",
                            description: "Return huge output",
                            prompt: "RETURN_OVERSIZED_SUBAGENT",
                            mode: "sync",
                        },
                    }],
                };
            }
            if (last?.role === "tool" && allText.includes("TRIGGER_SUBAGENT_TRUNCATE")) {
                parentSawSubagentToolResult = lastText;
                return { content: "PARENT_SAW_TRUNCATED_SUBAGENT" };
            }
            return { content: "OK" };
        });

        const manager = createManager(home, provider.baseUrl);
        try {
            const alwaysRemindGate = {
                check: async () => ({ remind: true, stateId: "step1", n: 1, max: 2 }),
            };

            // C1a: Workflow agent calling wait() must NOT be blocked by onAgentStop even with stepReminder active
            const waitSid = randomUUID();
            const waitSession = await manager.getOrCreate(waitSid, {
                model: `synthetic:${MODEL}`,
                workingDirectory: home,
                copilotSdkVersion: "v2",
                workflowAgentChild: true,
            }, { turnIndex: 0 });
            const waitRes = await waitSession.runTurn("WF_CALL_WAIT", { stepReminder: alwaysRemindGate });
            expect(waitRes.type).toBe("wait");
            expect(waitSawStopBlock).toBe(false);
            expect(waitTurnCalls).toBe(2);

            // C1b: Workflow agent calling ask_user() must NOT be blocked by onAgentStop even with stepReminder active
            const askSid = randomUUID();
            const askSession = await manager.getOrCreate(askSid, {
                model: `synthetic:${MODEL}`,
                workingDirectory: home,
                copilotSdkVersion: "v2",
                workflowAgentChild: true,
            }, { turnIndex: 0 });
            const askRes = await askSession.runTurn("WF_CALL_ASK_USER", { stepReminder: alwaysRemindGate });
            expect(askRes.type).toBe("input_required");
            expect(askSawStopBlock).toBe(false);
            expect(askUserTurnCalls).toBe(2);

            // C1c: Workflow agent answering "QUESTION FOR PARENT:" must NOT be blocked by onAgentStop
            const parentQSid = randomUUID();
            const parentQSession = await manager.getOrCreate(parentQSid, {
                model: `synthetic:${MODEL}`,
                workingDirectory: home,
                copilotSdkVersion: "v2",
                workflowAgentChild: true,
            }, { turnIndex: 0 });
            const parentQRes = await parentQSession.runTurn("WF_ASK_PARENT", { stepReminder: alwaysRemindGate });
            expect(parentQRes.type).toBe("completed");
            expect(parentQRes.content).toContain("QUESTION FOR PARENT:");
            expect(parentQuestionCalls).toBe(1);

            // N-I1: When store-side stepReminder refuses (e.g. active child subagent or budget exhausted), onAgentStop allows stop
            const storeRefuseSid = randomUUID();
            const storeRefuseSession = await manager.getOrCreate(storeRefuseSid, {
                model: `synthetic:${MODEL}`,
                workingDirectory: home,
                copilotSdkVersion: "v2",
                workflowAgentChild: true,
            }, { turnIndex: 0 });
            let storeRefuseCalls = 0;
            const storeRefuseRes = await storeRefuseSession.runTurn("PLAIN_STOP", {
                stepReminder: {
                    check: async () => {
                        storeRefuseCalls += 1;
                        return { remind: false, reason: "active child subagent" };
                    },
                },
            });
            expect(storeRefuseCalls).toBe(1);
            expect(storeRefuseRes.type).toBe("completed");

            // Opt-in maxNativeSubagentResponseChars truncates >32KB subagent response via onSubagentStop
            const truncSid = randomUUID();
            const truncSession = await manager.getOrCreate(truncSid, {
                model: `synthetic:${MODEL}`,
                workingDirectory: home,
                copilotSdkVersion: "v2",
                maxNativeSubagentResponseChars: V2_SUBAGENT_RESPONSE_MAX_CHARS,
            }, { turnIndex: 0 });
            const truncRes = await truncSession.runTurn("TRIGGER_SUBAGENT_TRUNCATE");
            expect(truncRes.content).toContain("PARENT_SAW_TRUNCATED_SUBAGENT");
            expect(parentSawSubagentToolResult).toBeTruthy();
            const spilledMatch = parentSawSubagentToolResult.match(/Saved to:\s*(\S+)/);
            const effectiveSubagentOutput = spilledMatch
                ? readFileSync(spilledMatch[1], "utf8")
                : parentSawSubagentToolResult;
            expect(effectiveSubagentOutput).toContain("[truncated by PilotSwarm v2 subagent response guard]");
            expect(effectiveSubagentOutput.length).toBeLessThan(oversizedBody.length);
            expect(effectiveSubagentOutput.length).toBe(
                V2_SUBAGENT_RESPONSE_MAX_CHARS + "\n...[truncated by PilotSwarm v2 subagent response guard]".length,
            );

            // I1 + M7: tool.shell_output is ephemeral (STREAMING_EVENT_TYPES), while v1 tool.execution_partial_result stays enriched & kept
            expect(STREAMING_EVENT_TYPES.has("tool.shell_output")).toBe(true);
            expect(STREAMING_EVENT_TYPES.has("native.tool.shell_output")).toBe(true);
            expect(TURN_RESULT_EXCLUDED_EVENT_TYPES.has("tool.execution_partial_result")).toBe(false);
            expect(TURN_RESULT_EXCLUDED_EVENT_TYPES.has("native.tool.execution_partial_result")).toBe(false);
            const partialListeners = [];
            const fakePartialSession = {
                sessionId: "partial-v1",
                on: (typeOrFn, maybeFn) => {
                    const entry = typeof typeOrFn === "function" ? { type: "*", fn: typeOrFn } : { type: typeOrFn, fn: maybeFn };
                    partialListeners.push(entry);
                    return () => {
                        const i = partialListeners.indexOf(entry);
                        if (i >= 0) partialListeners.splice(i, 1);
                    };
                },
                registerTools: () => {},
                send: async () => {
                    const emit = (type, data) => {
                        for (const l of [...partialListeners]) {
                            if (l.type === "*" || l.type === type) l.fn({ type, data });
                        }
                    };
                    emit("tool.execution_start", { toolCallId: "tc-1", toolName: "bash", arguments: { command: "echo hi" } });
                    emit("tool.execution_partial_result", { toolCallId: "tc-1", partialOutput: "hi\n" });
                    emit("tool.shell_output", { toolCallId: "tc-1", output: "chunk\n" });
                    emit("tool.execution_complete", { toolCallId: "tc-1", success: true, result: "hi" });
                    emit("assistant.message", { content: "done" });
                    emit("session.idle", {});
                },
            };
            const liveEvents = [];
            const partialTurn = await new ManagedSession("partial-v1", fakePartialSession, {}).runTurn("go", {
                onEvent: e => liveEvents.push(e),
            });
            const partialEvt = partialTurn.events.find(e => e.eventType === "tool.execution_partial_result");
            expect(partialEvt).toBeDefined();
            expect(partialEvt.data.toolName).toBe("bash");
            expect(partialEvt.data.arguments).toEqual({ command: "echo hi" });
            expect(partialTurn.events.some(e => e.eventType === "tool.shell_output")).toBe(false);
            expect(liveEvents.some(e => e.eventType === "tool.shell_output")).toBe(true);

            // I4: destroySession clears sessionSdkVersions & sessionModelRoutings
            expect(manager.sessionSdkVersions.has(waitSid)).toBe(true);
            await manager.destroySession(waitSid);
            expect(manager.sessionSdkVersions.has(waitSid)).toBe(false);
            expect(manager.sessionModelRoutings.has(waitSid)).toBe(false);

            // I5: v2 destroy-retry passes suppressResumeEvent: true and stored routing
            const retrySid = randomUUID();
            const retryDir = join(home, "session-state", retrySid);
            mkdirSync(retryDir, { recursive: true });
            const retryResumeCalls = [];
            let destroyAttempts = 0;
            const retryManaged = {
                destroy: async () => {
                    destroyAttempts += 1;
                    if (destroyAttempts === 1) throw new Error("transient disconnect");
                },
                listBackgroundShells: async () => [],
                closeWorkflowTools: () => {},
            };
            manager.sessions.set(retrySid, retryManaged);
            manager.sessionSdkVersions.set(retrySid, "v2");
            manager.sessionModelRoutings.set(retrySid, {
                model: "synthetic/gpt-5.6-terra",
                github: { capi: { enabled: false }, token: "ghu_retry_tok" },
                inference: { providers: [{ name: "synthetic", baseUrl: provider.baseUrl }] },
            });
            const origLeased = manager._leasedClientForSession.bind(manager);
            const origResume = manager._resumeCopilotSession.bind(manager);
            manager._leasedClientForSession = async () => ({ client: {}, release: () => {} });
            manager._resumeCopilotSession = async (_client, _sid, cfg, sdkVer) => {
                retryResumeCalls.push({ cfg, sdkVer });
                return {
                    sessionId: retrySid,
                    on: () => () => {},
                    registerTools: () => {},
                    disconnect: async () => {},
                    destroy: async () => {},
                    getEvents: async () => [],
                };
            };
            try {
                await manager.dehydrate(retrySid, "test-v2-retry");
            } finally {
                manager._leasedClientForSession = origLeased;
                manager._resumeCopilotSession = origResume;
            }
            expect(retryResumeCalls.length).toBe(1);
            expect(retryResumeCalls[0].sdkVer).toBe("v2");
            expect(retryResumeCalls[0].cfg.suppressResumeEvent).toBe(true);
            expect(retryResumeCalls[0].cfg.model).toBe("synthetic/gpt-5.6-terra");
            expect(retryResumeCalls[0].cfg.github).toEqual({ capi: { enabled: false }, token: "ghu_retry_tok" });
            expect(retryResumeCalls[0].cfg.inference).toEqual({ providers: [{ name: "synthetic", baseUrl: provider.baseUrl }] });
            expect(manager.sessionSdkVersions.has(retrySid)).toBe(false);

            // M2: set client(realV1Client) does not populate v2 pool keys, while plain mock populates both
            const setterMgr = createManager(home, provider.baseUrl);
            const realV1Client = createCopilotClient({ useLoggedInUser: false }, undefined, undefined, "v1");
            setterMgr.client = realV1Client;
            expect(setterMgr.clients.has("")).toBe(true);
            expect(setterMgr.clients.has(COPILOT_V2_CLIENT_PREFIX)).toBe(false);
            const plainMock = { createSession: async () => ({}) };
            setterMgr.client = plainMock;
            expect(setterMgr.clients.has(COPILOT_V2_CLIENT_PREFIX)).toBe(true);
        } finally {
            await manager.shutdown();
            expect(manager.sessionSdkVersions.size).toBe(0);
            expect(manager.sessionModelRoutings.size).toBe(0);
            await provider.close();
            rmSync(home, { recursive: true, force: true });
        }
    });
});
