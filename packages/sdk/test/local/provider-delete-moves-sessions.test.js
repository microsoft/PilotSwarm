/**
 * Deleting a provider moves its sessions to their default model (CMS 0111).
 *
 * Full stack with the scripted model. The delete changes only the catalog
 * row; the session's orchestration still holds the deleted model. The moved
 * session's next turn must run on the model it moved to, through that
 * provider's own key, without a session.model_mismatch event. A child that a
 * moved session spawns without a model must inherit the model the parent moved
 * to when the child may run it. A moved system session's child must take its
 * own default when the parent runs a provider that only system sessions may use.
 * The orchestration's spawn path, which sends one model, follows the same rule.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import { SessionManager } from "../../src/session-manager.ts";
import { childModelCreationOptions, movedParentChildModel, orchestrationSpawnChildConfig } from "../../src/session-proxy.ts";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import {
    FIXTURE_MODEL,
    FIXTURE_PROVIDER,
    FIXTURE_PROVIDER_TYPE,
    FIXTURE_QUALIFIED_MODEL,
    withScriptedModel,
} from "../helpers/scripted-workers.js";

const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "test", subject: "provider-delete-moves-owner" };
const ADMIN = { provider: "test", subject: "provider-delete-moves-admin" };
const DOOMED = "doomed-provider";
const DOOMED_KEY = "doomed-key";
const FIXTURE_KEY = "synthetic";
const SYSTEM_ONLY = "admin-system-only";
const SYSTEM_ONLY_KEY = "admin-key";
const SYSTEM_SHARED = "system-shared";
const SYSTEM_SHARED_KEY = "system-shared-key";
const MODEL_B = "fixture-model-b";
const MOVED_MODEL = `${FIXTURE_PROVIDER}:${MODEL_B}`;

/** The key a scripted request carried, and the model it asked for. */
const sentWith = (request) => [String(request.authorization ?? "").replace(/^Bearer\s+/i, ""), request.body.model];

const scripted = {
    worker: { logLevel: "warning" },
    extraModels: [MODEL_B],
    respond: (_body, position) => {
        if (/MOVED_CHILD_TASK/.test(position.firstUserText)) return { content: "CHILD_DONE" };
        if (/SPAWN_A_CHILD/.test(position.lastUserText) && position.step === 0) {
            return { tools: [{ name: "spawn_agent", args: { task: "MOVED_CHILD_TASK: reply CHILD_DONE." } }] };
        }
        return { content: "PARENT_READY" };
    },
};

async function createDoomed(catalog) {
    await catalog.providers.createProvider({
        name: DOOMED,
        typeId: FIXTURE_PROVIDER_TYPE,
        class: "shared",
        secretRef: { apiKey: DOOMED_KEY },
    }, null, true);
}

/** The child the parent spawned, once the catalog has it. */
async function childOf(catalog, parentSessionId) {
    let child;
    await vi.waitFor(async () => {
        child = (await catalog.listSessions()).find((session) => session.parentSessionId === parentSessionId);
        expect(child).toBeTruthy();
    }, { timeout: 60_000, interval: 500 });
    return child;
}

/** Wait until the session's transcript holds an assistant reply with this text. */
async function repliedWith(catalog, sessionId, text) {
    await vi.waitFor(async () => {
        const events = await catalog.getSessionEvents(sessionId);
        expect(events.some((event) => event.eventType === "assistant.message"
            && String(event.data?.content ?? "").includes(text))).toBe(true);
    }, { timeout: 60_000, interval: 500 });
}

