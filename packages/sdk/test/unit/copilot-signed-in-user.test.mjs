/**
 * `PILOTSWARM_COPILOT_SIGNED_IN_USER=1`: a single-user worker on a machine that
 * is already signed in to GitHub Copilot runs token-less Copilot work on that
 * sign-in, so it needs no separate token.
 *
 * The switch has to reach three gates that all assume a token: the runtime
 * registry drops a github provider with no token, the credential resolver
 * returns nothing for one, and the pooled Copilot client moves COPILOT_HOME
 * to the session-state folder, which hides the host's sign-in. These tests pin
 * that each gate opens only with the switch on, only for a SHARED provider,
 * and only when there is no token; a token, when there is one, wins. On
 * Copilot SDK 2 they also pin that such sessions get a runtime of their own.
 *
 * Run: node --test test/unit/copilot-signed-in-user.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { COPILOT_SIGNED_IN_CLIENT_PREFIX, COPILOT_V2_CLIENT_PREFIX } from "../../dist/copilot-client.js";
import { copilotSignedInUserEnabled, ModelProviderRegistry } from "../../dist/model-providers.js";
import { buildRuntimeRegistry, resolveProviderCredential } from "../../dist/provider-catalog.js";
import { SessionManager } from "../../dist/session-manager.js";

const SWITCH = "PILOTSWARM_COPILOT_SIGNED_IN_USER";
const TYPES = new ModelProviderRegistry({ providers: [{ id: "copilot", type: "github", models: [{ name: "claude-sonnet-5" }] }] });
const STATE_DIR = path.join(path.sep, "srv", "pilotswarm", "session-state");

const credential = (cls, token) => ({
    name: `${cls}-copilot`, typeId: "copilot", class: cls, ownerUserId: cls === "personal" ? "user-1" : null,
    baseUrl: null, secretRef: token ? { value: token } : {},
});

/** Run `fn` with the switch set to `value` (undefined = unset), restoring it after. */
async function withSwitch(value, fn) {
    const before = process.env[SWITCH];
    if (value === undefined) delete process.env[SWITCH];
    else process.env[SWITCH] = value;
    try { return await fn(); }
    finally {
        if (before === undefined) delete process.env[SWITCH];
        else process.env[SWITCH] = before;
    }
}

async function pooledClient(registry, workerToken) {
    const manager = new SessionManager(workerToken, null, { modelProviders: registry }, STATE_DIR);
    return manager.ensureClient(undefined, false);
}

test("the switch is on only for exactly \"1\"", () => {
    assert.equal(copilotSignedInUserEnabled({ [SWITCH]: "1" }), true);
    for (const value of [undefined, "", "0", "true", "yes", " 1", "1 "]) {
        assert.equal(copilotSignedInUserEnabled(value === undefined ? {} : { [SWITCH]: value }), false, `${JSON.stringify(value)} must be off`);
    }
});

test("off (default): a github provider with no token is dropped, as before", async () => {
    await withSwitch(undefined, () => {
        for (const cls of ["shared", "personal"]) {
            const runtime = buildRuntimeRegistry(TYPES, [credential(cls)], null);
            assert.equal(runtime.allProviders.length, 0, `${cls} provider with no token must be dropped`);
            assert.equal(resolveProviderCredential(TYPES, credential(cls), "claude-sonnet-5"), null);
        }
    });
});

test("on: a shared github provider with no token is kept and resolves with no token", async () => {
    await withSwitch("1", () => {
        const runtime = buildRuntimeRegistry(TYPES, [credential("shared")], null);
        const resolved = runtime.resolve("shared-copilot:claude-sonnet-5");
        assert.ok(resolved, "the shared provider must be resolvable");
        assert.equal(resolved.type, "github");
        assert.equal(resolved.githubToken, undefined);
        const direct = resolveProviderCredential(TYPES, credential("shared"), "claude-sonnet-5");
        assert.equal(direct.type, "github");
        assert.equal(Object.hasOwn(direct, "githubToken"), false);
    });
});

test("on: a personal github provider with no token is still dropped", async () => {
    await withSwitch("1", () => {
        const runtime = buildRuntimeRegistry(TYPES, [credential("personal")], null);
        assert.equal(runtime.allProviders.length, 0);
        assert.equal(resolveProviderCredential(TYPES, credential("personal"), "claude-sonnet-5"), null);
    });
});

test("on: a provider token, when there is one, is still used", async () => {
    await withSwitch("1", () => {
        for (const cls of ["shared", "personal"]) {
            const resolved = resolveProviderCredential(TYPES, credential(cls, "provider-token"), "claude-sonnet-5");
            assert.equal(resolved.githubToken, "provider-token", `${cls} provider must keep its token`);
        }
    });
});

test("off (default): a token-less pooled client still moves COPILOT_HOME to the state folder", async () => {
    await withSwitch(undefined, async () => {
        const client = await pooledClient(buildRuntimeRegistry(TYPES, [credential("shared")], null));
        assert.equal(client.options.gitHubToken, undefined);
        assert.equal(client.resolvedEnv.COPILOT_HOME, path.dirname(STATE_DIR));
    });
});

