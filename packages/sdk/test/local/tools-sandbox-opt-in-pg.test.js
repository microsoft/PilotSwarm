/**
 * "Tool sandboxes" (feature flag sessions.tools_sandbox) is off until a person turns it on.
 * Real PostgreSQL, real client and management service, a fake provider. One test per rule:
 * docs/sandboxes/user-guide.md, "Turn tool sandboxes on".
 */
import "../helpers/prepared-stores.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTestEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import {
    CatalogToolsSandboxManagementStore,
    PilotSwarmClient,
    ToolsSandboxManagementService,
    ToolsSandboxProviderRegistry,
} from "../../src/index.ts";
import { FEATURE_FLAGS, resolveFeatureDefinition } from "../../src/feature-flags.ts";
import { toolsSandboxFlagMigration } from "../../src/migrations/tools-sandbox-flag-0123.ts";

const FLAG = "sessions.tools_sandbox";
const TIMEOUT = 120_000;

const PROFILE = {
    profileId: "p-opt", revision: "r1", label: "Node 24", accessSummary: "Your folders",
    modes: ["dedicated", "shared"], available: true, programs: ["node"], supportsBackground: true,
};
const DEDICATED = { kind: "dedicated", profileId: "p-opt" };
const WORKER = { kind: "null" };
const OFF = {
    code: "FEATURE_DISABLED",
    retryable: false,
    message: 'Tool sandboxes are off for you. Turn on "Tool sandboxes" in Settings, Feature flags.',
};
const UNREADABLE = { code: "SANDBOX_BUSY", retryable: true };

/** The refusal of `promise` as an object. An assertion fails when there is none. */
async function refusal(promise) {
    const error = await promise.then(() => null, (reason) => reason);
    expect(error, "expected a refusal").not.toBeNull();
    return error;
}

