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
 * and only when there is no token; a token, when there is one, wins.
 *
 * Run: node --test test/unit/copilot-signed-in-user.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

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

test("on: a token-less client on Copilot SDK 2 ignores the switch and moves COPILOT_HOME as before", async () => {
    await withSwitch("1", async () => {
        const manager = new SessionManager(undefined, null, { modelProviders: buildRuntimeRegistry(TYPES, [credential("shared")], null) }, STATE_DIR);
        const client = await manager.ensureClient(undefined, false, undefined, "v2");
        assert.equal(client.connectionConfig.env.COPILOT_HOME, path.dirname(STATE_DIR));
        assert.notEqual(client.options?.github?.useLoggedInUser, true);
    });
});
