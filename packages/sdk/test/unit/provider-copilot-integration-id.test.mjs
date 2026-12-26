/**
 * A github provider type may set `copilotIntegrationId`: the integration id
 * the Copilot runtime declares to the Copilot API for that type's sessions.
 * These tests cover the catalog check, the value on every resolve path, the
 * pool key (a session of such a type gets its own runtime process), the
 * environment the runtime is started with on SDK v1 and v2, the model-catalog
 * lookup behind getModelVisionInfo, and the regen LLM distiller.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelProviderRegistry } from "../../dist/model-providers.js";
import { buildRuntimeRegistry, loadProviderTypes, resolveProviderCredential } from "../../dist/provider-catalog.js";
import { SessionManager } from "../../dist/session-manager.js";
import { runRegenDistill } from "../../dist/regen-worker.js";

const ID = "example-cli";

const plainGithub = (over = {}) => ({ id: "copilot", type: "github", githubToken: "type-token", models: ["chat-model"], ...over });
const cliGithub = (over = {}) => ({
    id: "copilot-cli", type: "github", githubToken: "type-token", copilotIntegrationId: ID, models: ["early-model"], ...over,
});

const githubCredential = (typeId, over = {}) => ({
    name: `alice-${typeId}`, typeId, class: "personal", ownerUserId: 1,
    baseUrl: null, secretRef: { kind: "githubToken", value: "alice-token" }, ...over,
});

test("a github type's copilotIntegrationId reaches the resolved provider on every path", () => {
    const direct = new ModelProviderRegistry({ providers: [cliGithub(), plainGithub()] });
    assert.equal(direct.resolve("copilot-cli:early-model").copilotIntegrationId, ID);
    assert.equal("copilotIntegrationId" in direct.resolve("copilot:chat-model"), false, "a plain github type has none");

    const types = loadProviderTypes({ providers: [cliGithub({ githubToken: undefined }), plainGithub({ githubToken: undefined })] });
    const cli = githubCredential("copilot-cli");
    const plain = githubCredential("copilot");
    // A database provider of the type: the row has no id of its own.
    assert.equal(resolveProviderCredential(types, cli, "early-model").copilotIntegrationId, ID);
    assert.equal("copilotIntegrationId" in resolveProviderCredential(types, plain, "chat-model"), false);

    const runtime = buildRuntimeRegistry(types, [cli, plain]);
    assert.equal(runtime.resolve("alice-copilot-cli:early-model").copilotIntegrationId, ID);
    assert.equal(runtime.resolve("alice-copilot-cli:early-model").githubToken, "alice-token");
    assert.equal("copilotIntegrationId" in runtime.resolve("alice-copilot:chat-model"), false);
});

test("copilotIntegrationId is refused on a non-github type and for a malformed value", () => {
    const openai = { id: "chat", type: "openai", baseUrl: "https://example.invalid/v1", apiKey: "k", models: ["m"] };
    assert.throws(
        () => new ModelProviderRegistry({ providers: [{ ...openai, copilotIntegrationId: ID }] }),
        /Invalid copilotIntegrationId on provider "chat": only github providers may set it/,
    );
    for (const bad of ["", " leading-space", "has space", "-leading-dash", "a".repeat(65), 7, null, "line\nbreak"]) {
        assert.throws(
            () => new ModelProviderRegistry({ providers: [cliGithub({ copilotIntegrationId: bad })] }),
            /Invalid copilotIntegrationId on provider "copilot-cli"/,
            JSON.stringify(bad),
        );
    }
    for (const good of ["copilot-developer-cli", "vscode-chat", "a", "a.b_c-1", "a".repeat(64)]) {
        assert.doesNotThrow(() => new ModelProviderRegistry({ providers: [cliGithub({ copilotIntegrationId: good })] }), good);
    }
});

test("pool keys carry the integration id and parse back", () => {
    const manager = new SessionManager(undefined, null, {});
    const T = "copilot-cli";
    const cases = [
        { sdkVersion: "v1", byokOpenAi: false, token: "tok", copilotIntegrationId: ID, copilotIntegrationTypeId: T, workspaceRoot: "root-a" },
        { sdkVersion: "v1", byokOpenAi: false, token: "tok", copilotIntegrationId: ID, copilotIntegrationTypeId: T, workspaceRoot: undefined },
        { sdkVersion: "v1", byokOpenAi: false, token: "tok", copilotIntegrationId: ID, copilotIntegrationTypeId: undefined, workspaceRoot: "root-a" },
        { sdkVersion: "v1", byokOpenAi: false, token: "tok", copilotIntegrationId: undefined, copilotIntegrationTypeId: undefined, workspaceRoot: "root-a" },
        { sdkVersion: "v2", byokOpenAi: false, token: undefined, copilotIntegrationId: ID, copilotIntegrationTypeId: T, workspaceRoot: "root-a" },
        { sdkVersion: "v2", byokOpenAi: false, token: undefined, copilotIntegrationId: undefined, copilotIntegrationTypeId: undefined, workspaceRoot: undefined },
        { sdkVersion: "v1", byokOpenAi: true, token: "tok", copilotIntegrationId: undefined, copilotIntegrationTypeId: undefined, workspaceRoot: undefined },
    ];
    for (const parts of cases) {
        const key = manager._buildPoolKey(parts);
        assert.deepEqual(manager._parsePoolKey(key), parts, JSON.stringify(parts));
    }
    // Keys without an id are spelled exactly as before the field existed.
    assert.equal(manager._buildPoolKey({ sdkVersion: "v1", byokOpenAi: false, token: "tok" }), "tok");
    assert.equal(manager._buildPoolKey({ sdkVersion: "v2", byokOpenAi: false, token: "tok" }), "v2:");
    // A type id alone never adds a part: only a client with an integration id has one.
    assert.equal(manager._buildPoolKey({ sdkVersion: "v1", byokOpenAi: false, token: "tok", copilotIntegrationTypeId: T }), "tok");
    assert.equal(
        manager._buildPoolKey({ sdkVersion: "v1", byokOpenAi: false, token: "tok", workspaceRoot: "r" }),
        "tok\0workspace-root:r",
    );
});

function sessionFixture(t, registry) {
    const home = mkdtempSync(join(tmpdir(), "ps-integration-id-"));
    const clientArgs = [];
    const manager = new SessionManager(undefined, null, { modelProviders: registry }, home);
    manager.setFactStore({
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    });
    const handle = (config) => ({ disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }) } }, config });
    manager.ensureClient = async (...args) => {
        clientArgs.push(args);
        return {
            createSession: async (config) => handle(config),
            resumeSession: async (_id, config) => handle(config),
            deleteSession: async () => {},
        };
    };
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        rmSync(home, { recursive: true, force: true });
    });
    return { manager, clientArgs };
}

test("a session on the type gets its own pool key; another github session keeps the plain key", async (t) => {
    const registry = new ModelProviderRegistry({ providers: [cliGithub(), plainGithub()] });
    for (const sdkVersion of ["v1", "v2"]) {
        const h = sessionFixture(t, registry);
        await h.manager.getOrCreate(`cli-${sdkVersion}`, { model: "copilot-cli:early-model", copilotSdkVersion: sdkVersion }, { turnIndex: 0 });
        const cliArgs = h.clientArgs.at(-1);
        assert.equal(cliArgs[3], sdkVersion);
        assert.equal(cliArgs[4], ID, `${sdkVersion}: ensureClient gets the type's id`);
        assert.match(h.manager.sessionClientKeys.get(`cli-${sdkVersion}`), new RegExp(`\\0copilot-integration:${ID}\\0copilot-type:copilot-cli$`));

        await h.manager.getOrCreate(`plain-${sdkVersion}`, { model: "copilot:chat-model", copilotSdkVersion: sdkVersion }, { turnIndex: 0 });
        assert.equal(h.clientArgs.at(-1)[4], undefined, `${sdkVersion}: a plain github session gets no id`);
        assert.equal(h.manager.sessionClientKeys.get(`plain-${sdkVersion}`).includes("copilot-integration"), false);
        assert.notEqual(
            h.manager.sessionClientKeys.get(`cli-${sdkVersion}`),
            h.manager.sessionClientKeys.get(`plain-${sdkVersion}`),
            `${sdkVersion}: the two sessions never share a runtime process`,
        );
    }
});

test("ensureClient starts the runtime with GITHUB_COPILOT_INTEGRATION_ID only for a client with an id", async (t) => {
    const home = mkdtempSync(join(tmpdir(), "ps-integration-env-"));
    const manager = new SessionManager("worker-token", null, {}, home);
    t.after(async () => {
        await manager.shutdown();
        rmSync(home, { recursive: true, force: true });
    });
    const withId = await manager.ensureClient("tok", false, undefined, "v1", ID);
    const plain = await manager.ensureClient("tok", false, undefined, "v1");
    assert.notEqual(withId, plain, "same token, different id: two clients");
    assert.equal(withId.resolvedEnv.GITHUB_COPILOT_INTEGRATION_ID, ID);
    assert.equal(plain.resolvedEnv.GITHUB_COPILOT_INTEGRATION_ID, process.env.GITHUB_COPILOT_INTEGRATION_ID);
    assert.equal(await manager.ensureClient("tok", false, undefined, "v1", ID), withId, "the pool reuses it");
    // A BYOK client talks to its own endpoint, not the Copilot API: the id is dropped.
    const byok = await manager.ensureClient("tok", true, undefined, "v1", ID);
    assert.equal([...manager.clients.entries()].find(([, client]) => client === byok)[0].includes("copilot-integration"), false);
});

test("on SDK v2 the runtime also starts with the id, in its own process", async (t) => {
    const home = mkdtempSync(join(tmpdir(), "ps-integration-env-v2-"));
    const manager = new SessionManager("worker-token", null, {}, home);
    t.after(async () => {
        await manager.shutdown();
        rmSync(home, { recursive: true, force: true });
    });
    const withId = await manager.ensureClient("tok", false, undefined, "v2", ID);
    const plain = await manager.ensureClient("tok", false, undefined, "v2");
    assert.notEqual(withId, plain, "v2 sessions with and without an id never share a runtime process");
    assert.equal(withId.connectionConfig.env.GITHUB_COPILOT_INTEGRATION_ID, ID);
    assert.equal(plain.connectionConfig.env.GITHUB_COPILOT_INTEGRATION_ID, process.env.GITHUB_COPILOT_INTEGRATION_ID);
    assert.equal(await manager.ensureClient("other-user-token", false, undefined, "v2", ID), withId, "v2 keeps one process per id, not per token");
});

test("the model-catalog lookup behind getModelVisionInfo uses a client with the type's id", async (t) => {
    const registry = new ModelProviderRegistry({ providers: [cliGithub(), plainGithub()] });
    for (const sdkVersion of ["v1", "v2"]) {
        for (const [model, expected] of [["copilot-cli:early-model", ID], ["copilot:chat-model", undefined]]) {
            const h = sessionFixture(t, registry);
            const sessionId = `vision-${sdkVersion}-${model}`;
            h.manager.setConfig(sessionId, { model, copilotSdkVersion: sdkVersion });
            const keys = [];
            h.manager.ensureClientForKey = async (key) => {
                keys.push(key);
                return { listModels: async () => [] };
            };
            await h.manager.getModelVisionInfo(model, { sessionId });
            assert.equal(keys.length, 1, `${sdkVersion} ${model}: one cold client`);
            assert.equal(h.manager._parsePoolKey(keys[0]).copilotIntegrationId, expected, `${sdkVersion} ${model}`);
        }
    }
});

test("a started client with another integration id is never borrowed for a catalog lookup", () => {
    const manager = new SessionManager(undefined, null, {});
    const started = () => ({ listModels: async () => [] });
    for (const sdkVersion of ["v1", "v2"]) {
        const plainKey = manager._buildPoolKey({ sdkVersion, byokOpenAi: false, token: "tok", workspaceRoot: "root-a" });
        const idKey = manager._buildPoolKey({ sdkVersion, byokOpenAi: false, token: "tok", copilotIntegrationId: ID, workspaceRoot: "root-a" });
        manager.clients.clear();
        manager.clients.set(plainKey, started());
        const wantId = manager._buildPoolKey({ sdkVersion, byokOpenAi: false, token: "tok", copilotIntegrationId: ID, workspaceRoot: "root-b" });
        assert.equal(manager._findStartedClientForCredential(wantId, Date.now()), undefined, `${sdkVersion}: no id-less client for an id key`);

        manager.clients.clear();
        manager.clients.set(idKey, started());
        const wantPlain = manager._buildPoolKey({ sdkVersion, byokOpenAi: false, token: "tok", workspaceRoot: "root-b" });
        assert.equal(manager._findStartedClientForCredential(wantPlain, Date.now()), undefined, `${sdkVersion}: no id client for a plain key`);
        assert.equal(manager._findStartedClientForCredential(wantId, Date.now())?.key, idKey, `${sdkVersion}: the same id is borrowed`);
    }
    manager.clients.clear();
});

test("resolveModelSessionOptions carries the type's id for the regen distiller", () => {
    const registry = new ModelProviderRegistry({ providers: [cliGithub(), plainGithub()] });
    const manager = new SessionManager(undefined, null, { modelProviders: registry });
    assert.equal(manager.resolveModelSessionOptions("copilot-cli:early-model").copilotIntegrationId, ID);
    assert.equal("copilotIntegrationId" in manager.resolveModelSessionOptions("copilot:chat-model"), false);
});

test("the regen LLM distiller starts its runtime with the id only when the model's type has one", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ps-integration-regen-"));
    const fakeCli = join(dir, "fake-cli.js");
    const out = join(dir, "env.jsonl");
    // A stand-in runtime: it records the id it was started with, then exits.
    writeFileSync(fakeCli, [
        "#!/usr/bin/env node",
        "require('node:fs').appendFileSync(process.env.PS_FAKE_CLI_OUT, JSON.stringify(process.env.GITHUB_COPILOT_INTEGRATION_ID ?? null) + '\\n');",
        "process.exit(1);",
    ].join("\n"));
    chmodSync(fakeCli, 0o755);
    const saved = {};
    const env = { PILOTSWARM_REGEN_LLM_DISTILLER: "1", PS_FAKE_CLI_OUT: out, COPILOT_CLI_PATH_V1: fakeCli, COPILOT_CLI_PATH_V2: fakeCli };
    for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
    t.after(() => {
        for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
        rmSync(dir, { recursive: true, force: true });
    });
    const run = (sdkVersion, resolved, attemptId) => runRegenDistill({
        catalog: {
            getSessionEventsBefore: async () => [],
            getSessionEvents: async () => [{ seq: 1, eventType: "user.message", data: { content: "hello" } }],
            getDescendantSessionIds: async () => [],
        },
        artifactStore: { listArtifacts: async () => [], uploadArtifact: async () => {} },
        resolveModelOptions: () => resolved,
        resolveSdkVersion: () => sdkVersion,
        trace: () => {},
    }, { sessionId: "regen-session", epoch: 1, attemptId, handoff: "keep going", requestedMode: "llm" });

    for (const sdkVersion of ["v1", "v2"]) {
        await run(sdkVersion, { model: "early-model", providerId: "copilot-cli", gitHubToken: "tok", copilotIntegrationId: ID }, `with-${sdkVersion}`);
        await run(sdkVersion, { model: "chat-model", providerId: "copilot", gitHubToken: "tok" }, `plain-${sdkVersion}`);
    }
    const seen = readFileSync(out, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const inherited = process.env.GITHUB_COPILOT_INTEGRATION_ID ?? null;
    assert.deepEqual(seen, [ID, inherited, ID, inherited]);
});

test("two types with the same integration id never share a runtime; instances of one type do", async (t) => {
    const types = loadProviderTypes({ providers: [
        cliGithub({ githubToken: undefined }),
        cliGithub({ id: "copilot-cli-b", githubToken: undefined }),
    ] });
    const alice = githubCredential("copilot-cli");
    const bob = githubCredential("copilot-cli", { name: "bob-copilot-cli", secretRef: { kind: "githubToken", value: "bob-token" } });
    const aliceB = githubCredential("copilot-cli-b");
    const registry = buildRuntimeRegistry(types, [alice, bob, aliceB]);
    assert.equal(registry.resolve("alice-copilot-cli:early-model").copilotIntegrationTypeId, "copilot-cli");
    assert.equal(registry.resolve("bob-copilot-cli:early-model").copilotIntegrationTypeId, "copilot-cli");
    assert.equal(registry.resolve("alice-copilot-cli-b:early-model").copilotIntegrationTypeId, "copilot-cli-b");
    assert.equal(resolveProviderCredential(types, aliceB, "early-model").copilotIntegrationTypeId, "copilot-cli-b");

    for (const sdkVersion of ["v1", "v2"]) {
        const h = sessionFixture(t, registry);
        const open = async (sessionId, model) => {
            await h.manager.getOrCreate(sessionId, { model, copilotSdkVersion: sdkVersion }, { turnIndex: 0 });
            return { key: h.manager.sessionClientKeys.get(sessionId), args: h.clientArgs.at(-1) };
        };
        const a = await open(`a-${sdkVersion}`, "alice-copilot-cli:early-model");
        const b = await open(`b-${sdkVersion}`, "alice-copilot-cli-b:early-model");
        const bobA = await open(`bob-${sdkVersion}`, "bob-copilot-cli:early-model");
        assert.deepEqual([a.args[4], a.args[5]], [ID, "copilot-cli"], `${sdkVersion}: ensureClient gets the id and its type`);
        assert.deepEqual([b.args[4], b.args[5]], [ID, "copilot-cli-b"]);
        assert.notEqual(a.key, b.key, `${sdkVersion}: same id and token, other type: two runtimes`);
        // v1 keys also carry the session's token; v2 keys do not, so every
        // instance of one type shares that type's runtime.
        if (sdkVersion === "v2") assert.equal(bobA.key, a.key, "v2: instances of one type share its runtime");
    }

    const home = mkdtempSync(join(tmpdir(), "ps-integration-type-"));
    const manager = new SessionManager("worker-token", null, {}, home);
    t.after(async () => {
        await manager.shutdown();
        rmSync(home, { recursive: true, force: true });
    });
    for (const sdkVersion of ["v1", "v2"]) {
        const first = await manager.ensureClient("tok", false, undefined, sdkVersion, ID, "copilot-cli");
        const second = await manager.ensureClient("tok", false, undefined, sdkVersion, ID, "copilot-cli-b");
        assert.notEqual(first, second, `${sdkVersion}: ensureClient keeps types apart`);
        assert.equal(await manager.ensureClient("tok", false, undefined, sdkVersion, ID, "copilot-cli"), first);
    }
});

test("a started client of another type with the same id is never borrowed, across workspace roots", () => {
    const manager = new SessionManager(undefined, null, {});
    const started = () => ({ listModels: async () => [] });
    const key = (sdkVersion, type, root) => manager._buildPoolKey({
        sdkVersion, byokOpenAi: false, token: "tok", copilotIntegrationId: ID, copilotIntegrationTypeId: type, workspaceRoot: root,
    });
    for (const sdkVersion of ["v1", "v2"]) {
        manager.clients.clear();
        manager.clients.set(key(sdkVersion, "copilot-cli", "root-a"), started());
        assert.equal(manager._findStartedClientForCredential(key(sdkVersion, "copilot-cli-b", "root-b"), Date.now()), undefined,
            `${sdkVersion}: another type's runtime is not borrowed`);
        assert.equal(manager._findStartedClientForCredential(key(sdkVersion, "copilot-cli", "root-b"), Date.now())?.key,
            key(sdkVersion, "copilot-cli", "root-a"), `${sdkVersion}: the same type's runtime is borrowed`);
    }
    manager.clients.clear();
});

test("a cold vision lookup rebinds a session's recorded key to its type's current integration id", async (t) => {
    const withoutId = new ModelProviderRegistry({ providers: [plainGithub({ models: ["early-model"] })] });
    const withId = new ModelProviderRegistry({ providers: [plainGithub({ models: ["early-model"], copilotIntegrationId: ID })] });
    const visionCatalog = [{ id: "early-model", capabilities: { supports: { vision: true } } }];
    for (const sdkVersion of ["v1", "v2"]) {
        for (const [from, to, label] of [[withoutId, withId, "id added"], [withId, withoutId, "id removed"]]) {
            const h = sessionFixture(t, from);
            const sessionId = `rebind-${sdkVersion}-${label}`;
            await h.manager.getOrCreate(sessionId, { model: "copilot:early-model", copilotSdkVersion: sdkVersion }, { turnIndex: 0 });
            const recorded = h.manager._parsePoolKey(h.manager.sessionClientKeys.get(sessionId));
            await h.manager.dropWarmSession(sessionId);
            h.manager.setModelProviders(to);

            // The runtime with the type's current id lists the model; the other one does not.
            const wantsId = to === withId;
            const fake = (models) => ({ listModels: async () => models, rpc: { models: { list: async () => ({ models }) } } });
            const plainKey = h.manager._buildPoolKey({ ...recorded, copilotIntegrationId: undefined, copilotIntegrationTypeId: undefined });
            const idKey = h.manager._buildPoolKey({ ...recorded, copilotIntegrationId: ID, copilotIntegrationTypeId: "copilot" });
            h.manager.clients.set(plainKey, fake(wantsId ? [] : visionCatalog));
            h.manager.clients.set(idKey, fake(wantsId ? visionCatalog : []));
            const info = await h.manager.getModelVisionInfo("copilot:early-model", { sessionId });
            assert.equal(info.known, true, `${sdkVersion} ${label}: read through the runtime with the current id`);
            assert.equal(info.vision, true, `${sdkVersion} ${label}`);
            h.manager.clients.delete(plainKey);
            h.manager.clients.delete(idKey);
        }
    }
});

test("a cold vision lookup after a model switch rebuilds the key from the new provider's transport and token", async (t) => {
    const byok = { id: "chat", type: "openai", baseUrl: "https://example.invalid/v1", apiKey: "k", models: ["byok-model"] };
    const registry = new ModelProviderRegistry({ providers: [
        byok,
        plainGithub({ models: ["early-model"] }),
        cliGithub({ githubToken: "cli-token" }),
    ] });
    const visionCatalog = [{ id: "early-model", capabilities: { supports: { vision: true } } }];
    const fake = (models) => ({ listModels: async () => models, rpc: { models: { list: async () => ({ models }) } } });
    const cases = [
        // From a BYOK model to the configured github type, on both SDKs.
        ...["v1", "v2"].map((sdkVersion) => ({ sdkVersion, label: "byok", recorded: { byokOpenAi: true, token: "type-token" } })),
        // From a plain github type with one token to the configured type with another (v1 keys carry the token).
        { sdkVersion: "v1", label: "token", recorded: { byokOpenAi: false, token: "type-token" } },
    ];
    for (const { sdkVersion, label, recorded } of cases) {
        const h = sessionFixture(t, registry);
        const sessionId = `switch-${sdkVersion}-${label}`;
        h.manager.setConfig(sessionId, { model: "copilot-cli:early-model", copilotSdkVersion: sdkVersion });
        const oldKey = h.manager._buildPoolKey({ sdkVersion, ...recorded });
        h.manager.sessionClientKeys.set(sessionId, oldKey);
        const stale = [
            oldKey,
            h.manager._buildPoolKey({ sdkVersion, ...recorded, copilotIntegrationId: ID, copilotIntegrationTypeId: "copilot-cli" }),
        ];
        const want = h.manager._buildPoolKey({
            sdkVersion, byokOpenAi: false, token: "cli-token", copilotIntegrationId: ID, copilotIntegrationTypeId: "copilot-cli",
        });
        assert.equal(stale.includes(want), false);
        for (const key of stale) h.manager.clients.set(key, fake([]));
        h.manager.clients.set(want, fake(visionCatalog));
        const info = await h.manager.getModelVisionInfo("copilot-cli:early-model", { sessionId });
        assert.equal(info.known, true, `${sdkVersion} ${label}: read through the configured type's runtime`);
        assert.equal(info.vision, true, `${sdkVersion} ${label}`);
        for (const key of [...stale, want]) h.manager.clients.delete(key);
    }
});