describe("deleting a provider moves its sessions to their default model", () => {
    it("the next turn and a spawned child run on the moved model, through its provider", { timeout: 240_000 }, async () => {
        const env = getEnv();
        await withScriptedModel(env, scripted, async ({ client, model }) => {
            const catalog = await createCatalog(env);
            try {
                await createDoomed(catalog);
                const parent = await client.createSession({ owner: OWNER, model: `${DOOMED}:${FIXTURE_MODEL}` });
                expect(await parent.sendAndWait("First turn, on the provider that is deleted next.", 60_000))
                    .toBe("PARENT_READY");
                expect(model.sessionRequests("First turn").map(sentWith)).toContainEqual([DOOMED_KEY, FIXTURE_MODEL]);

                // The owner's default is the second scripted model; the cluster default is the first.
                const ownerId = await catalog.providers.lookupUserId(OWNER);
                await catalog.providers.setUserDefault(ownerId, {
                    provider: FIXTURE_PROVIDER, model: MOVED_MODEL, reasoning: null, context: null,
                });
                expect(await catalog.providers.deleteProviderMovingSessions(DOOMED, null, true))
                    .toEqual({ moved: 1, waiting: 0 });
                const row = await catalog.getSession(parent.sessionId);
                expect(row.model).toBe(MOVED_MODEL);
                expect(row.modelResolutionSource).toBe("provider_removed");

                // Before 0111 this turn waited on "no provider named doomed-provider". The warm
                // session must be rebuilt on the moved model and its provider's key.
                const sentBefore = model.requests.length;
                expect(await parent.sendAndWait("Second turn, after the delete.", 60_000)).toBe("PARENT_READY");
                const secondTurn = model.requests.slice(sentBefore).filter((request) => request.session);
                expect(secondTurn.length).toBeGreaterThan(0);
                expect(secondTurn.map(sentWith)).toEqual(secondTurn.map(() => [FIXTURE_KEY, MODEL_B]));

                // The owner's default goes back to the first model before the spawn. A child that
                // inherits runs the second; one that resolved its own default would run the first.
                await catalog.providers.setUserDefault(ownerId, {
                    provider: FIXTURE_PROVIDER, model: FIXTURE_QUALIFIED_MODEL, reasoning: null, context: null,
                });
                expect(await parent.sendAndWait("SPAWN_A_CHILD", 60_000)).toBe("PARENT_READY");
                const child = await childOf(catalog, parent.sessionId);
                expect(child.model).toBe(MOVED_MODEL);
                await repliedWith(catalog, child.sessionId, "CHILD_DONE");
                expect(model.sessionRequests("MOVED_CHILD_TASK").map(sentWith)).toContainEqual([FIXTURE_KEY, MODEL_B]);
                expect(model.requests.slice(sentBefore).map(sentWith).filter(([key]) => key === DOOMED_KEY)).toEqual([]);

                const events = await catalog.getSessionEvents(parent.sessionId);
                const changes = events.filter((event) => event.eventType === "session.model_changed");
                expect(changes.map((event) => event.data)).toEqual([expect.objectContaining({
                    oldModel: `${DOOMED}:${FIXTURE_MODEL}`,
                    newModel: MOVED_MODEL,
                    source: "provider_removed",
                    provider: DOOMED,
                })]);
                expect(events.filter((event) => event.eventType === "session.model_mismatch")).toEqual([]);
            } finally {
                await catalog.close?.();
            }
        });
    });

    it("a moved system session runs a provider only system sessions may use; its child takes its own default", { timeout: 240_000 }, async () => {
        const env = getEnv();
        await withScriptedModel(env, scripted, async ({ client, model }) => {
            const catalog = await createCatalog(env);
            try {
                await createDoomed(catalog);
                // An administrator's own provider, enabled for system sessions, is the system default.
                await client.createSession({ owner: ADMIN, model: FIXTURE_QUALIFIED_MODEL });
                const adminId = await catalog.providers.lookupUserId(ADMIN);
                await catalog.providers.createProvider({
                    name: SYSTEM_ONLY,
                    typeId: FIXTURE_PROVIDER_TYPE,
                    class: "personal",
                    ownerUserId: adminId,
                    secretRef: { apiKey: SYSTEM_ONLY_KEY },
                }, adminId, true);
                expect(await catalog.providers.setSystemUse(SYSTEM_ONLY, true, adminId, true)).toBe(true);
                await catalog.providers.setSystemDefault(adminId, true, {
                    provider: SYSTEM_ONLY, model: `${SYSTEM_ONLY}:${MODEL_B}`, reasoning: null, context: null,
                });

                const parent = await client.createSystemSession({ model: `${DOOMED}:${FIXTURE_MODEL}` });
                expect(await parent.sendAndWait("First turn, on the provider that is deleted next.", 60_000))
                    .toBe("PARENT_READY");
                expect(await catalog.providers.deleteProviderMovingSessions(DOOMED, null, true))
                    .toEqual({ moved: 1, waiting: 0 });
                expect((await catalog.getSession(parent.sessionId)).model).toBe(`${SYSTEM_ONLY}:${MODEL_B}`);

                const sentBefore = model.requests.length;
                expect(await parent.sendAndWait("Second turn, after the delete.", 60_000)).toBe("PARENT_READY");
                expect(model.requests.slice(sentBefore).filter((request) => request.session).map(sentWith))
                    .toContainEqual([SYSTEM_ONLY_KEY, MODEL_B]);

                // The child is an ordinary session owned by the System user: it may not run the
                // administrator's provider, so it takes its own default, the cluster default.
                expect(await parent.sendAndWait("SPAWN_A_CHILD", 60_000)).toBe("PARENT_READY");
                const child = await childOf(catalog, parent.sessionId);
                expect(child.model).toBe(FIXTURE_QUALIFIED_MODEL);
                await repliedWith(catalog, child.sessionId, "CHILD_DONE");
                expect(model.sessionRequests("MOVED_CHILD_TASK").map(sentWith)).toContainEqual([FIXTURE_KEY, FIXTURE_MODEL]);
            } finally {
                await catalog.close?.();
            }
        });
    });

    it("a moved system session's child inherits a model on a shared provider", { timeout: 240_000 }, async () => {
        const env = getEnv();
        await withScriptedModel(env, scripted, async ({ client, model }) => {
            const catalog = await createCatalog(env);
            try {
                await createDoomed(catalog);
                await catalog.providers.createProvider({
                    name: SYSTEM_SHARED,
                    typeId: FIXTURE_PROVIDER_TYPE,
                    class: "shared",
                    secretRef: { apiKey: SYSTEM_SHARED_KEY },
                }, null, true);
                await client.createSession({ owner: ADMIN, model: FIXTURE_QUALIFIED_MODEL });
                const adminId = await catalog.providers.lookupUserId(ADMIN);
                await catalog.providers.setSystemDefault(adminId, true, {
                    provider: SYSTEM_SHARED, model: `${SYSTEM_SHARED}:${MODEL_B}`, reasoning: null, context: null,
                });

                const parent = await client.createSystemSession({ model: `${DOOMED}:${FIXTURE_MODEL}` });
                expect(await parent.sendAndWait("First turn, on the provider that is deleted next.", 60_000))
                    .toBe("PARENT_READY");
                expect(await catalog.providers.deleteProviderMovingSessions(DOOMED, null, true))
                    .toEqual({ moved: 1, waiting: 0 });

                // The child is an ordinary session of the System user, which may run a shared
                // provider: it inherits the system default, not the cluster default.
                expect(await parent.sendAndWait("SPAWN_A_CHILD", 60_000)).toBe("PARENT_READY");
                const child = await childOf(catalog, parent.sessionId);
                expect(child.model).toBe(`${SYSTEM_SHARED}:${MODEL_B}`);
                await repliedWith(catalog, child.sessionId, "CHILD_DONE");
                expect(model.sessionRequests("MOVED_CHILD_TASK").map(sentWith)).toContainEqual([SYSTEM_SHARED_KEY, MODEL_B]);
            } finally {
                await catalog.close?.();
            }
        });
    });
});

