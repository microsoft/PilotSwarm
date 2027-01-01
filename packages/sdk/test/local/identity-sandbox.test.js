/**
 * Identities and tool sandboxes, on a real PostgreSQL with a real client and a fake provider.
 *
 * A sandbox runs with the identity its provider gives it, never as the session's owner. So an owner-bound session has
 * none: an explicit choice is refused, a default does not apply, and the database refuses such a binding from any other
 * writer. A session on a shareable identity keeps its sandbox when the deployment registers an owner-bound identity too.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../helpers/tools-sandbox-on.js";
import { createTestEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { PilotSwarmClient } from "../../src/index.ts";
import {
    ambientProvider, declareNoInteractionPolicy, ownerTokenBrokerProvider, registerIdentity, resetIdentityRegistryForTests,
    sealIdentityRegistry,
} from "../../src/identity-registry.ts";

const TIMEOUT = 120_000;
const DEDICATED = { kind: "dedicated", profileId: "p-ident" };
const REFUSED = { code: "IDENTITY_SANDBOX_NOT_SUPPORTED", status: 400 };
const ALICE = { provider: "entra", subject: `alice-${randomUUID().slice(0, 8)}`, displayName: "Alice" };

const provider = {
    id: "identity-sandbox-provider",
    listProfiles: async () => [{
        profileId: "p-ident", revision: "r1", label: "Node 24", accessSummary: "Your folders", modes: ["dedicated", "shared"],
        available: true, programs: ["node"], supportsBackground: true,
    }],
    acquire: async () => { throw new Error("no compute in this test"); },
    releaseSession: async () => {}, stop: async () => {}, release: async () => {},
};
const workspaceOf = (sandboxId) => ({
    workspaceRef: `ws:ref:${sandboxId}`, revision: "ws-1",
    folders: [{ name: "work", sourceRef: `src:${sandboxId}`, checkoutRef: `chk:${sandboxId}`, readOnly: false, required: true }],
    workingDirectory: { folder: "work", relativePath: "" },
});
const workspaceProvider = {
    ensureAttached: async () => ({ ok: true, path: "/unused", revision: 1 }),
    defaultFolders: async () => ({ home: { name: "home", root: "home", folder: "users/person" } }),
    describeForSandbox: async ({ target }) => ({ ok: true, workspace: workspaceOf(target.sandboxId) }),
    retainForSandbox: async ({ sandboxId }) => ({ ok: true, workspaceRef: `ws:ref:${sandboxId}`, workspace: workspaceOf(sandboxId) }),
    releaseSandbox: async () => ({ ok: true }),
};

describe("identities and tool sandboxes", () => {
    let env, tmp, catalog, client;
    const kindOf = async (id) => (await catalog.requireSessionSandboxBinding(id)).kind;

    beforeAll(async () => {
        resetIdentityRegistryForTests();
        registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
        registerIdentity({ id: "mine", label: "Mine", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private", canBind: () => true } });
        declareNoInteractionPolicy();
        sealIdentityRegistry({ env: {} });
        env = createTestEnv("ident-sandbox");
        catalog = await createCatalog(env);
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-ident-sandbox-"));
        const modelProvidersPath = path.join(tmp, "model-providers.json");
        fs.writeFileSync(modelProvidersPath, JSON.stringify({
            providers: [{ id: "ident-type", type: "openai", baseUrl: "https://fixture.invalid/v1", models: [{ name: "m1" }] }],
        }));
        await catalog.providers.createProvider({ name: "ident", typeId: "ident-type", class: "shared", secretRef: { apiKey: "fixture-key" } }, null, true);
        await catalog.providers.setClusterDefault({ provider: "ident", model: "ident:m1", reasoning: null, context: null }, true);
        await catalog.setToolsSandboxDefault({ scope: "deployment", selection: DEDICATED });
        client = new PilotSwarmClient({
            modelProvidersPath, store: env.store, cmsSchema: env.cmsSchema, duroxideSchema: env.duroxideSchema, factsSchema: env.factsSchema,
            toolsSandboxProviders: [provider], workspaceProvider,
        });
        await client.start();
    }, TIMEOUT);
    afterAll(async () => {
        await client?.stop();
        await catalog?.close();
        await env?.cleanup();
        if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
        resetIdentityRegistryForTests();
    });

    it("a session on the shareable identity gets the default sandbox, and an explicit one", { timeout: TIMEOUT }, async () => {
        const byDefault = await client.createSession({ owner: ALICE, identity: "default" });
        expect(await kindOf(byDefault.sessionId)).toBe("dedicated");
        const explicit = await client.createSession({ owner: ALICE, identity: "default", toolsSandbox: DEDICATED });
        expect(await kindOf(explicit.sessionId)).toBe("dedicated");
    });

    it("an owner-bound session ignores the default, and its child too", { timeout: TIMEOUT }, async () => {
        const root = await client.createSession({ owner: ALICE, identity: "mine" });
        expect(await kindOf(root.sessionId)).toBe("null");
        const child = await client.createSession({ owner: ALICE, parentSessionId: root.sessionId, identityAccess: { sessionId: root.sessionId } });
        expect((await catalog.getSessionIdentity(child.sessionId)).identity).toBe("mine");
        expect(await kindOf(child.sessionId)).toBe("null");
    });

    it("an explicit sandbox for an owner-bound session is refused, and no session remains; the Worker is accepted", { timeout: TIMEOUT }, async () => {
        const sessionId = randomUUID();
        await expect(client.createSession({ sessionId, owner: ALICE, identity: "mine", toolsSandbox: DEDICATED })).rejects.toMatchObject(REFUSED);
        expect(await catalog.getSession(sessionId)).toBeNull();
        const worker = await client.createSession({ owner: ALICE, identity: "mine", toolsSandbox: { kind: "null" } });
        expect(await kindOf(worker.sessionId)).toBe("null");
    });

    it("the database refuses the binding from a writer that skips the checks", { timeout: TIMEOUT }, async () => {
        const S = `"${env.cmsSchema}"`;
        const mine = await client.createSession({ owner: ALICE, identity: "mine" });
        const boxed = await client.createSession({ owner: ALICE, identity: "default" });
        const copy = `UPDATE ${S}.session_sandbox_bindings t SET kind = s.kind, sandbox_id = s.sandbox_id
            FROM ${S}.session_sandbox_bindings s WHERE t.session_id = $1 AND s.session_id = $2`;
        await expect(catalog.pool.query(copy, [mine.sessionId, boxed.sessionId])).rejects.toThrow(/cannot use a tool sandbox/);
        expect(await kindOf(mine.sessionId)).toBe("null");
    });
});
