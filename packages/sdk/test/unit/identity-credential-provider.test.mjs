/**
 * Identity sessions: the provider-neutral credential core, exercised with a fake provider only.
 *
 * Core (registry, resources, userFetch, redaction) must work for any registered delegated credential provider and
 * must refuse a target whose provider is missing or unregistered. The one built-in provider is checked separately at
 * the end: its subject is the token's `oid`, and it never attaches a credential it does not support.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fixtureKeyProviderEnv } from "../support/identity-token-fixture.mjs";

const core = () => import("../../dist/identity-credential-provider.js");
const resourcesMod = () => import("../../dist/identity-token-resources.js");
const userFetchMod = () => import("../../dist/identity-user-fetch.js");
const redaction = () => import("../../dist/identity-secret-redaction.js");
const builtins = () => import("../../dist/identity-providers/index.js");

const CANARY = "FAKECRED-5be1c0ffee";
const HOST = "svc.fake.test";
const OWNER = Object.freeze({ provider: "fake", subject: "user-1" });

/** A provider that knows nothing of any real issuer: it names targets by `service` and sends `X-Fake-Credential`. */
function fakeProvider(overrides = {}) {
    const calls = { apply: [], recheck: [] };
    const provider = {
        id: "fake",
        delegated: true,
        resolveTarget(key, value) {
            const service = typeof value.service === "string" ? value.service : "";
            if (!service) throw Object.assign(new Error("no service"), { code: "IDENTITY_TOKEN_RESOURCE_INVALID" });
            return { resource: service, scope: `fake:${service}`, audiences: [service], request: { service } };
        },
        checkConfig() { return { ok: true }; },
        async acceptHandoff(target, value, owner) {
            return { issuer: "fake", subject: owner.subject, expiresAt: Date.now() + 60_000, credential: { kind: "bearer", token: value } };
        },
        recheck(stored) { calls.recheck.push(stored); },
        async apply(req, cred, target) {
            calls.apply.push({ cred, target });
            const headers = new Headers(req.headers);
            headers.set("x-fake-credential", cred.token);
            return new Request(req, { headers });
        },
        redactionPatterns: [/FAKECRED-[a-z0-9]+/g],
        renewWindowSeconds: 30,
        ...overrides,
    };
    return { provider, calls };
}

/** A broker grant as the broker returns it: the sealed payload plus its provider-bound metadata. */
const boundGrant = async () => {
    const { encodeDelegatedCredential } = await core();
    const encoded = encodeDelegatedCredential("fake", { kind: "bearer", token: CANARY });
    return { token: encoded.payload, credential: encoded.metadata, expiresAt: Date.now() + 60_000, lease: { id: "l" } };
};

const envWith = (resources) => ({ ...fixtureKeyProviderEnv(), PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify(resources) });

test("CORE-01 the registry: an empty registry refuses, a duplicate id refuses, an unknown id refuses, a malformed provider refuses", async () => {
    const { createDelegatedCredentialRegistry, IDENTITY_TOKEN_PROVIDER_UNKNOWN } = await core();
    const registry = createDelegatedCredentialRegistry();
    assert.throws(() => registry.checkConfig({}), { code: IDENTITY_TOKEN_PROVIDER_UNKNOWN }, "no provider registered");
    const { provider } = fakeProvider();
    registry.register(provider);
    assert.equal(registry.register(provider), provider, "registering the same provider again is a no-op");
    assert.throws(() => registry.register(fakeProvider().provider), { code: IDENTITY_TOKEN_PROVIDER_UNKNOWN }, "another provider with the same id");
    assert.throws(() => registry.get("other"), { code: IDENTITY_TOKEN_PROVIDER_UNKNOWN });
    assert.throws(() => registry.get(undefined), { code: IDENTITY_TOKEN_PROVIDER_UNKNOWN });
    assert.throws(() => registry.register({ ...fakeProvider().provider, id: "Bad Id" }), { code: IDENTITY_TOKEN_PROVIDER_UNKNOWN });
    assert.throws(() => registry.register({ ...fakeProvider().provider, id: "nodeleg", delegated: false }), { code: IDENTITY_TOKEN_PROVIDER_UNKNOWN });
    assert.deepEqual(registry.ids(), ["fake"]);
    assert.deepEqual({ ...registry.checkConfig({}) }, { fake: { ok: true } });
});

