/**
 * A github provider type may set `copilotIntegrationId`: the integration id
 * the Copilot runtime declares to the Copilot API for that type's sessions.
 * These tests cover the catalog check, the value on every resolve path, the
 * pool key (a session of such a type gets its own runtime process), and the
 * environment the runtime is started with.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelProviderRegistry } from "../../dist/model-providers.js";
import { buildRuntimeRegistry, loadProviderTypes, resolveProviderCredential } from "../../dist/provider-catalog.js";
import { SessionManager } from "../../dist/session-manager.js";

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
    const cases = [
        { sdkVersion: "v1", byokOpenAi: false, token: "tok", copilotIntegrationId: ID, workspaceRoot: "root-a" },
        { sdkVersion: "v1", byokOpenAi: false, token: "tok", copilotIntegrationId: ID, workspaceRoot: undefined },
        { sdkVersion: "v1", byokOpenAi: false, token: "tok", copilotIntegrationId: undefined, workspaceRoot: "root-a" },
        { sdkVersion: "v2", byokOpenAi: false, token: undefined, copilotIntegrationId: ID, workspaceRoot: "root-a" },
        { sdkVersion: "v2", byokOpenAi: false, token: undefined, copilotIntegrationId: undefined, workspaceRoot: undefined },
        { sdkVersion: "v1", byokOpenAi: true, token: "tok", copilotIntegrationId: undefined, workspaceRoot: undefined },
    ];
    for (const parts of cases) {
        const key = manager._buildPoolKey(parts);
        assert.deepEqual(manager._parsePoolKey(key), parts, JSON.stringify(parts));
    }
    // Keys without an id are spelled exactly as before the field existed.
    assert.equal(manager._buildPoolKey({ sdkVersion: "v1", byokOpenAi: false, token: "tok" }), "tok");
    assert.equal(manager._buildPoolKey({ sdkVersion: "v2", byokOpenAi: false, token: "tok" }), "v2:");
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
        assert.match(h.manager.sessionClientKeys.get(`cli-${sdkVersion}`), new RegExp(`\\0copilot-integration:${ID}$`));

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
