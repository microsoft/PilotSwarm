/**
 * Identity sessions — the complete token profile is required wherever a token
 * is sealed, opened or sent.
 *
 * The tenant, the client, the live switch, the pinned key and the dedicated
 * vault identity are all required settings, and a token is only ever asked for
 * a configured token resource (PILOTSWARM_IDENTITY_TOKEN_RESOURCES). A
 * missing or malformed one refuses with a fixed code before any vault call: no
 * key provider is built, no tool is registered, and a warm stored token is never
 * opened or used. Key versions are parsed strictly and the projected vault
 * tenant must be a canonical GUID. Synthetic values only.
 *
 * Run: node --test test/unit/identity-token-profile-config.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as cryptoModule from "../../dist/identity-token-crypto.js";
import * as brokerModule from "../../dist/identity-token-broker.js";
import * as toolModule from "../../dist/identity-user-fetch.js";
import { guardIdentitySessionToolHandlers } from "../../dist/identity-sessions.js";
import { resolveIdentityTokenResources } from "../../dist/identity-token-resources.js";
import {
    createFixtureKeyProvider,
    fixtureKeyProviderEnv,
    fixtureVault,
    resetFixtureVault,
    FIXTURE_KEY_VERSION,
    FIXTURE_RESOURCE,
    FIXTURE_RESOURCE_HOST,
    FIXTURE_RESOURCE_KEY,
    FIXTURE_RESOURCES_JSON,
    FIXTURE_TENANT_ID, BEARER_CREDENTIAL, storedBearerCredential } from "../support/identity-token-fixture.mjs";
import { useRunAsMeRegistry } from "../helpers/identity-registry.mjs";

useRunAsMeRegistry();

const missing = (name) => () => assert.fail(`the SDK does not export ${name}`);
const identityTokenConfigFromEnv = cryptoModule.identityTokenConfigFromEnv ?? missing("identityTokenConfigFromEnv");
const { keyProviderFromEnv, sealIdentityToken } = cryptoModule;
const { createIdentityTokenBroker } = brokerModule;

/**
 * The worker's user-token delegation applied to a stand-in application tool that declares the user credential, as a
 * Run-as-me session runs it (through the guard). No delegation means no tool, exactly as before.
 */
function createIdentityTokenTools({ catalog, env, log }) {
    const delegation = toolModule.createIdentityUserDelegation({ catalog, env, log });
    if (!delegation) return [];
    const url = `https://${FIXTURE_RESOURCE_HOST}/contoso/me`;
    const tool = {
        name: "example_rest",
        identityCredential: "user",
        handler: async () => {
            const ctx = globalThis[Symbol.for("pilotswarm.identityToolContext")]?.getStore?.();
            try {
                const res = await ctx.userFetch({ audience: FIXTURE_RESOURCE, describe: { routeTemplate: "/{account}/me", target: "contoso", readOnly: true } }, url);
                return { status: res.status, ok: res.ok, body: await res.json() };
            } catch (e) {
                return { resultType: "failure", textResultForLlm: e.message };
            }
        },
    };
    toolModule.attachIdentityToolDelegates([tool], delegation);
    return guardIdentitySessionToolHandlers([tool]);
}

const CANARY = "eyJ0eXAiOiJKV1QifQ.eyJzY3AiOiJ2c28uY29kZSB2c28ud29yayJ9.CANARY-profile-config-canary-sig";
const OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });
const TREE = "root-1";
const V2 = "fedcba9876543210fedcba9876543210";

/** The full trusted-worker settings with the identity flag (synthetic). */
const fullEnv = () => ({ PILOTSWARM_IDENTITY_SESSIONS: "1", ...fixtureKeyProviderEnv() });