test("CORE-02 every target names a registered provider: missing or unregistered refuses at startup; the provider resolves the rest", async () => {
    const { createDelegatedCredentialRegistry, IDENTITY_TOKEN_PROVIDER_UNKNOWN } = await core();
    const { resolveIdentityTokenResources, credentialTargetOf } = await resourcesMod();
    const registry = createDelegatedCredentialRegistry();
    registry.register(fakeProvider().provider);
    const resolve = (r) => resolveIdentityTokenResources(envWith(r), { providers: registry });
    assert.throws(() => resolve({ svc: { service: "svc" } }), { code: "IDENTITY_TOKEN_RESOURCE_INVALID" }, "no provider named");
    assert.throws(() => resolve({ svc: { provider: "", service: "svc" } }), { code: "IDENTITY_TOKEN_RESOURCE_INVALID" }, "empty provider");
    assert.throws(() => resolve({ svc: { provider: "entra", service: "svc" } }), { code: IDENTITY_TOKEN_PROVIDER_UNKNOWN }, "a provider this registry lacks");
    assert.throws(() => resolve({ svc: { provider: "fake" } }), /no service/, "the provider validates its own fields");
    const svc = resolve({ svc: { provider: "fake", displayName: "Fake Service", service: "svc" } }).svc;
    assert.equal(svc.provider, "fake");
    assert.equal(svc.scope, "fake:svc");
    assert.deepEqual(credentialTargetOf(svc, [HOST]), { provider: "fake", key: "svc", request: { service: "svc" }, hosts: [HOST] });
    const duplicate = () => resolve({
        one: { provider: "fake", service: "shared" },
        two: { provider: "fake", service: "shared" },
    });
    assert.throws(duplicate, /more than one resource\/provider/, "overlapping audience refuses configuration");
});

test("CORE-02b exact relay resource binding refuses an audience that belongs to another resource", async () => {
    const { createDelegatedCredentialRegistry } = await core();
    const { createIdentityUserFetch } = await userFetchMod();
    const registry = createDelegatedCredentialRegistry();
    registry.register(fakeProvider().provider);
    const userFetch = createIdentityUserFetch({
        providers: registry,
        broker: {
            getToken: async () => { throw new Error("must not request the wrong target"); },
            assertCurrent: async () => {},
        },
        resolveIdentity: async () => ({ mode: "user", rootSessionId: "root-1", ...OWNER }),
        env: envWith({
            one: { provider: "fake", service: "one" },
            two: { provider: "fake", service: "two" },
        }),
        fetch: async () => { throw new Error("must not send"); },
        log: () => {},
    })({ durableSessionId: "root-1", toolName: "fake_rest" });
    await assert.rejects(
        userFetch({ audience: "two", resourceKey: "one" }, `https://${HOST}/x`),
        { code: "IDENTITY_TOKEN_RESOURCE_UNKNOWN" },
    );
});

test("CORE-03 userFetch attaches the credential only through the owning provider: core adds no Authorization header of its own", async () => {
    const { createDelegatedCredentialRegistry } = await core();
    const { createIdentityUserFetch } = await userFetchMod();
    const registry = createDelegatedCredentialRegistry();
    const { provider, calls } = fakeProvider();
    registry.register(provider);
    const sent = [];
    const userFetch = createIdentityUserFetch({
        providers: registry,
        broker: { getToken: async () => boundGrant(), assertCurrent: async () => {} },
        resolveIdentity: async () => ({ mode: "user", rootSessionId: "root-1", ...OWNER }),
        env: envWith({ svc: { provider: "fake", displayName: "Fake Service", service: "svc" } }),
        fetch: async (url, init) => { sent.push({ url: String(url), headers: new Headers(init?.headers) }); return new Response("{}", { status: 200 }); },
        log: () => {},
    })({ durableSessionId: "root-1", toolName: "fake_rest" });
    const res = await userFetch({ audience: "svc", describe: { routeTemplate: "/x", target: "x", readOnly: true } }, `https://${HOST}/x`);
    assert.equal(res.status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].headers.get("x-fake-credential"), CANARY, "the provider attached its credential");
    assert.equal(sent[0].headers.get("authorization"), null, "core adds no Authorization header");
    assert.equal(calls.apply.length, 1);
    assert.deepEqual(calls.apply[0].cred, { kind: "bearer", token: CANARY });
    assert.deepEqual(calls.apply[0].target, { provider: "fake", key: "svc", request: { service: "svc" }, hosts: [HOST] });
});