test("on: a token-less pooled client uses the host's sign-in and keeps the user's COPILOT_HOME", async () => {
    await withSwitch("1", async () => {
        const client = await pooledClient(buildRuntimeRegistry(TYPES, [credential("shared")], null));
        assert.equal(client.options.gitHubToken, undefined);
        assert.equal(client.options.useLoggedInUser, true);
        assert.equal(client.resolvedEnv.COPILOT_HOME, process.env.COPILOT_HOME);
        assert.notEqual(client.resolvedEnv.COPILOT_HOME, path.dirname(STATE_DIR));
    });
});

test("on: with a token (provider's or worker's) the pooled client runs on the token, as before", async () => {
    await withSwitch("1", async () => {
        for (const [registry, workerToken] of [
            [buildRuntimeRegistry(TYPES, [credential("shared", "provider-token")], null), undefined],
            [buildRuntimeRegistry(TYPES, [credential("shared")], null), "worker-token"],
        ]) {
            const client = await pooledClient(registry, workerToken);
            assert.equal(client.options.gitHubToken, workerToken ?? "provider-token");
            assert.equal(client.options.useLoggedInUser, false);
            assert.equal(client.resolvedEnv.COPILOT_HOME, path.dirname(STATE_DIR));
        }
    });
});

// ── Copilot SDK 2 ───────────────────────────────────────────────────────────
// Sessions on SDK 2 share one pooled runtime and pass their own token, but the
// sign-in is per runtime. So a token-less session on the host's sign-in gets a
// runtime of its own (SIGNED_IN), and a session with a token never runs on it.

const V2 = COPILOT_V2_CLIENT_PREFIX;
const SIGNED_IN = V2 + COPILOT_SIGNED_IN_CLIENT_PREFIX;
const ROOT = "\0workspace-root:";
const USER_HOME = path.join(path.sep, "home", "someone", ".copilot");

/** Run `fn` with COPILOT_HOME set to a made-up user home, restoring it after. */
async function withUserHome(fn) {
    const before = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = USER_HOME;
    try { return await fn(); }
    finally {
        if (before === undefined) delete process.env.COPILOT_HOME;
        else process.env.COPILOT_HOME = before;
    }
}

const v2Manager = (registry = buildRuntimeRegistry(TYPES, [credential("shared")], null), workerToken) =>
    new SessionManager(workerToken, null, { modelProviders: registry }, STATE_DIR);
const keyOf = (manager, client) => [...manager.clients].find(([, pooled]) => pooled === client)?.[0];

/** The ordinary runtime: it cannot see the sign-in, because COPILOT_HOME is the state folder. */
function assertOrdinary(client, label) {
    assert.equal(client.connectionConfig.env.COPILOT_HOME, path.dirname(STATE_DIR), `${label}: COPILOT_HOME moves to the state folder`);
}

test("SDK 2, on: a token-less session's client runs on the host's sign-in and keeps the user's COPILOT_HOME", async () => {
    await withSwitch("1", () => withUserHome(async () => {
        const manager = v2Manager();
        const client = await manager.ensureClient(undefined, false, undefined, "v2", true);
        assert.equal(keyOf(manager, client), SIGNED_IN);
        assert.equal(client.options.useLoggedInUser, true);
        assert.equal(client.options.gitHubToken, undefined);
        assert.equal(client.connectionConfig.env.COPILOT_HOME, USER_HOME);
        assert.equal(client.connectionConfig.baseDirectory, USER_HOME, "the runtime's base directory stays the user's home");
        assert.equal(await manager.ensureClientForKey(SIGNED_IN), client);
    }));
});

test("SDK 2, off (default): a token-less session's client is the shared one, as before", async () => {
    await withSwitch(undefined, () => withUserHome(async () => {
        const manager = v2Manager();
        const client = await manager.ensureClient(undefined, false, undefined, "v2", true);
        assert.equal(keyOf(manager, client), V2);
        assertOrdinary(client, "switch off");
    }));
});

test("SDK 2, on: a session with a token uses the shared client, never the signed-in one", async () => {
    await withSwitch("1", () => withUserHome(async () => {
        const manager = v2Manager();
        const shared = await manager.ensureClient("user-token", false, undefined, "v2", false);
        assert.equal(keyOf(manager, shared), V2);
        assertOrdinary(shared, "session with a token");

        // Both exist: each key still gets its own client.
        const signedIn = await manager.ensureClient(undefined, false, undefined, "v2", true);
        assert.notEqual(signedIn, shared);
        assert.equal(await manager.ensureClient("user-token", false, undefined, "v2", false), shared);
        assert.equal(await manager.ensureClientForKey(V2), shared);
        assert.equal(await manager.ensureClientForKey(SIGNED_IN), signedIn);

        // The plain key carries no token either, but rebuilt from it the client is the ordinary one.
        manager.clients.delete(V2);
        const rebuilt = await manager.ensureClientForKey(V2);
        assert.notEqual(rebuilt, signedIn);
        assert.equal(keyOf(manager, rebuilt), V2);
        assertOrdinary(rebuilt, "rebuilt from the plain key");
    }));
});