describe("tool sandboxes are off until a person turns them on", () => {
    let env, tmp, catalog, client, service, schema, registry, freshClusterRow;
    let providerCalls = 0;
    let person;

    const provider = {
        id: "opt-in-provider",
        async listProfiles() { providerCalls += 1; return [PROFILE]; },
        async acquire() { throw new Error("no compute in this test"); },
        async releaseSession() {}, async stop() {}, async release() {},
    };
    const workspaceProvider = {
        async ensureAttached() { return { ok: true, path: "/unused", revision: 1 }; },
        async defaultFolders() { return { home: { name: "home", root: "home", folder: "users/person" } }; },
        async describeForSandbox({ target }) { return { ok: true, workspace: workspaceOf(target.sandboxId) }; },
        async retainForSandbox({ sandboxId }) {
            return { ok: true, workspaceRef: `ws:ref:${sandboxId}`, workspace: workspaceOf(sandboxId) };
        },
        async releaseSandbox() { return { ok: true }; },
    };
    const workspaceOf = (sandboxId) => ({
        workspaceRef: `ws:ref:${sandboxId}`, revision: "ws-1",
        folders: [{ name: "work", sourceRef: `src:${sandboxId}`, checkoutRef: `chk:${sandboxId}`, readOnly: false, required: true }],
        workingDirectory: { folder: "work", relativePath: "" },
    });

    const caller = (owner, isAdmin = false) => ({ ...owner, isAdmin, adminScope: "unrestricted", roles: [isAdmin ? "admin" : "user"] });
    /** Set (true or false) or remove (null) a setting through the store that the portal uses. */
    async function setFlag(enabled, { owner = null, allowUserOverride = true } = {}) {
        const viewer = { principal: owner ?? { provider: "entra", subject: "operator" }, isAdmin: true };
        const scope = owner ? "user" : "cluster";
        if (owner) await catalog.pool.query(`SELECT ${schema}.cms_register_user($1, $2, NULL, NULL)`, [owner.provider, owner.subject]);
        const { flags } = await catalog.features.read(viewer, scope);
        const expectedRevision = flags.find((flag) => flag.featureKey === FLAG).revision;
        await catalog.features.mutate(viewer, scope, {
            featureKey: FLAG, expectedRevision, requestId: randomUUID(),
            ...(enabled === null ? {} : { enabled, ...(owner ? {} : { allowUserOverride }) }),
        }, enabled === null);
    }
    /** A session without an owner can have a sandbox, but no folders in it: the deployment has no folders during `run`. */
    async function withoutFolders(run) {
        client.config.workspaceProvider = undefined;
        try { return await run(); } finally { client.config.workspaceProvider = workspaceProvider; }
    }
    async function kindOf(sessionId) {
        return (await catalog.requireSessionSandboxBinding(sessionId)).kind;
    }
    async function withoutDefinition(run) {
        await catalog.pool.query(`ALTER TABLE ${schema}.feature_flags RENAME COLUMN feature_key TO feature_key_away`);
        await catalog.pool.query(`ALTER TABLE ${schema}.feature_flags ADD COLUMN feature_key TEXT`);
        try { return await run(); } finally {
            await catalog.pool.query(`ALTER TABLE ${schema}.feature_flags DROP COLUMN feature_key`);
            await catalog.pool.query(`ALTER TABLE ${schema}.feature_flags RENAME COLUMN feature_key_away TO feature_key`);
        }
    }

    beforeAll(async () => {
        env = createTestEnv("tsbx-opt-in");
        await env.ready();
        catalog = await createCatalog(env);
        freshClusterRow = (await catalog.features.snapshot([FLAG])).settings.find((one) => one.scope === "cluster");
        schema = `"${env.cmsSchema}"`;
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-opt-in-"));
        const modelProvidersPath = path.join(tmp, "model-providers.json");
        fs.writeFileSync(modelProvidersPath, JSON.stringify({
            providers: [{ id: "opt-in-type", type: "openai", baseUrl: "https://fixture.invalid/v1", models: [{ name: "m1" }] }],
        }));
        await catalog.providers.createProvider({ name: "opt-in", typeId: "opt-in-type", class: "shared", secretRef: { apiKey: "fixture-key" } }, null, true);
        await catalog.providers.setClusterDefault({ provider: "opt-in", model: "opt-in:m1", reasoning: null, context: null }, true);
        client = new PilotSwarmClient({
            modelProvidersPath, store: env.store, cmsSchema: env.cmsSchema, duroxideSchema: env.duroxideSchema, factsSchema: env.factsSchema,
            toolsSandboxProviders: [provider], workspaceProvider,
        });
        await client.start();
        registry = new ToolsSandboxProviderRegistry();
        registry.register(provider);
        registry.freeze();
        service = new ToolsSandboxManagementService({
            store: new CatalogToolsSandboxManagementStore(catalog), providerRegistry: registry, workspaceProvider,
        });
    }, TIMEOUT);
    afterAll(async () => {
        await client?.stop();
        await catalog?.close();
        await env?.cleanup();
        if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    });
    beforeEach(async () => {
        person = { provider: "entra", subject: `person-${randomUUID().slice(0, 8)}`, displayName: "Alice" };
        await catalog.pool.query(`DELETE FROM ${schema}.tools_sandbox_defaults`);
        await setFlag(false);
        providerCalls = 0;
    });

    it("the migration publishes the flag: off, personal setting allowed, and a repeated run keeps settings", { timeout: TIMEOUT }, async () => {
        const { definitions } = await catalog.features.snapshot([FLAG]);
        const { revision, ...definition } = definitions[0];
        expect(definition).toEqual({ featureKey: FLAG, ...FEATURE_FLAGS[FLAG] });
        expect(definition).toMatchObject({ defaultEnabled: false, defaultAllowUserOverride: true, requiredCapability: null });

        expect(freshClusterRow, "the cluster setting as the migration left it").toMatchObject({ enabled: false, allowUserOverride: true });

        await setFlag(true);
        await catalog.pool.query(`BEGIN; ${toolsSandboxFlagMigration(env.cmsSchema)}; COMMIT`);
        const { settings } = await catalog.features.snapshot([FLAG]);
        expect(settings.find((one) => one.scope === "cluster").enabled).toBe(true);
    });

    it("the database function and the TypeScript rule agree for every combination", { timeout: TIMEOUT }, async () => {
        for (const cluster of [null, true, false]) {
            for (const allowUserOverride of cluster === null ? [true] : [true, false]) {
                await setFlag(cluster, { allowUserOverride });
                for (const own of [null, true, false]) {
                    await setFlag(own, { owner: person });
                    const { definitions, settings } = await catalog.features.snapshot([FLAG]);
                    const expected = resolveFeatureDefinition(definitions[0],
                        settings.find((one) => one.scope === "cluster"),
                        settings.find((one) => one.owner?.subject === person.subject)).enabled;
                    expect(await catalog.isToolsSandboxEnabled(person), JSON.stringify({ cluster, allowUserOverride, own })).toBe(expected);
                }
                await setFlag(null, { owner: person });
            }
        }
    });

    it("no choice: the Worker, and neither the deployment default nor the personal default applies", { timeout: TIMEOUT }, async () => {
        await catalog.setToolsSandboxDefault({ scope: "deployment", selection: DEDICATED });
        const first = await client.createSession({ owner: person });
        expect(await kindOf(first.sessionId)).toBe("null");

        await catalog.setToolsSandboxDefault({ scope: "user", ownerId: `entra:${person.subject}`, selection: DEDICATED });
        const second = await client.createSession({ owner: person });
        expect(await kindOf(second.sessionId)).toBe("null");
        expect(providerCalls).toBe(0);

        await setFlag(true, { owner: person });
        const third = await client.createSession({ owner: person });
        expect(await kindOf(third.sessionId)).toBe("dedicated");
    });

    it("an explicit sandbox is refused before the provider is asked, and no session remains", { timeout: TIMEOUT }, async () => {
        const sessionId = randomUUID();
        expect(await refusal(client.createSession({ sessionId, owner: person, toolsSandbox: DEDICATED }))).toMatchObject(OFF);
        expect(providerCalls).toBe(0);
        expect(await catalog.getSession(sessionId)).toBeNull();
        // The Worker is no sandbox: an explicit Worker choice stays possible.
        const worker = await client.createSession({ owner: person, toolsSandbox: WORKER });
        expect(await kindOf(worker.sessionId)).toBe("null");

        await setFlag(true, { owner: person });
        await client.createSession({ sessionId, owner: person, toolsSandbox: DEDICATED });
        expect(await kindOf(sessionId)).toBe("dedicated");
    });

    it("the catalog refuses it too, for a caller that does not use the client", { timeout: TIMEOUT }, async () => {
        const sessionId = randomUUID();
        const create = () => catalog.createSession(sessionId, {
            owner: person, toolsSandbox: DEDICATED,
            resolvedToolsSandboxProfile: { providerId: provider.id, profileId: "p-opt", profileRevision: "r1" },
        });
        expect(await refusal(create())).toMatchObject(OFF);
        expect(await catalog.getSession(sessionId)).toBeNull();
        await setFlag(true, { owner: person });
        await create();
        expect(await kindOf(sessionId)).toBe("dedicated");
    });

    it("a default that is gone: a session without a choice is refused with what to do, and no session remains", { timeout: TIMEOUT }, async () => {
        await setFlag(true, { owner: person });
        const box = await service.createToolsSandbox(caller(person), { name: `box-${randomUUID().slice(0, 8)}`, profileId: "p-opt", idempotencyKey: randomUUID() });
        const shared = { kind: "shared", sandboxId: box.sandboxId };
        await service.setToolsSandboxDefault(caller(person), { scope: "user", selection: shared });
        await service.deleteToolsSandbox(caller(person), { sandboxId: box.sandboxId, version: box.version });
        const sessionId = randomUUID();
        const what = "Choose where this session runs, or set another default in Settings, Sandboxes.";
        expect(await refusal(client.createSession({ sessionId, owner: person })))
            .toMatchObject({ code: "SANDBOX_DELETED", retryable: false, message: `Your default sandbox no longer exists. ${what}` });
        expect(await catalog.getSession(sessionId)).toBeNull();
        expect((await refusal(client.createSession({ owner: person, toolsSandbox: shared }))).message).not.toContain("default");
        expect(await kindOf((await client.createSession({ owner: person, toolsSandbox: WORKER })).sessionId)).toBe("null");

        await catalog.setToolsSandboxDefault({ scope: "user", ownerId: `entra:${person.subject}`, selection: { kind: "dedicated", profileId: "removed" } });
        expect(await refusal(client.createSession({ owner: person })))
            .toMatchObject({ code: "PROFILE_UNAVAILABLE", retryable: false, message: `The profile of your default sandbox is not available. ${what}` });
    });

    it("a retry of a creation that exists is not checked, but a deleted session gets no way around the flag", { timeout: TIMEOUT }, async () => {
        const sessionId = randomUUID();
        await setFlag(true, { owner: person });
        await client.createSession({ sessionId, owner: person, toolsSandbox: DEDICATED });
        await setFlag(false, { owner: person });
        await client.createSession({ sessionId, owner: person, toolsSandbox: DEDICATED });
        expect(await kindOf(sessionId)).toBe("dedicated");

        await catalog.softDeleteSession(sessionId);
        expect(await refusal(client.createSession({ sessionId, owner: person, toolsSandbox: DEDICATED }))).toMatchObject(OFF);
    });

    it("a deleted session created again without a choice gets its old sandbox only while the flag is on", { timeout: TIMEOUT }, async () => {
        await setFlag(true, { owner: person });
        const box = await service.createToolsSandbox(caller(person), {
            name: `box-${randomUUID().slice(0, 8)}`, profileId: "p-opt", idempotencyKey: randomUUID(),
        });
        const throughClient = (sessionId) => client.createSession({ sessionId, owner: person });
        const throughCatalog = (sessionId) => catalog.createSession(sessionId, { owner: person });
        const rows = async (sessionId) => (await catalog.pool.query(
            `SELECT s.deleted_at IS NOT NULL AS deleted, s.lifetime_id, COUNT(b.*)::int AS bindings, (SELECT COUNT(*)::int FROM ${schema}.tools_sandboxes) AS sandboxes
               FROM ${schema}.sessions s LEFT JOIN ${schema}.session_sandbox_bindings b ON b.session_id = s.session_id
              WHERE s.session_id = $1 GROUP BY s.session_id`, [sessionId])).rows;
        for (const toolsSandbox of [DEDICATED, { kind: "shared", sandboxId: box.sandboxId }]) {
            for (const again of [throughClient, throughCatalog]) {
                await setFlag(true, { owner: person });
                const { sessionId } = await client.createSession({ owner: person, toolsSandbox });
                await catalog.softDeleteSession(sessionId);
                const before = await rows(sessionId);
                expect(before).toMatchObject([{ deleted: true, bindings: 1 }]);

                await setFlag(false, { owner: person });
                expect(await refusal(again(sessionId)), toolsSandbox.kind).toMatchObject(OFF);
                expect(await rows(sessionId)).toEqual(before);
                expect(await catalog.getSession(sessionId)).toBeNull();
                await withoutDefinition(async () => expect(await refusal(again(sessionId))).toMatchObject(UNREADABLE));

                await setFlag(true, { owner: person });
                await again(sessionId);
                expect(await kindOf(sessionId)).toBe(toolsSandbox.kind);
                await setFlag(false, { owner: person });
                await again(sessionId);
                expect(await kindOf(sessionId), "a repeat for a live session is not checked").toBe(toolsSandbox.kind);
            }
        }
        const { sessionId } = await client.createSession({ owner: person });
        await catalog.softDeleteSession(sessionId);
        await throughClient(sessionId);
        expect(await kindOf(sessionId)).toBe("null");
    });

    it("a child takes the sandbox of its parent after the person turned the flag off", { timeout: TIMEOUT }, async () => {
        await setFlag(true, { owner: person });
        const parent = await client.createSession({ owner: person, toolsSandbox: DEDICATED });
        await setFlag(false, { owner: person });
        const child = await client.createSession({ owner: person, parentSessionId: parent.sessionId, nestingLevel: 1 });
        expect(await kindOf(child.sessionId)).toBe("dedicated");
    });

    it("the deployment default is a sandbox, and the flag is off: every sub-agent of the person gets the Worker", { timeout: TIMEOUT }, async () => {
        await catalog.setToolsSandboxDefault({ scope: "deployment", selection: DEDICATED });
        const under = async (parent, nestingLevel) => (await client.createSession({ owner: person, parentSessionId: parent, nestingLevel })).sessionId;
        const root = (await client.createSession({ owner: person })).sessionId;
        const child = await under(root, 1);
        const grandchild = await under(child, 2);
        for (const id of [root, child, grandchild]) expect(await kindOf(id)).toBe("null");
        expect(providerCalls, "no provider was asked").toBe(0);

        await setFlag(true, { owner: person });
        expect(await kindOf(await under(root, 1)), "a tree on the Worker stays there").toBe("null");
        const next = (await client.createSession({ owner: person })).sessionId;
        expect(await kindOf(next)).toBe("dedicated");
        expect(await kindOf(await under(next, 1))).toBe("dedicated");
    });

    it("without an owner the cluster setting decides, and a locked cluster setting beats the personal one", { timeout: TIMEOUT }, async () => {
        await catalog.setToolsSandboxDefault({ scope: "deployment", selection: DEDICATED });
        expect(await refusal(client.createSession({ toolsSandbox: DEDICATED }))).toMatchObject(OFF);
        await setFlag(true);
        expect(await kindOf((await withoutFolders(() => client.createSession({ toolsSandbox: DEDICATED }))).sessionId)).toBe("dedicated");
        expect(await kindOf((await client.createSession({ owner: person })).sessionId)).toBe("dedicated");

        await setFlag(true, { owner: person });
        await setFlag(false, { allowUserOverride: false });
        expect(await refusal(client.createSession({ owner: person, toolsSandbox: DEDICATED }))).toMatchObject(OFF);
    });

    it("a flag that cannot be read refuses a sandbox as retryable, never the Worker without a word", { timeout: TIMEOUT }, async () => {
        await withoutDefinition(async () => {
            const plain = await client.createSession({ owner: person });
            expect(await kindOf(plain.sessionId)).toBe("null");
            expect(await refusal(client.createSession({ owner: person, toolsSandbox: DEDICATED }))).toMatchObject(UNREADABLE);
            await catalog.setToolsSandboxDefault({ scope: "deployment", selection: DEDICATED });
            expect(await refusal(client.createSession({ owner: person }))).toMatchObject(UNREADABLE);
            expect(await refusal(service.listToolsSandboxProfiles(caller(person)))).toMatchObject(UNREADABLE);
        });
    });

    it("the profile list says that the flag is off, holds no profile and asks no provider", { timeout: TIMEOUT }, async () => {
        await catalog.setToolsSandboxDefault({ scope: "deployment", selection: DEDICATED });
        expect(await service.listToolsSandboxProfiles(caller(person))).toEqual({
            enabled: false, notice: OFF.message, profiles: [], defaults: { deployment: DEDICATED, user: null, effective: WORKER },
        });
        expect(providerCalls).toBe(0);
        await setFlag(true, { owner: person });
        const on = await service.listToolsSandboxProfiles(caller(person));
        expect(on.enabled).toBe(true);
        expect(on.notice).toBeUndefined();
        expect(on.profiles.map((one) => one.profileId)).toEqual(["p-opt"]);
        expect(on.defaults.effective).toEqual(DEDICATED);
    });

    it("one answer of the profile list uses one read of the flag, also when the flag changes in between", { timeout: TIMEOUT }, async () => {
        await catalog.setToolsSandboxDefault({ scope: "deployment", selection: DEDICATED });
        for (const [answers, isAdmin, effective] of [[[true, false], false, DEDICATED], [[false, true], false, WORKER], [[false, true], true, WORKER]]) {
            const reads = [];
            const store = new CatalogToolsSandboxManagementStore(catalog);
            store.isToolsSandboxEnabled = async () => { reads.push(1); return answers[Math.min(reads.length, 2) - 1]; };
            const list = await new ToolsSandboxManagementService({ store, providerRegistry: registry, workspaceProvider })
                .listToolsSandboxProfiles(caller(person, isAdmin));
            expect([list.enabled, list.defaults.effective, reads.length]).toEqual([answers[0], effective, 1]);
        }
    });

    it("a default applies only to a session with an owner: without one, or for the system principal, the Worker", { timeout: TIMEOUT }, async () => {
        await catalog.setToolsSandboxDefault({ scope: "deployment", selection: DEDICATED });
        await setFlag(true);
        const system = { provider: "system", subject: "system" };
        const create = async (options) => kindOf((await client.createSession(options)).sessionId);

        expect(await create({ owner: person })).toBe("dedicated");
        expect(await create({})).toBe("null");
        expect(await create({ owner: system })).toBe("null");
        expect(await withoutFolders(() => create({ toolsSandbox: DEDICATED })), "a sandbox that is named").toBe("dedicated");
        expect(await refusal(create({ toolsSandbox: DEDICATED })), "and its default folders").toMatchObject({ code: "WORKSPACE_FORBIDDEN" });

        // A catalog that does not choose the place in its transaction asks for the default first.
        Object.defineProperty(client._catalog, "handlesToolsSandboxCreateInTx", { value: false, configurable: true, writable: true });
        try {
            expect(await create({ owner: person })).toBe("dedicated");
            expect(await create({})).toBe("null");
            expect(await create({ owner: system })).toBe("null");
        } finally {
            client._catalog.handlesToolsSandboxCreateInTx = true;
        }
    });

    it("an administrator whose flag is off still sees the profiles, for the deployment default, but gets no sandbox", { timeout: TIMEOUT }, async () => {
        const list = await service.listToolsSandboxProfiles(caller(person, true));
        expect(list).toMatchObject({ enabled: false, notice: OFF.message, defaults: { effective: WORKER } });
        expect(list.profiles.map((one) => one.profileId)).toEqual(["p-opt"]);
        // New session of the portal asks this first: it says that the flag is off without a provider.
        providerCalls = 0;
        expect(await service.getToolsSandboxDefaults(caller(person, true))).toMatchObject({ enabled: false, effective: WORKER });
        expect(providerCalls).toBe(0);
        const input = { name: `box-${randomUUID().slice(0, 8)}`, profileId: "p-opt", idempotencyKey: randomUUID() };
        expect(await refusal(service.createToolsSandbox(caller(person, true), input))).toMatchObject(OFF);
        expect(await refusal(client.createSession({ owner: person, toolsSandbox: DEDICATED }))).toMatchObject(OFF);
    });

    it("a new named sandbox and a sandbox as personal default are refused; the Worker, no default and the deployment default are not", { timeout: TIMEOUT }, async () => {
        const input = { name: `box-${randomUUID().slice(0, 8)}`, profileId: "p-opt", idempotencyKey: randomUUID() };
        expect(await refusal(service.createToolsSandbox(caller(person), input))).toMatchObject(OFF);
        expect(await refusal(service.setToolsSandboxDefault(caller(person), { scope: "user", selection: DEDICATED }))).toMatchObject(OFF);
        expect(providerCalls).toBe(0);
        expect(await service.setToolsSandboxDefault(caller(person), { scope: "user", selection: WORKER })).toMatchObject({ user: WORKER });
        expect(await service.setToolsSandboxDefault(caller(person), { scope: "user", selection: null })).toMatchObject({ user: null });
        expect(await service.setToolsSandboxDefault(caller(person, true), { scope: "deployment", selection: DEDICATED }))
            .toMatchObject({ deployment: DEDICATED });
    });

    it("sandboxes from before go on: list, read, repeat of the creation, detach and delete", { timeout: TIMEOUT }, async () => {
        const input = { name: `box-${randomUUID().slice(0, 8)}`, profileId: "p-opt", idempotencyKey: randomUUID() };
        await setFlag(true, { owner: person });
        const made = await service.createToolsSandbox(caller(person), input);
        const joined = await client.createSession({ owner: person, toolsSandbox: { kind: "shared", sandboxId: made.sandboxId } });
        await setFlag(false, { owner: person });

        expect(await kindOf(joined.sessionId)).toBe("shared");
        expect((await service.listToolsSandboxes(caller(person))).sandboxes.map((one) => one.sandboxId)).toContain(made.sandboxId);
        expect(await service.createToolsSandbox(caller(person), input)).toMatchObject({ sandboxId: made.sandboxId, replayed: true });
        expect(await refusal(client.createSession({ owner: person, toolsSandbox: { kind: "shared", sandboxId: made.sandboxId } }))).toMatchObject(OFF);

        let { version } = await service.getToolsSandbox(caller(person), made.sandboxId);
        await service.detachToolsSandboxSession(caller(person), { sandboxId: made.sandboxId, sessionId: joined.sessionId, version });
        expect((await catalog.getSessionSandboxBinding(joined.sessionId)).membershipState).not.toBe("active");
        ({ version } = await service.getToolsSandbox(caller(person), made.sandboxId));
        const deleted = await service.deleteToolsSandbox(caller(person), { sandboxId: made.sandboxId, version });
        expect(deleted).toBeTruthy();
    });
});