test("CORE-04 a provider that refuses to apply sends nothing; the refusal carries no credential", async () => {
    const { createDelegatedCredentialRegistry, credentialUnsupported } = await core();
    const { createIdentityUserFetch } = await userFetchMod();
    const registry = createDelegatedCredentialRegistry();
    registry.register(fakeProvider({ async apply() { throw credentialUnsupported(); } }).provider);
    const sent = [];
    const userFetch = createIdentityUserFetch({
        providers: registry,
        broker: { getToken: async () => boundGrant(), assertCurrent: async () => {} },
        resolveIdentity: async () => ({ mode: "user", rootSessionId: "root-1", ...OWNER }),
        env: envWith({ svc: { provider: "fake", service: "svc" } }),
        fetch: async (url) => { sent.push(String(url)); return new Response("{}"); },
        log: () => {},
    })({ durableSessionId: "root-1", toolName: "fake_rest" });
    let err;
    try { await userFetch({ audience: "svc", describe: { routeTemplate: "/x", target: "x", readOnly: true } }, `https://${HOST}/x`); } catch (e) { err = e; }
    assert.ok(err, "refused");
    assert.equal(err.code, "IDENTITY_TOKEN_CREDENTIAL_UNSUPPORTED");
    assert.ok(!String(err.message).includes(CANARY));
    assert.equal(sent.length, 0, "nothing sent");
});

test("CORE-04b PRV-05 an async provider config check is refused at startup; its delayed denial is never observed later", async () => {
    const { createDelegatedCredentialRegistry, requireSynchronousPolicyResult } = await core();
    const registry = createDelegatedCredentialRegistry();
    let settled = 0;
    registry.register(fakeProvider({
        async checkConfig() { await new Promise((r) => setTimeout(r, 10)); settled += 1; throw new Error("config denied"); },
    }).provider);
    assert.throws(() => registry.checkConfig({}), { code: "IDENTITY_TOKEN_POLICY_ASYNC" });
    assert.equal(requireSynchronousPolicyResult(undefined), undefined);
    assert.deepEqual(requireSynchronousPolicyResult({ ok: true }), { ok: true });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(settled, 1);
});

test("PRV-03 legacy admission: a metadata-free value is bearer only for a provider that accepts bearer and admits it for this target", async () => {
    const { decodeDelegatedCredential } = await core();
    const admitted = [];
    const admit = (credential) => { admitted.push(credential); };
    assert.throws(() => decodeDelegatedCredential(CANARY, "fake", ["bearer"]), { code: "IDENTITY_TOKEN_CREDENTIAL_UNSUPPORTED" }, "no admission hook");
    assert.throws(() => decodeDelegatedCredential(CANARY, "fake", ["custom-header"], undefined, admit),
        { code: "IDENTITY_TOKEN_CREDENTIAL_UNSUPPORTED" }, "a provider that does not accept bearer never gets a legacy bearer");
    assert.equal(admitted.length, 0, "the hook is not asked when the kind is refused");
    assert.throws(() => decodeDelegatedCredential(CANARY, "fake", ["bearer"], undefined, () => { throw new Error("not this target"); }));
    assert.throws(() => decodeDelegatedCredential(CANARY, "fake", ["bearer"], undefined, async () => {}), { code: "IDENTITY_TOKEN_POLICY_ASYNC" });
    assert.deepEqual(decodeDelegatedCredential(CANARY, "fake", ["bearer"], undefined, admit).credential, { kind: "bearer", token: CANARY });
    assert.deepEqual(admitted, [{ kind: "bearer", token: CANARY }]);
});