test("SDK 2, on: a default token (worker's or provider's) means no signed-in client", async () => {
    await withSwitch("1", () => withUserHome(async () => {
        for (const [registry, workerToken] of [
            [buildRuntimeRegistry(TYPES, [credential("shared", "provider-token")], null), undefined],
            [buildRuntimeRegistry(TYPES, [credential("shared")], null), "worker-token"],
        ]) {
            const manager = v2Manager(registry, workerToken);
            const client = await manager.ensureClient(undefined, false, undefined, "v2", true);
            assert.equal(keyOf(manager, client), V2);
            assert.equal(client.options.gitHubToken, workerToken ?? "provider-token");
            assert.equal(client.options.useLoggedInUser, false);
            assertOrdinary(client, "default token");
            assert.equal(await manager.ensureClientForKey(SIGNED_IN), client, "a stale signed-in key falls back to the shared client");
        }
    }));
});

test("SDK 2, on: a workspace root keeps the signed-in and the shared client apart", async () => {
    await withSwitch("1", () => withUserHome(async () => {
        const manager = v2Manager();
        const root = path.join(path.sep, "work", "repo");
        const signedIn = await manager.ensureClient(undefined, false, root, "v2", true);
        assert.equal(keyOf(manager, signedIn), SIGNED_IN + ROOT + root);
        assert.equal(signedIn.options.useLoggedInUser, true);
        assert.equal(signedIn.connectionConfig.env.COPILOT_HOME, USER_HOME);
        assert.equal(await manager.ensureClientForKey(SIGNED_IN + ROOT + root), signedIn);
        const shared = await manager.ensureClientForKey(V2 + ROOT + root);
        assert.notEqual(shared, signedIn);
        assertOrdinary(shared, "shared client of the workspace root");
    }));
});

/**
 * A real getOrCreate on SDK 2 against fake pooled clients (they have no start(),
 * so no runtime is spawned). Returns the session's pool key, which fake took the
 * create, and the config it was given.
 */
async function openV2Session(t, { workerToken, catalogToken, registry } = {}) {
    const home = mkdtempSync(path.join(tmpdir(), "ps-signed-in-"));
    const manager = new SessionManager(workerToken, null, {
        modelProviders: registry ?? buildRuntimeRegistry(TYPES, [credential("shared")], null),
    }, home);
    manager.setFactStore({
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }),
    });
    if (catalogToken) {
        manager.setSessionCatalog({
            getSession: async (sessionId) => ({ sessionId, owner: { provider: "test", subject: "u1" } }),
            getUserGitHubCopilotKey: async () => catalogToken,
        });
    }
    const created = [];
    const fake = (name) => ({
        name,
        createSession: async (config) => {
            created.push({ name, config });
            mkdirSync(path.join(home, config.sessionId), { recursive: true });
            return { disconnect: async () => {} };
        },
        resumeSession: async () => { throw new Error("not expected"); },
        deleteSession: async () => {},
    });
    manager.clients.set(V2, fake("shared"));
    manager.clients.set(SIGNED_IN, fake("signed-in"));
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        rmSync(home, { recursive: true, force: true });
    });
    await manager.getOrCreate("s1", {
        model: "shared-copilot:claude-sonnet-5", copilotSdkVersion: "v2", ignoreCopilotSdkEnvOverride: true,
    }, { turnIndex: 0 });
    const poolKey = manager.sessionClientKeys.get("s1");
    assert.equal(created.length, 1);
    assert.equal(manager.clients.get(poolKey)?.name, created[0].name, "the recorded pool key is the client the session runs on");
    return { poolKey, client: created[0].name, config: created[0].config, home };
}

test("SDK 2, off (default): a GitHub Copilot turn with no token is refused, as before", async (t) => {
    // Off, the registry drops the token-less provider; build it with the switch on to reach the guard itself.
    const registry = await withSwitch("1", () => buildRuntimeRegistry(TYPES, [credential("shared")], null));
    await withSwitch(undefined, () => assert.rejects(openV2Session(t, { registry }), { code: "GHCP_KEY_MISSING" }));
});

test("SDK 2, on: a token-less session opens on the signed-in client and names the state folder as configDirectory", async (t) => {
    await withSwitch("1", async () => {
        const opened = await openV2Session(t);
        assert.equal(opened.poolKey, SIGNED_IN);
        assert.equal(opened.client, "signed-in");
        assert.equal(opened.config.configDirectory, path.dirname(opened.home));
        assert.equal(opened.config.github?.token, undefined);
    });
});

test("SDK 2, on: a session with a token, or on a worker with a default token, opens on the shared client", async (t) => {
    await withSwitch("1", async () => {
        for (const options of [{ catalogToken: "user-token" }, { workerToken: "worker-token" }]) {
            const opened = await openV2Session(t, options);
            assert.equal(opened.poolKey, V2, JSON.stringify(options));
            assert.equal(opened.client, "shared");
            assert.equal(Object.hasOwn(opened.config, "configDirectory"), false);
            assert.equal(opened.config.github?.token, options.catalogToken);
        }
    });
});
