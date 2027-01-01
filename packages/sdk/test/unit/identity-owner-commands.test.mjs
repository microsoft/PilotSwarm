/**
 * The owner of a private identity session can use every management action that sends a command to it: switch the model,
 * set or retry the workspace, regenerate. Each action checks access once at entry and again when the command is queued;
 * both checks must see the caller's access. Anyone else is refused and nothing is queued.
 *
 * Run: node --test test/unit/identity-owner-commands.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { PilotSwarmManagementClient } from "../../dist/management-client.js";
import { ModelProviderRegistry } from "../../dist/model-providers.js";
import { identityRegistryFor, useRunAsMeRegistry } from "../helpers/identity-registry.mjs";
import { NO_SANDBOX } from "../helpers/no-sandbox-catalog.mjs";

useRunAsMeRegistry(false, { interaction: "isolated", userFeatures: { canvasKv: false, canvasApps: false, facts: "off" } });

const ALICE = { provider: "test", subject: "alice" };
const BOB = { provider: "test", subject: "bob" };
const IDENTITIES = {
    mine: { mode: "user", ...ALICE, rootSessionId: "mine", identity: "user", binding: "owner-token-broker" },
    plain: { mode: "default", provider: null, subject: null, rootSessionId: "plain", identity: "default", binding: "ambient" },
};

function fixture() {
    const client = Object.create(PilotSwarmManagementClient.prototype);
    const queued = [];
    const row = (id) => (IDENTITIES[id] ? { sessionId: id, owner: ALICE, model: "shared:one", state: "running", status: "running", isSystem: false } : null);
    Object.assign(client, {
        _started: true,
        _modelProviders: new ModelProviderRegistry({ providers: [{ id: "kind", type: "openai", baseUrl: "http://127.0.0.1:9/v1", apiKey: "synthetic", models: ["one", "two"] }] }),
        _assertSessionNotDetached: async () => "null",
        _catalog: {
            ...NO_SANDBOX,
            getSessionIdentity: async (id) => IDENTITIES[id] ?? null,
            getSession: async (id) => row(id),
            updateSession: async () => {},
            providers: { lookupUserId: async () => 7, allCredentials: async () => [{ name: "shared", typeId: "kind", class: "shared", ownerUserId: null, secretRef: { kind: "apiKey", value: "synthetic" } }] },
        },
        _duroxideClient: {
            enqueueEvent: async (_instance, _queue, body) => { queued.push(JSON.parse(body).cmd); },
            getStatus: async () => ({ status: "Running" }),
        },
        getSession: async (id) => row(id),
        _workflowStoreOrNull: () => null,
        _assertOrchestrationVersionSupported: async () => {},
        _awaitCommandResponse: async () => null,
    });
    return { client, queued };
}

const ACTIONS = [
    ["set_model", (client, id, identityAccess) => client.setSessionModel(id, "shared:two", { identityAccess })],
    ["set_workspace", (client, id, identityAccess) => client.setSessionWorkspace(id, { expectedRevision: 0, workspace: null }, { identityAccess })],
    ["retry_workspace", (client, id, identityAccess) => client.retrySessionWorkspace(id, { identityAccess })],
    ["regenerate", (client, id, identityAccess) => client.regenerateSession(id, { identityAccess })],
];

for (const [cmd, run] of ACTIONS) {
    test(`${cmd}: the owner's private session accepts it, as an ordinary session does`, async (t) => {
        identityRegistryFor(t, true);
        for (const id of ["plain", "mine"]) {
            const { client, queued } = fixture();
            await run(client, id, { owner: ALICE });
            assert.deepEqual(queued, [cmd], id);
        }
    });

    test(`${cmd}: another user, or a call that names nobody, is refused and queues nothing`, async (t) => {
        identityRegistryFor(t, true);
        for (const access of [{ owner: BOB }, undefined, { sessionId: "plain" }]) {
            const { client, queued } = fixture();
            await assert.rejects(run(client, "mine", access), /only its owner can reach it/);
            assert.deepEqual(queued, []);
        }
    });
}