test("PRV-03 the Entra provider admits a legacy bearer only when its token audience is this target's", async () => {
    const { createEntraDelegatedCredentialProvider } = await builtins();
    const entra = createEntraDelegatedCredentialProvider();
    const jwt = (claims) => [
        Buffer.from(JSON.stringify({ typ: "JWT", alg: "none" })).toString("base64url"),
        Buffer.from(JSON.stringify(claims)).toString("base64url"),
        "sig",
    ].join(".");
    const target = { provider: "entra", key: "svc", resource: "api://svc", audiences: ["api://svc", "11111111-1111-1111-1111-111111111111"], request: {}, hosts: [HOST] };
    assert.equal(typeof entra.admitLegacyBearer, "function");
    for (const aud of ["api://svc", "api://svc/", "11111111-1111-1111-1111-111111111111", ["api://other", "api://svc"]]) {
        assert.doesNotThrow(() => entra.admitLegacyBearer({ kind: "bearer", token: jwt({ aud, scp: "x" }) }, target), JSON.stringify(aud));
    }
    for (const token of [jwt({ aud: "api://other", scp: "x" }), jwt({ scp: "x" }), CANARY]) {
        assert.throws(() => entra.admitLegacyBearer({ kind: "bearer", token }, target), token);
    }
    assert.throws(() => entra.admitLegacyBearer({ kind: "custom-header", value: "x" }, target));
});

test("PRV-04 the approval binding covers the authorized destinations: hosts and audiences, in any order", async () => {
    const { identityTokenTargetBinding } = await resourcesMod();
    const base = { provider: "fake", key: "svc", displayName: "S", resource: "svc", scope: "fake:svc", audiences: ["svc", "alt"], request: { service: "svc" }, hosts: ["a.fake.test", "b.fake.test"] };
    const bound = identityTokenTargetBinding(base);
    assert.equal(identityTokenTargetBinding({ ...base, hosts: ["b.fake.test", "a.fake.test"], audiences: ["alt", "svc"] }), bound, "order does not matter");
    assert.notEqual(identityTokenTargetBinding({ ...base, hosts: ["a.fake.test", "evil.fake.test"] }), bound, "a new destination host");
    assert.notEqual(identityTokenTargetBinding({ ...base, hosts: ["a.fake.test"] }), bound, "a removed destination host");
    assert.notEqual(identityTokenTargetBinding({ ...base, audiences: ["svc", "other"] }), bound, "a changed audience");
});

test("PRV-05 the Entra provider refuses an asynchronous or false result from its config and portal settings checks", async () => {
    const { createEntraDelegatedCredentialProvider } = await builtins();
    const { fixtureProfileEnv } = await import("../support/identity-token-fixture.mjs");
    const env = fixtureProfileEnv();
    const accept = async () => { throw new Error("unused"); };
    let late = 0;
    const delayed = async () => { await new Promise((r) => setTimeout(r, 5)); late += 1; throw new Error("denied later"); };
    assert.throws(() => createEntraDelegatedCredentialProvider({ checkConfig: delayed }).checkConfig(env), { code: "IDENTITY_TOKEN_POLICY_ASYNC" });
    assert.throws(() => createEntraDelegatedCredentialProvider({ acceptHandoff: accept, checkPortalSettings: delayed }).portal.checkSettings({}, env),
        { code: "IDENTITY_TOKEN_POLICY_ASYNC" });
    assert.throws(() => createEntraDelegatedCredentialProvider({ checkConfig: () => false }).checkConfig(env));
    assert.throws(() => createEntraDelegatedCredentialProvider({ acceptHandoff: accept, checkPortalSettings: () => false }).portal.checkSettings({}, env));
    assert.doesNotThrow(() => createEntraDelegatedCredentialProvider({ checkConfig: () => {} }).checkConfig(env));
    assert.doesNotThrow(() => createEntraDelegatedCredentialProvider({ acceptHandoff: accept, checkPortalSettings: () => {} }).portal.checkSettings({}, env));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(late, 2, "the delayed denials settled after the refusals, unobserved");
});