describe("the model of a moved session's child, in both spawn paths", () => {
    const movedRow = {
        model: "kept:m", reasoningEffort: "high", contextTier: "long_context", modelResolutionSource: "provider_removed",
    };
    const childOwner = { provider: "test", subject: "child-owner" };
    const inherits = { model: "kept:m", reasoningEffort: "high", contextTier: "long_context" };
    const ownDefault = { model: undefined, reasoningEffort: undefined, contextTier: undefined };
    /** A provider store in which the child's owner (user 7) may run the named providers. */
    const storeRunning = (...providers) => ({
        lookupUserId: async (principal) => (principal ? 7 : null),
        getCredential: async (name, viewer) => (viewer === 7 && providers.includes(name) ? { name } : null),
    });

    it("changes nothing for a parent that did not move", async () => {
        const row = { ...movedRow, modelResolutionSource: "model_switch" };
        expect(await movedParentChildModel(row, storeRunning("kept"), childOwner)).toBeNull();
        expect(await movedParentChildModel(row, storeRunning("kept"), childOwner, { model: "deleted:m" })).toBeNull();
    });

    it("inherits the moved model when the child's owner may run it, and otherwise takes the own default", async () => {
        expect(await movedParentChildModel(movedRow, storeRunning("kept"), childOwner)).toEqual(inherits);
        expect(await movedParentChildModel(movedRow, storeRunning(), childOwner)).toEqual(ownDefault);
        const down = { lookupUserId: async () => { throw new Error("down"); }, getCredential: async () => { throw new Error("down"); } };
        expect(await movedParentChildModel(movedRow, down, childOwner)).toEqual(ownDefault);
    });

    it("in the orchestration's path, replaces only a requested model that the child may not run", async () => {
        // The orchestration's copy of the parent still names the deleted provider.
        expect(await movedParentChildModel(movedRow, storeRunning("kept"), childOwner, { model: "deleted:m" })).toEqual(inherits);
        expect(await movedParentChildModel(movedRow, storeRunning(), childOwner, { model: "deleted:m" })).toEqual(ownDefault);
        // A model the child may run stays, as a chosen model does in the turn's path.
        expect(await movedParentChildModel(movedRow, storeRunning("kept", "chosen"), childOwner, { model: "chosen:x" })).toBeNull();
        expect(await movedParentChildModel(movedRow, storeRunning("kept"), childOwner, { model: undefined })).toEqual(inherits);
        // A failed lookup proves nothing: the requested model stays for the model check at creation.
        const flaky = { ...storeRunning("kept"), getCredential: async (name) => {
            if (name === "chosen") throw new Error("down");
            return name === "kept" ? { name } : null;
        } };
        expect(await movedParentChildModel(movedRow, flaky, childOwner, { model: "chosen:x" })).toBeNull();
        const noOwner = { ...storeRunning("kept"), lookupUserId: async () => { throw new Error("down"); } };
        expect(await movedParentChildModel(movedRow, noOwner, childOwner, { model: "chosen:x" })).toBeNull();
        expect(await movedParentChildModel(movedRow, storeRunning("kept"), null, { model: "chosen:x", ownerKnown: false })).toBeNull();
    });

    /** The orchestration's spawn path, with a real model check: the worker's registry no longer has "deleted". */
    async function spawnPathConfig(config, { usable = ["kept", "other"], getCredential, lineageFails = false } = {}) {
        const home = mkdtempSync(join(tmpdir(), "ps-moved-spawn-"));
        const parentRow = {
            sessionId: "parent", owner: childOwner, isSystem: false, ...movedRow,
            model: "kept:m", reasoningEffort: "low", contextTier: null,
        };
        const providers = {
            lookupUserId: async (principal) => (principal ? 7 : null),
            getCredential: getCredential ?? (async (name, viewer) => (viewer === 7 && usable.includes(name) ? { name } : null)),
            listProviders: async () => usable.map((name) => ({ name, usableByMe: true })),
        };
        const catalog = { providers, getSession: async (id) => (id === "parent" ? parentRow : null) };
        const manager = new SessionManager(undefined, null, {
            modelProviders: new ModelProviderRegistry({ providers: [
                { id: "kept", type: "openai", baseUrl: "http://127.0.0.1:9", apiKey: "synthetic",
                    models: [{ name: "m", supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" }] },
                { id: "other", type: "openai", baseUrl: "http://127.0.0.1:9", apiKey: "synthetic", models: [{ name: "x" }] },
            ] }),
        }, join(home, "sessions"));
        manager.setSessionCatalog(catalog);
        try {
            return await orchestrationSpawnChildConfig({
                config, parentSessionId: "parent", sessionManager: manager, catalog,
                getLineageOwner: async () => {
                    if (lineageFails) throw new Error("the parent's lineage could not be read");
                    return childOwner;
                },
                trace: () => {},
            });
        } finally {
            await manager.shutdown();
            rmSync(home, { recursive: true, force: true });
        }
    }

    it("the orchestration's path creates the child on the moved model, not the deleted one", async () => {
        const created = childModelCreationOptions(await spawnPathConfig({ model: "deleted:m", reasoningEffort: "max" }));
        expect(created).toMatchObject({ model: "kept:m", reasoningEffort: "low", contextTier: undefined });
    });

    it("the orchestration's path leaves a child to its owner's defaults, not the worker's default model", async () => {
        const created = childModelCreationOptions(await spawnPathConfig({ model: "deleted:m", reasoningEffort: "max" }, { usable: [] }));
        expect(created).toMatchObject({ model: undefined, reasoningEffort: undefined, contextTier: undefined });
    });

    it("the orchestration's path keeps a model the child may run, also when a lookup fails", async () => {
        expect((await spawnPathConfig({ model: "other:x" })).model).toBe("other:x");
        const flaky = async (name) => { if (name === "other") throw new Error("down"); return { name }; };
        expect((await spawnPathConfig({ model: "other:x" }, { getCredential: flaky })).model).toBe("other:x");
        // "kept" is shared; "other" is the owner's own provider, which a reader without an owner cannot see.
        // A lineage that could not be read is not an ownerless one: the chosen model stays.
        const personal = async (name, viewer) => (name === "kept" || (viewer === 7 && name === "other") ? { name } : null);
        expect((await spawnPathConfig({ model: "other:x" }, { getCredential: personal, lineageFails: true })).model)
            .toBe("other:x");
    });
});