/** The partial settings a misconfigured portal or worker could run with. */
const PARTIAL = [
    ["tenant missing", { PILOTSWARM_IDENTITY_TOKEN_TENANT_ID: undefined }, "IDENTITY_TOKEN_PROFILE_UNCONFIGURED"],
    ["tenant invalid", { PILOTSWARM_IDENTITY_TOKEN_TENANT_ID: "contoso.onmicrosoft.com" }, "IDENTITY_TOKEN_PROFILE_UNCONFIGURED"],
    ["client missing", { PILOTSWARM_IDENTITY_TOKEN_CLIENT_ID: undefined }, "IDENTITY_TOKEN_PROFILE_UNCONFIGURED"],
    ["client invalid", { PILOTSWARM_IDENTITY_TOKEN_CLIENT_ID: "00000000-0000-4000-8000-00000000000Z" }, "IDENTITY_TOKEN_PROFILE_UNCONFIGURED"],
    ["live off", { PILOTSWARM_IDENTITY_TOKEN_LIVE: "0" }, "IDENTITY_TOKEN_LIVE_DISABLED"],
    ["key provider missing", { PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER: undefined }, "IDENTITY_TOKEN_KEY_PROVIDER_MISSING"],
    ["vault host missing", { PILOTSWARM_IDENTITY_TOKEN_KEY_VAULT_HOST: undefined }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
    ["key name missing", { PILOTSWARM_IDENTITY_TOKEN_KEY_NAME: undefined }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
    ["key versions missing", { PILOTSWARM_IDENTITY_TOKEN_KEY_VERSIONS: undefined }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
    ["key versions with an empty entry", { PILOTSWARM_IDENTITY_TOKEN_KEY_VERSIONS: `${FIXTURE_KEY_VERSION},` }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
    ["key id missing", { PILOTSWARM_IDENTITY_TOKEN_KEY_ID: undefined }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
    ["portal vault identity missing", { PILOTSWARM_IDENTITY_PORTAL_VAULT_CLIENT_ID: undefined }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
    ["worker vault identity missing", { PILOTSWARM_IDENTITY_WORKER_VAULT_CLIENT_ID: undefined }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
    ["vault tenant not canonical", { AZURE_TENANT_ID: "-".repeat(36) }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
];

function apply(env, change) {
    for (const [name, value] of Object.entries(change)) {
        if (value === undefined) delete env[name];
        else env[name] = value;
    }
    return env;
}

function codeOf(fn) {
    try { fn(); } catch (error) { return error?.code ?? "NO_CODE"; }
    return null;
}

/** Intercept calls to the fictional resource host (the fixture already answers Entra and the fake vault). */
const apiCalls = [];
fixtureKeyProviderEnv(); // installs the fixture's Entra and vault answers first
const baseFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
    const url = String(typeof input === "string" ? input : input?.url ?? input);
    if (url.startsWith(`https://${FIXTURE_RESOURCE_HOST}/`)) {
        apiCalls.push(url);
        return new Response(JSON.stringify({ user: { id: "user-alice", displayName: "Alice" } }),
            { status: 200, headers: { "content-type": "application/json" } });
    }
    return baseFetch(input, init);
};

function memoryStore() {
    const tokens = new Map();
    const k = (root, resource, owner) => JSON.stringify([root, resource, owner.provider, owner.subject]);
    return {
        tokens,
        async getStoredToken(root, resource, owner) { const row = tokens.get(k(root, resource, owner)); return row ? { ...row, generation: 0, ownerGeneration: 0 } : null; },
        async isCurrent({ generation, ownerGeneration }) { return generation === 0 && ownerGeneration === 0; },
        async putStoredToken(row) { tokens.set(k(row.rootSessionId, row.resource, row.owner), { envelope: row.envelope, expiresAt: row.expiresAt }); return true; },
        async revokeStoredToken(root, resource, owner) { return tokens.delete(k(root, resource, owner)); },
        async evictStoredToken({ rootSessionId, resource, owner, generation, envelope }) {
            const row = tokens.get(k(rootSessionId, resource, owner));
            if (!row || generation !== 0 || JSON.stringify(row.envelope) !== JSON.stringify(envelope)) return false;
            return tokens.delete(k(rootSessionId, resource, owner));
        },
        async createRequest() { return { generation: 0, ownerGeneration: 0 }; },
        async takeHandoff() { return null; },
        async getRequest() { return null; },
        async getStop() { return { stopped: false, generation: 0 }; },
    };
}

/** A store whose token store already holds a sealed token for the tree (sealed with the full settings). */
async function warmStore() {
    const store = memoryStore();
    const envelope = await sealIdentityToken(createFixtureKeyProvider(), {
        purpose: "cache", rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, ownerProvider: OWNER.provider, ownerSubject: OWNER.subject,
    }, CANARY, storedBearerCredential());
    store.tokens.set(JSON.stringify([TREE, FIXTURE_RESOURCE_KEY, OWNER.provider, OWNER.subject]), { envelope, expiresAt: Date.now() + 3_600_000 });
    return store;
}

function wiringCatalog(store) {
    const events = [];
    return {
        events,
        identityTokenStore: () => store,
        recordEvents: async (sessionId, evs) => { events.push({ sessionId, evs }); },
        getSessionIdentity: async () => ({ mode: "user", rootSessionId: TREE, provider: OWNER.provider, subject: OWNER.subject, identity: "user", binding: "owner-token-broker" }),
    };
}

const resultText = (result) => String(result?.textResultForLlm ?? JSON.stringify(result));

test("PC-01 the complete profile is one validated, frozen configuration", () => {
    const config = identityTokenConfigFromEnv(fullEnv());
    assert.ok(Object.isFrozen(config), "frozen");
    assert.equal(config.providers.entra.tenantId, FIXTURE_TENANT_ID);
    assert.deepEqual(Object.keys(config).sort(), ["keyId", "pins", "providers"], "the token configuration holds only the provider settings and the key");
    assert.deepEqual([...config.pins.versions], [FIXTURE_KEY_VERSION]);
    for (const [name, change, code] of PARTIAL) {
        assert.equal(codeOf(() => identityTokenConfigFromEnv(apply(fullEnv(), change))), code, name);
    }
});

test("PC-02 key versions are parsed strictly: an empty or malformed entry refuses with no vault call", () => {
    const good = keyProviderFromEnv({ ...fullEnv(), PILOTSWARM_IDENTITY_TOKEN_KEY_VERSIONS: `${FIXTURE_KEY_VERSION},${V2}` });
    assert.ok(cryptoModule.isAuthenticIdentityTokenKeyProvider(good), "two valid versions build a provider");
    for (const versions of [`${FIXTURE_KEY_VERSION},`, `,${FIXTURE_KEY_VERSION}`, `${FIXTURE_KEY_VERSION},,${V2}`,
        `${FIXTURE_KEY_VERSION}, ,${V2}`, `${FIXTURE_KEY_VERSION},BAD`, ` , `]) {
        resetFixtureVault();
        const code = codeOf(() => keyProviderFromEnv({ ...fullEnv(), PILOTSWARM_IDENTITY_TOKEN_KEY_VERSIONS: versions }));
        assert.equal(code, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED", JSON.stringify(versions));
        assert.deepEqual(fixtureVault.calls, [], `${JSON.stringify(versions)}: no vault call`);
    }
});

test("PC-03 the projected vault tenant must be a canonical GUID; a look-alike refuses before any Entra call", () => {
    for (const tenant of ["-".repeat(36), "0000000-00000-4000-8000-000000000001", "00000000000040008000000000000001----",
        "0000000g-0000-4000-8000-000000000001", ` ${"-".repeat(35)}`]) {
        resetFixtureVault();
        const code = codeOf(() => keyProviderFromEnv({ ...fullEnv(), AZURE_TENANT_ID: tenant }));
        assert.equal(code, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED", JSON.stringify(tenant));
        assert.deepEqual(fixtureVault.calls, [], `${JSON.stringify(tenant)}: no Entra or vault call`);
    }
    assert.ok(cryptoModule.isAuthenticIdentityTokenKeyProvider(keyProviderFromEnv(fullEnv())), "a canonical tenant builds a provider");
});

test("PC-04 no key provider is built from a partial profile", () => {
    for (const [name, change, code] of PARTIAL) {
        if (code === "IDENTITY_TOKEN_KEY_PROVIDER_MISSING") continue; // no provider configured answers null
        resetFixtureVault();
        assert.equal(codeOf(() => keyProviderFromEnv(apply(fullEnv(), change))), code, name);
        assert.deepEqual(fixtureVault.calls, [], `${name}: no vault call`);
    }
});

test("PC-05 the worker registers no tool from a partial profile and logs only the fixed code", () => {
    const names = (tools) => tools.map((tool) => tool.name);
    assert.deepEqual(names(createIdentityTokenTools({ catalog: wiringCatalog(memoryStore()), env: fullEnv(), log: () => {} })),
        ["example_rest"], "positive control");
    const fixed = /^\[identity\] user-token delegation not enabled: [A-Za-z_ .]+$/;
    for (const [name, change, code] of [...PARTIAL, ["resources missing", { PILOTSWARM_IDENTITY_TOKEN_RESOURCES: undefined }, null],
        ["resources malformed", { PILOTSWARM_IDENTITY_TOKEN_RESOURCES: "{not json" }, "IDENTITY_TOKEN_RESOURCE_INVALID"]]) {
        const logs = [];
        const tools = createIdentityTokenTools({ catalog: wiringCatalog(memoryStore()), env: apply(fullEnv(), change), log: (m) => logs.push(m) });
        assert.deepEqual(names(tools), [], name);
        assert.ok(logs.length > 0 && logs.every((line) => fixed.test(line)), `${name}: only a fixed line is logged`);
        if (code && code !== "IDENTITY_TOKEN_KEY_PROVIDER_MISSING") assert.ok(logs.some((line) => line.endsWith(`: ${code}`)), `${name}: logs ${code}`);
    }
});

test("PC-06 a warm stored token is never opened or used when the worker's profile becomes partial", async () => {
    // Positive control: with the full profile the stored token is opened and sent once.
    {
        const env = fullEnv();
        const [tool] = createIdentityTokenTools({ catalog: wiringCatalog(await warmStore()), env, log: () => {} });
        resetFixtureVault();
        apiCalls.length = 0;
        const result = await tool.handler({}, { sessionId: TREE });
        assert.notEqual(result?.resultType, "failure", resultText(result));
        assert.ok(fixtureVault.calls.includes("unwrapkey"), "the stored token was opened");
        assert.equal(apiCalls.length, 1, "the call was sent");
    }
    for (const [name, change, code] of PARTIAL) {
        const env = fullEnv();
        const [tool] = createIdentityTokenTools({ catalog: wiringCatalog(await warmStore()), env, log: () => {} });
        assert.ok(tool, `${name}: registered with the full profile`);
        apply(env, change);
        resetFixtureVault();
        apiCalls.length = 0;
        const result = await tool.handler({}, { sessionId: TREE });
        assert.equal(result?.resultType, "failure", `${name}: refused`);
        assert.match(resultText(result), new RegExp(`^${code}:`), name);
        assert.ok(!fixtureVault.calls.includes("unwrapkey"), `${name}: the stored token was not opened`);
        assert.equal(apiCalls.length, 0, `${name}: nothing was sent`);
        assert.ok(!resultText(result).includes(CANARY));
    }
    // The resource removed from the worker's settings after registration: the audience is unknown, nothing is opened or sent.
    {
        const env = fullEnv();
        const [tool] = createIdentityTokenTools({ catalog: wiringCatalog(await warmStore()), env, log: () => {} });
        apply(env, { PILOTSWARM_IDENTITY_TOKEN_RESOURCES: undefined });
        resetFixtureVault();
        apiCalls.length = 0;
        const result = await tool.handler({}, { sessionId: TREE });
        assert.equal(result?.resultType, "failure", "resources removed: refused");
        assert.match(resultText(result), /^IDENTITY_TOKEN_RESOURCE_UNKNOWN:/);
        assert.ok(!fixtureVault.calls.includes("unwrapkey"), "resources removed: the stored token was not opened");
        assert.equal(apiCalls.length, 0, "resources removed: nothing was sent");
    }
});

test("PC-07 the broker refuses before opening a warm stored token when its profile is partial", async () => {
    const resources = resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON });
    const full = createIdentityTokenBroker({ store: await warmStore(), keyProvider: createFixtureKeyProvider(), resources,
        recordEvent: async () => {}, env: fullEnv() });
    resetFixtureVault();
    const ok = await full.getToken({ sessionId: TREE, rootSessionId: TREE, owner: OWNER, resourceKey: FIXTURE_RESOURCE_KEY, action: "x", agent: "a" });
    assert.equal(ok.token.reveal(), CANARY, "positive control: the stored token is opened");
    for (const [name, change, code] of PARTIAL) {
        const broker = createIdentityTokenBroker({ store: await warmStore(), keyProvider: createFixtureKeyProvider(), resources,
            recordEvent: async () => {}, env: apply(fullEnv(), change) });
        resetFixtureVault();
        let err;
        try { await broker.getToken({ sessionId: TREE, rootSessionId: TREE, owner: OWNER, resourceKey: FIXTURE_RESOURCE_KEY, action: "x", agent: "a" }); } catch (e) { err = e; }
        assert.equal(err?.code, code, name);
        assert.ok(!fixtureVault.calls.includes("unwrapkey"), `${name}: the stored token was not opened`);
    }
});

test("PC-08 a broker given no settings reads the process settings and refuses when they are absent", async () => {
    const saved = {};
    for (const name of Object.keys(fullEnv())) { saved[name] = process.env[name]; delete process.env[name]; }
    try {
        const broker = createIdentityTokenBroker({ store: await warmStore(), keyProvider: createFixtureKeyProvider(),
            resources: resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON }), recordEvent: async () => {} });
        resetFixtureVault();
        let err;
        try { await broker.getToken({ sessionId: TREE, rootSessionId: TREE, owner: OWNER, resourceKey: FIXTURE_RESOURCE_KEY, action: "x", agent: "a" }); } catch (e) { err = e; }
        assert.match(String(err?.code), /^IDENTITY_TOKEN_(KEY_PROVIDER_MISSING|PROFILE_UNCONFIGURED|LIVE_DISABLED)$/);
        assert.ok(!fixtureVault.calls.includes("unwrapkey"), "the stored token was not opened");
    } finally {
        for (const [name, value] of Object.entries(saved)) if (value !== undefined) process.env[name] = value;
    }
});