test("CORE-05 a registered provider's redaction patterns apply to every redacted sink", async () => {
    const { createDelegatedCredentialRegistry } = await core();
    const { redactIdentitySecrets, REDACTED } = await redaction();
    const registry = createDelegatedCredentialRegistry();
    registry.register(fakeProvider().provider);
    const out = redactIdentitySecrets(`value=${CANARY} done`);
    assert.ok(!out.includes(CANARY), out);
    assert.ok(out.includes(REDACTED));
});

test("ENTRA-01 the built-in Entra provider: the subject is the token oid, and a non-bearer credential is never attached", async () => {
    const { createDelegatedCredentialRegistry, IDENTITY_TOKEN_CREDENTIAL_UNSUPPORTED } = await core();
    const { registerBuiltinDelegatedCredentialProviders, entraSubjectOf, ENTRA_PROVIDER_ID } = await builtins();
    assert.equal(entraSubjectOf({ oid: "oid-alice", sub: "sub-alice", tid: "t" }), "oid-alice");
    assert.equal(entraSubjectOf({ sub: "sub-alice" }), "", "never falls back to sub");
    const registry = createDelegatedCredentialRegistry();
    const env = { PILOTSWARM_IDENTITY_CREDENTIAL_PROVIDERS: "entra" };
    registerBuiltinDelegatedCredentialProviders(registry, env);
    registerBuiltinDelegatedCredentialProviders(registry, env);
    assert.deepEqual(registry.ids(), [ENTRA_PROVIDER_ID]);
    const entra = registry.get(ENTRA_PROVIDER_ID);
    assert.equal(Object.hasOwn(entra, "acceptHandoff"), false, "handoff exists only on the portal half");
    const target = { provider: ENTRA_PROVIDER_ID, key: "k", request: {}, hosts: [HOST] };
    const applied = await entra.apply(new Request(`https://${HOST}/`), { kind: "bearer", token: CANARY }, target);
    assert.equal(applied.headers.get("authorization"), `Bearer ${CANARY}`);
    for (const cred of [{ kind: "cookie", token: CANARY }, { kind: "bearer", token: "" }, null]) {
        await assert.rejects(entra.apply(new Request(`https://${HOST}/`), cred, target), { code: IDENTITY_TOKEN_CREDENTIAL_UNSUPPORTED });
    }
});

test("CORE-06 unset provider selection registers none; an explicit fake custom-header credential stays opaque", async () => {
    const { createDelegatedCredentialRegistry, encodeDelegatedCredential, decodeDelegatedCredential } = await core();
    const { registerBuiltinDelegatedCredentialProviders } = await builtins();
    const { createIdentityUserFetch } = await userFetchMod();
    const empty = createDelegatedCredentialRegistry();
    registerBuiltinDelegatedCredentialProviders(empty, {});
    assert.deepEqual(empty.ids(), []);

    const { provider, calls } = fakeProvider({
        credentialKinds: ["custom-header"],
        async acceptHandoff(target, value, owner) {
            return {
                issuer: "fake", subject: owner.subject, expiresAt: Date.now() + 60_000,
                credential: { kind: "custom-header", header: "X-Fake-Credential", value, nested: { providerOwned: true } },
            };
        },
        async apply(req, credential, target) {
            calls.apply.push({ cred: credential, target });
            const headers = new Headers(req.headers);
            headers.set(credential.header, credential.value);
            return new Request(req, { headers });
        },
    });
    const registry = createDelegatedCredentialRegistry();
    registry.register(provider);
    const credential = {
        kind: "custom-header",
        header: "X-Fake-Credential",
        value: CANARY,
        nested: { providerOwned: true },
    };
    const encoded = encodeDelegatedCredential("fake", credential);
    assert.deepEqual(decodeDelegatedCredential(encoded.payload, "fake", ["custom-header"], encoded.metadata).credential, credential);
    assert.throws(() => decodeDelegatedCredential(encoded.payload, "entra", ["custom-header"], encoded.metadata));
    assert.throws(() => decodeDelegatedCredential(encoded.payload, "fake", ["custom-header"], { ...encoded.metadata, kind: "bearer" }));
    assert.throws(() => decodeDelegatedCredential(CANARY, "fake", ["bearer"]), "legacy metadata requires an explicit historical provider declaration");
    assert.deepEqual(
        decodeDelegatedCredential(CANARY, "fake", ["bearer"], undefined, () => {}).credential,
        { kind: "bearer", token: CANARY },
    );

    const sent = [];
    const userFetch = createIdentityUserFetch({
        providers: registry,
        broker: {
            getToken: async () => ({
                token: encoded.payload, expiresAt: Date.now() + 60_000, lease: { id: "l" },
                credential: encoded.metadata,
            }),
            assertCurrent: async () => {},
        },
        resolveIdentity: async () => ({ mode: "user", rootSessionId: "root-1", ...OWNER }),
        env: envWith({ svc: { provider: "fake", displayName: "Fake Service", service: "svc" } }),
        fetch: async (url, init) => {
            sent.push(new Headers(init?.headers));
            return new Response("{}", { status: 200 });
        },
        log: () => {},
    })({ durableSessionId: "root-1", toolName: "fake_rest" });
    await userFetch({ audience: "svc" }, `https://${HOST}/x`);
    assert.equal(sent[0].get("x-fake-credential"), CANARY);
    assert.equal(sent[0].get("authorization"), null);
    assert.deepEqual(calls.apply[0].cred, credential, "provider-defined fields pass unchanged");
});

// ── Neutrality gate: core names no provider ─────────────────────────────────

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");
const CORE_FILES = [
    "identity-credential-provider.ts",
    "identity-token-resources.ts",
    "identity-token-broker.ts",
    "identity-token-store.ts",
    "identity-user-fetch.ts",
    "identity-secret-redaction.ts",
];
const FORBIDDEN = [
    [/\bentra\b/i, "a provider name"],
    [/\bmsal\b/i, "a provider library"],
    [/login\.microsoftonline|sts\.windows\.net/i, "a provider endpoint"],
    [/\b(tid|oid|idtyp|azp|appid|roles)\b/, "a provider claim"],
    [/TENANT_ID|CLIENT_ID/, "a provider setting"],
    [/\/\.default\b/, "a provider scope"],
    [/from\s+["']\.\/(identity-providers\/|identity-token-profile|identity-token-claims)/, "a provider import"],
];

test("NEUTRAL-01 core files name no provider, provider claim, endpoint, setting or scope", () => {
    const hits = [];
    for (const file of CORE_FILES) {
        const lines = fs.readFileSync(path.join(SRC, file), "utf8").split("\n");
        lines.forEach((line, i) => {
            for (const [re, what] of FORBIDDEN) if (re.test(line)) hits.push(`${file}:${i + 1} ${what}: ${line.trim()}`);
        });
    }
    assert.deepEqual(hits, []);
});

test("SELECT-01 PILOTSWARM_IDENTITY_CREDENTIAL_PROVIDERS selects which built-in providers load; an unknown name refuses", async () => {
    const { createDelegatedCredentialRegistry, IDENTITY_TOKEN_PROVIDER_UNKNOWN } = await core();
    const { registerBuiltinDelegatedCredentialProviders, ENTRA_PROVIDER_ID, IDENTITY_CREDENTIAL_PROVIDERS_ENV } = await builtins();
    assert.equal(IDENTITY_CREDENTIAL_PROVIDERS_ENV, "PILOTSWARM_IDENTITY_CREDENTIAL_PROVIDERS");
    const selected = createDelegatedCredentialRegistry();
    registerBuiltinDelegatedCredentialProviders(selected, { [IDENTITY_CREDENTIAL_PROVIDERS_ENV]: ` ${ENTRA_PROVIDER_ID} ` });
    assert.deepEqual(selected.ids(), [ENTRA_PROVIDER_ID]);
    for (const value of ["nope", "entra,nope", ",", "fake"]) {
        assert.throws(() => registerBuiltinDelegatedCredentialProviders(createDelegatedCredentialRegistry(), { [IDENTITY_CREDENTIAL_PROVIDERS_ENV]: value }),
            { code: IDENTITY_TOKEN_PROVIDER_UNKNOWN }, value);
    }
    // A name the host registered first is accepted; the built-in is not added beside it.
    const host = createDelegatedCredentialRegistry();
    host.register(fakeProvider().provider);
    registerBuiltinDelegatedCredentialProviders(host, { [IDENTITY_CREDENTIAL_PROVIDERS_ENV]: "fake" });
    assert.deepEqual(host.ids(), ["fake"]);
    // Unset: no provider is assumed (a deployment must select it explicitly).
    const all = createDelegatedCredentialRegistry();
    registerBuiltinDelegatedCredentialProviders(all, {});
    assert.deepEqual(all.ids(), []);
});

test("SELECT-01a provider selection is dormant while identity sessions are off", async () => {
    const { createDelegatedCredentialRegistry, IDENTITY_TOKEN_PROVIDER_UNKNOWN } = await core();
    const { registerBuiltinDelegatedCredentialProviders, registerBuiltinDelegatedCredentialProvidersForStartup,
        ENTRA_PROVIDER_ID, IDENTITY_CREDENTIAL_PROVIDERS_ENV } = await builtins();
    const off = createDelegatedCredentialRegistry();
    registerBuiltinDelegatedCredentialProvidersForStartup(off, { [IDENTITY_CREDENTIAL_PROVIDERS_ENV]: "not-a-provider" });
    assert.deepEqual(off.ids(), [], "off startup did not parse or register the dormant selection");
    const on = createDelegatedCredentialRegistry();
    assert.throws(() => registerBuiltinDelegatedCredentialProvidersForStartup(on, {
        PILOTSWARM_IDENTITY_SESSIONS: "1",
        [IDENTITY_CREDENTIAL_PROVIDERS_ENV]: "not-a-provider",
    }), { code: IDENTITY_TOKEN_PROVIDER_UNKNOWN });
    const enabled = createDelegatedCredentialRegistry();
    registerBuiltinDelegatedCredentialProvidersForStartup(enabled, { PILOTSWARM_IDENTITY_SESSIONS: "1" });
    assert.deepEqual(enabled.ids(), []);
    assert.throws(() => registerBuiltinDelegatedCredentialProviders(createDelegatedCredentialRegistry(), {
        [IDENTITY_CREDENTIAL_PROVIDERS_ENV]: "not-a-provider",
    }), { code: IDENTITY_TOKEN_PROVIDER_UNKNOWN }, "the explicit registration API remains strict");
});

test("SELECT-02 a resource naming a provider that the selection did not load refuses delegation at startup", async () => {
    const { createDelegatedCredentialRegistry, IDENTITY_TOKEN_PROVIDER_UNKNOWN } = await core();
    const { resolveIdentityTokenResources } = await resourcesMod();
    const { registerBuiltinDelegatedCredentialProviders, IDENTITY_CREDENTIAL_PROVIDERS_ENV } = await builtins();
    const host = createDelegatedCredentialRegistry();
    host.register(fakeProvider().provider);
    registerBuiltinDelegatedCredentialProviders(host, { [IDENTITY_CREDENTIAL_PROVIDERS_ENV]: "fake" });
    const env = { PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify({ ado: { provider: "entra", resource: "r" } }) };
    assert.throws(() => resolveIdentityTokenResources(env, { providers: host }), { code: IDENTITY_TOKEN_PROVIDER_UNKNOWN });
    const missing = { PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify({ ado: { resource: "r" } }) };
    assert.throws(() => resolveIdentityTokenResources(missing, { providers: host }), (err) => typeof err?.code === "string" && /^IDENTITY_/.test(err.code));
});
