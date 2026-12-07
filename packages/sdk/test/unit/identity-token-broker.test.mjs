/**
 * Identity sessions — the worker token broker.
 *
 * getToken(tree, resource): cache hit, else an "approval requested" event (no
 * token in it), wait up to 2 minutes for the portal's encrypted handoff, take
 * it once, cache it encrypted and bound to (tree, resource, owner). Deny and
 * timeout fail clearly; an expired grant with no open tab answers "sign-in
 * expired". There is no managed-identity path at all.
 *
 * Run: node --test test/unit/identity-token-broker.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";

const loadBroker = () => import("../../dist/identity-token-broker.js");
const loadCrypto = () => import("../../dist/identity-token-crypto.js");
const loadResources = () => import("../../dist/identity-token-resources.js");
import { createFixtureKeyProvider, fixtureKeyProviderEnv, resetFixtureVault } from "../support/identity-token-fixture.mjs";

/** A JWT-shaped test token: the broker reads the verified claims from the payload; the signature carries the marker. */
const fakeJwt = (scp, marker) => [
    Buffer.from(JSON.stringify({ typ: "JWT", alg: "none" })).toString("base64url"),
    Buffer.from(JSON.stringify(scp === undefined ? {} : { scp })).toString("base64url"),
    marker,
].join(".");
/** A JWT-shaped test token with any claims. */
const claimsJwt = (claims, marker) => [
    Buffer.from(JSON.stringify({ typ: "JWT", alg: "none" })).toString("base64url"),
    Buffer.from(JSON.stringify(claims)).toString("base64url"),
    marker,
].join(".");
const CANARY = fakeJwt("vso.code vso.work", "CANARY-s2-broker-canary-sig");
const OLD_TOKEN = fakeJwt("vso.code vso.work", "old-token");
const OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });
const TREE = "root-1";
const KEY = crypto.randomBytes(32).toString("base64");

/** In-memory store with the same contract as the PG store (request-bound handoffs, tree generations). */
function memoryStore() {
    const cache = new Map();
    const requests = new Map();
    const handoffs = new Map();
    const generations = new Map();
    const served = [];
    let ownerGeneration = 0;
    const k = (root, resource, p, s) => JSON.stringify([root, resource, p, s]);
    const gen = (root) => generations.get(root) ?? 0;
    return {
        cache, requests, handoffs, generations, served,
        async getCache(root, resource, owner) {
            const row = cache.get(k(root, resource, owner.provider, owner.subject));
            if (!row || row.generation !== gen(root) || row.ownerGeneration !== ownerGeneration) return null;
            return { ...row };
        },
        async isCurrent({ rootSessionId, generation, ownerGeneration: og }) {
            return generation === gen(rootSessionId) && og === ownerGeneration;
        },
        async markCacheServed(root, resource, owner) {
            served.push(k(root, resource, owner.provider, owner.subject));
        },
        async putCache(row) {
            if (row.generation !== undefined && row.generation !== gen(row.rootSessionId)) return false;
            if (row.ownerGeneration !== undefined && row.ownerGeneration !== ownerGeneration) return false;
            cache.set(k(row.rootSessionId, row.resource, row.owner.provider, row.owner.subject),
                { envelope: row.envelope, expiresAt: row.expiresAt, generation: gen(row.rootSessionId), ownerGeneration });
            return true;
        },
        async revokeCache(root, resource, owner) {
            return cache.delete(k(root, resource, owner.provider, owner.subject));
        },
        evictions: [],
        /** As the PG store: only the rejected row version is evicted, and the tree generation moves on with it. */
        async evictCache({ rootSessionId, resource, owner, generation, envelope }) {
            this.evictions.push({ rootSessionId, resource, generation });
            const row = cache.get(k(rootSessionId, resource, owner.provider, owner.subject));
            if (!row || row.generation !== generation || gen(rootSessionId) !== generation
                || JSON.stringify(row.envelope) !== JSON.stringify(envelope)) return false;
            generations.set(rootSessionId, generation + 1);
            for (const [id, r] of requests) if (r.rootSessionId === rootSessionId) { requests.delete(id); handoffs.delete(id); }
            for (const key of [...cache.keys()]) if (JSON.parse(key)[0] === rootSessionId) cache.delete(key);
            for (const [id, w] of this.waiting) if (w.rootSessionId === rootSessionId) this.waiting.delete(id);
            return true;
        },
        async createRequest(row) {
            const generation = gen(row.rootSessionId);
            requests.set(row.requestId, { ...row, status: "pending", generation, ownerGeneration });
            return { generation, ownerGeneration };
        },
        async takeHandoff(requestId, nowMs) {
            const h = handoffs.get(requestId);
            if (!h) return null;
            handoffs.delete(requestId);
            if (h.expiresAt <= nowMs) return null;
            return { ...h, currentGeneration: gen(requests.get(requestId)?.rootSessionId), currentOwnerGeneration: ownerGeneration };
        },
        /** What the portal does at step 10 (test helper): the handoff for one request. */
        putHandoff(requestId, h) {
            handoffs.set(requestId, h);
        },
        bump(root) { generations.set(root, gen(root) + 1); },
        /** The owner's revoke marker (no rows are deleted until the sweep). */
        markOwnerRevoked() { ownerGeneration += 1; },
        waiting: new Map(),
        async markWaiting(row) {
            // As the store: the write is skipped when the request's generations are no longer current.
            if (row.generation !== gen(row.rootSessionId) || row.ownerGeneration !== ownerGeneration) return false;
            this.waiting.set(row.sessionId, { ...row });
            return true;
        },
    };
}

async function setup(overrides = {}) {
    const { createIdentityTokenBroker } = await loadBroker();
    const { sealIdentityToken, identityTokenHandoffBinding } = await loadCrypto();
    const { resolveIdentityTokenResources } = await loadResources();
    resetFixtureVault();
    const keyProvider = createFixtureKeyProvider();
    const store = memoryStore();
    const events = [];
    let clock = Date.parse("2026-12-03T17:00:00Z");
    const broker = createIdentityTokenBroker({
        store,
        keyProvider,
        resources: resolveIdentityTokenResources({}),
        recordEvent: async (sessionId, event) => { events.push({ sessionId, ...event }); },
        now: () => clock,
        sleep: async (ms) => { clock += ms; await overrides.onSleep?.(ctx, clock); },
        pollMs: 1_000,
        env: fixtureKeyProviderEnv(),
        ...overrides.options,
    });
    const seal = (purpose, token) => sealIdentityToken(keyProvider, {
        purpose, rootSessionId: TREE, resource: "ado", ownerProvider: OWNER.provider, ownerSubject: OWNER.subject,
    }, token);
    /** Seal and post the portal's handoff for the newest request, bound to it exactly. */
    const handOff = async (token, tokenExpiresAt, extra = {}) => {
        const request = [...store.requests.values()].at(-1);
        const envelope = await sealIdentityToken(keyProvider, identityTokenHandoffBinding(request, tokenExpiresAt), token);
        store.putHandoff(request.requestId, {
            status: "approved", envelope, tokenExpiresAt, expiresAt: request.expiresAt, generation: request.generation, ownerGeneration: request.ownerGeneration, ...extra,
        });
        return request;
    };
    const ctx = {
        broker, store, allEvents: events, seal, handOff, keyProvider, now: () => clock, advance: (ms) => { clock += ms; },
        /** Events in the asking session; a sub-agent's request is also copied to the tree root. */
        get events() { return events.filter((e) => e.sessionId === e.data.askingSessionId); },
    };
    return ctx;
}

const REQ = { sessionId: "child-1", rootSessionId: TREE, owner: OWNER, resourceKey: "ado", action: "read connection data", agent: "generic" };

test("every resource is requested as <resource>/.default from configuration; the pinned ado resource cannot be changed", async () => {
    const { resolveIdentityTokenResources } = await loadResources();
    const defaults = resolveIdentityTokenResources({});
    assert.equal(defaults.ado.resource, "499b84ac-1321-427f-aa17-267ca6975798");
    assert.equal(defaults.ado.scope, "499b84ac-1321-427f-aa17-267ca6975798/.default");
    assert.ok(defaults.ado.audiences.includes("499b84ac-1321-427f-aa17-267ca6975798"));
    // A made-up resource from configuration: its scope is derived, its audience defaults to the resource.
    const env = (cfg) => ({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify(cfg) });
    const widgets = resolveIdentityTokenResources(env({ widgets: { resource: "api://contoso-widgets/" } })).widgets;
    assert.deepEqual({ resource: widgets.resource, scope: widgets.scope, audiences: widgets.audiences },
        { resource: "api://contoso-widgets", scope: "api://contoso-widgets/.default", audiences: ["api://contoso-widgets"] });
    assert.equal(resolveIdentityTokenResources(env({ widgets: { resource: "api://contoso-widgets", scope: "api://contoso-widgets/.default" } })).widgets.scope,
        "api://contoso-widgets/.default", "the same derived scope may be spelled out");
    const refused = [
        [{ ado: { scope: "499b84ac-1321-427f-aa17-267ca6975798/.default" } }, "the pinned ado resource cannot be overridden"],
        [{ widgets: { scope: "offline_access" } }, "a resource is required"],
        [{ widgets: { resource: "api://contoso-widgets", scope: "api://contoso-widgets/Widgets.Read" } }, "a resource cannot name its scopes"],
        [{ widgets: { resource: "api://contoso-widgets", scope: "api://contoso-widgets/.default offline_access" } }, "no refresh-token scope"],
        [{ widgets: { resource: "api://contoso-widgets/.default" } }, "the resource is not a scope"],
        [{ widgets: { resource: "api://contoso widgets" } }, "a malformed resource"],
    ];
    for (const [cfg, why] of refused) {
        assert.throws(() => resolveIdentityTokenResources(env(cfg)), (err) => err?.code === "IDENTITY_TOKEN_RESOURCE_INVALID", why);
    }
});

test("cache miss: posts an approval event with no token, takes the handoff once, caches it encrypted", async () => {
    let handed = false;
    const ctx = await setup({
        onSleep: async (c, clock) => {
            if (handed || c.store.requests.size === 0) return;
            handed = true;
            await c.handOff(CANARY, clock + 60 * 60_000);
        },
    });
    const out = await ctx.broker.getToken(REQ);
    assert.equal(out.token.reveal(), CANARY);
    assert.equal(ctx.events.length, 1);
    const [event] = ctx.events;
    assert.equal(event.eventType, "identity.token_approval_requested");
    assert.equal(event.sessionId, "child-1");
    assert.equal(event.data.resource, "ado");
    assert.equal(event.data.scope, "499b84ac-1321-427f-aa17-267ca6975798/.default");
    assert.equal(event.data.action, "read connection data");
    assert.equal(event.data.kind, "approval");
    assert.equal(typeof event.data.requestId, "string");
    assert.equal(JSON.stringify(ctx.allEvents).includes(CANARY), false, "no token in the event");
    assert.equal(ctx.store.handoffs.size, 0, "handoff consumed");
    const cached = [...ctx.store.cache.values()][0];
    assert.ok(cached, "cached");
    assert.equal(JSON.stringify(cached).includes(CANARY), false, "cache holds ciphertext only");
    // Cache lifetime = token exp minus skew.
    assert.ok(cached.expiresAt < ctx.now() + 60 * 60_000 && cached.expiresAt > ctx.now() + 50 * 60_000);

    // A later call hits the cache: no new event, no wait.
    const before = ctx.now();
    const again = await ctx.broker.getToken(REQ);
    assert.equal(again.token.reveal(), CANARY);
    assert.equal(ctx.events.length, 1);
    assert.equal(ctx.now(), before);
});

test("a sub-agent's request is also posted to the tree root, where the owner's portal view is", async () => {
    const ctx = await setup({ options: { approvalTimeoutMs: 3_000 } });
    await assert.rejects(() => ctx.broker.getToken(REQ), (err) => err?.code === "IDENTITY_TOKEN_APPROVAL_TIMEOUT");
    assert.deepEqual(ctx.allEvents.map((e) => e.sessionId).sort(), ["child-1", TREE]);
    const [first, second] = ctx.allEvents;
    assert.deepEqual(first.data, second.data, "one request, the same fields in both sessions");
    assert.equal(first.data.askingSessionId, "child-1");
    assert.equal(ctx.store.requests.size, 1);

    const root = await setup({ options: { approvalTimeoutMs: 3_000 } });
    await assert.rejects(() => root.broker.getToken({ ...REQ, sessionId: TREE }), (err) => err?.code === "IDENTITY_TOKEN_APPROVAL_TIMEOUT");
    assert.deepEqual(root.allEvents.map((e) => e.sessionId), [TREE], "a root request is posted once");
    assert.equal(root.allEvents[0].data.askingSessionId, TREE);
});

test("a cached value bound to another tree is not usable here", async () => {
    const ctx = await setup({ options: { approvalTimeoutMs: 3_000 } });
    const { sealIdentityToken } = await loadCrypto();
    const foreign = await sealIdentityToken(ctx.keyProvider, {
        purpose: "cache", rootSessionId: "root-OTHER", resource: "ado", ownerProvider: OWNER.provider, ownerSubject: OWNER.subject,
    }, CANARY);
    await ctx.store.putCache({ rootSessionId: TREE, resource: "ado", owner: OWNER, envelope: foreign, expiresAt: ctx.now() + 3_600_000 });
    await assert.rejects(
        () => ctx.broker.getToken(REQ),
        (err) => err?.code !== undefined && !String(err.message).includes(CANARY),
    );
});

test("deny ends the call with IDENTITY_TOKEN_APPROVAL_DENIED", async () => {
    const ctx = await setup({
        onSleep: async (c, clock) => {
            const request = [...c.store.requests.values()].at(-1);
            if (request && !c.store.handoffs.size) {
                c.store.putHandoff(request.requestId, { status: "denied", expiresAt: clock + 120_000, generation: request.generation });
            }
        },
    });
    await assert.rejects(() => ctx.broker.getToken(REQ), (err) => err?.code === "IDENTITY_TOKEN_APPROVAL_DENIED");
});

test("no answer in 2 minutes ends the call with IDENTITY_TOKEN_APPROVAL_TIMEOUT", async () => {
    const ctx = await setup();
    const start = ctx.now();
    await assert.rejects(() => ctx.broker.getToken(REQ), (err) => err?.code === "IDENTITY_TOKEN_APPROVAL_TIMEOUT");
    const waited = ctx.now() - start;
    assert.ok(waited >= 120_000 && waited <= 122_000, `waited ${waited} ms`);
});

test("an expired grant with no tab answers IDENTITY_SIGNIN_EXPIRED after a renewal request", async () => {
    const ctx = await setup();
    const old = await ctx.seal("cache", CANARY);
    await ctx.store.putCache({ rootSessionId: TREE, resource: "ado", owner: OWNER, envelope: old, expiresAt: ctx.now() - 1_000 });
    await assert.rejects(() => ctx.broker.getToken(REQ), (err) => err?.code === "IDENTITY_SIGNIN_EXPIRED");
    assert.equal(ctx.events.length, 1);
    assert.equal(ctx.events[0].data.kind, "renewal");
});

test("near expiry with a tab open: the cached token is served and one silent renewal is requested", async () => {
    const ctx = await setup();
    const sealed = await ctx.seal("cache", CANARY);
    await ctx.store.putCache({ rootSessionId: TREE, resource: "ado", owner: OWNER, envelope: sealed, expiresAt: ctx.now() + 2 * 60_000 });
    const out = await ctx.broker.getToken(REQ);
    assert.equal(out.token.reveal(), CANARY);
    assert.equal(ctx.events.length, 1);
    assert.equal(ctx.events[0].data.kind, "renewal");
    await ctx.broker.getToken(REQ);
    assert.equal(ctx.events.length, 1, "one renewal request while one is pending");
});

test("a renewal handoff is picked up on the next call and replaces the cache", async () => {
    const ctx = await setup();
    const old = await ctx.seal("cache", OLD_TOKEN);
    await ctx.store.putCache({ rootSessionId: TREE, resource: "ado", owner: OWNER, envelope: old, expiresAt: ctx.now() + 2 * 60_000 });
    const first = await ctx.broker.getToken(REQ);
    assert.equal(first.token.reveal(), OLD_TOKEN);
    assert.equal(ctx.events.at(-1).data.kind, "renewal");
    await ctx.handOff(CANARY, ctx.now() + 3_600_000);
    const out = await ctx.broker.getToken(REQ);
    assert.equal(out.token.reveal(), CANARY);
    assert.equal(ctx.store.handoffs.size, 0);
});

test("a renewal the store rejects as written by an outdated release returns no token, not the live cache", async () => {
    const ctx = await setup();
    const old = await ctx.seal("cache", OLD_TOKEN);
    await ctx.store.putCache({ rootSessionId: TREE, resource: "ado", owner: OWNER, envelope: old, expiresAt: ctx.now() + 2 * 60_000 });
    await ctx.broker.getToken(REQ);
    assert.equal(ctx.events.at(-1).data.kind, "renewal");
    await ctx.handOff(CANARY, ctx.now() + 3_600_000);
    const { IdentitySessionError } = await import("../../dist/identity-sessions.js");
    // As the PG store maps the 0115 fence.
    ctx.store.putCache = async () => {
        throw new IdentitySessionError("the token write is from an older release", "IDENTITY_TOKEN_WRITER_OUTDATED", 400);
    };
    await assert.rejects(() => ctx.broker.getToken(REQ), (err) => err?.code === "IDENTITY_TOKEN_WRITER_OUTDATED");
});

test("an unknown resource, a missing key provider or a non-identity tree is refused", async () => {
    const { createIdentityTokenBroker } = await loadBroker();
    const { resolveIdentityTokenResources } = await loadResources();
    const ctx = await setup();
    await assert.rejects(() => ctx.broker.getToken({ ...REQ, resourceKey: "graph" }), (err) => err?.code === "IDENTITY_TOKEN_RESOURCE_UNKNOWN");
    await assert.rejects(() => ctx.broker.getToken({ ...REQ, owner: null }), (err) => err?.code === "IDENTITY_TOKEN_NOT_IDENTITY_TREE");
    const noKeys = createIdentityTokenBroker({
        store: memoryStore(), keyProvider: null, resources: resolveIdentityTokenResources({}),
        recordEvent: async () => {}, now: () => 0, sleep: async () => {}, env: fixtureKeyProviderEnv(),
    });
    await assert.rejects(() => noKeys.getToken(REQ), (err) => err?.code === "IDENTITY_TOKEN_KEY_PROVIDER_MISSING");
});

test("the broker has no managed-identity or service-credential path", () => {
    const src = fs.readFileSync(new URL("../../dist/identity-token-broker.js", import.meta.url), "utf8");
    for (const banned of ["@azure/identity", "DefaultAzureCredential", "ManagedIdentityCredential", "WorkloadIdentityCredential", "AZURE_CLIENT_ID", "getWorkerToken"]) {
        assert.equal(src.includes(banned), false, banned);
    }
});

test("no token reaches logs or events on any path", async () => {
    const seen = [];
    const orig = {};
    for (const m of ["log", "info", "warn", "error", "debug"]) {
        orig[m] = console[m];
        console[m] = (...a) => { seen.push(a.map(String).join(" ")); };
    }
    try {
        let handed = false;
        const ctx = await setup({
            onSleep: async (c, clock) => {
                if (handed || !c.store.requests.size) return;
                handed = true;
                await c.handOff(CANARY, clock + 3_600_000);
            },
        });
        await ctx.broker.getToken(REQ);
        ctx.advance(2 * 3_600_000);
        await ctx.broker.getToken(REQ).catch(() => {});
        assert.equal(JSON.stringify(ctx.allEvents).includes(CANARY), false);
    } finally {
        Object.assign(console, orig);
    }
    assert.equal(seen.join("\n").includes(CANARY), false, "no canary in console output");
});

// Security F1 (owner decisions): the approval event and the request row carry a provider-generic tool call only:
// tool name, provider display name from the fixed registry, a target the provider derived from validated values,
// and the masked call (method and route template). No prompt text, title, query, body, header or tool argument.
const ORG_ENV = () => ({ ...fixtureKeyProviderEnv(), PILOTSWARM_IDENTITY_ADO_ORGANIZATION: "contoso" });

test("F1 the approval event and request row carry no prompt text and no session title", async () => {
    const ctx = await setup({ options: { approvalTimeoutMs: 3_000, env: ORG_ENV() } });
    const req = {
        ...REQ,
        sessionId: "child-1",
        call: {
            toolName: "ado_rest", httpMethod: "get", httpPath: "/contoso/_apis/connectionData?token=leak#frag",
            authorization: `Bearer ${CANARY}`, body: CANARY,
            promptExcerpt: "Please list my work items", askingSessionTitle: "Work item helper", parentSessionTitle: "Owner root",
        },
    };
    await assert.rejects(() => ctx.broker.getToken(req), (err) => err?.code === "IDENTITY_TOKEN_APPROVAL_TIMEOUT");
    const [event] = ctx.events;
    assert.deepEqual(Object.keys(event.data).sort(), [
        "action", "agent", "askingSessionId", "expiresAt", "kind", "maskedCall", "provider", "requestId", "resource",
        "rootSessionId", "scope", "target", "toolName",
    ]);
    const expected = { toolName: "ado_rest", provider: "Azure DevOps", target: "contoso", maskedCall: "GET /{organization}/_apis/connectionData" };
    for (const [key, value] of Object.entries(expected)) assert.equal(event.data[key], value, key);
    const [row] = [...ctx.store.requests.values()];
    assert.deepEqual(row.context, { ...expected, requestedScope: event.data.scope });
    const dump = JSON.stringify([ctx.allEvents, [...ctx.store.requests.values()]]);
    for (const needle of [CANARY, "leak", "authorization", "Please list", "Work item helper", "Owner root", "promptExcerpt", "Title", "httpRoute", "httpPath"]) {
        assert.equal(dump.includes(needle), false, `persisted ${needle}`);
    }
});

test("F1 user path values become placeholders; only fixed API words are kept, never the organization or project from the path", async () => {
    const { identityTokenRouteTemplate } = await loadBroker();
    const cases = [
        ["/org/Fabrikam%20Web/_apis/wit/workitems/123", "/{organization}/{project}/_apis/wit/workitems/{id}"],
        ["/org/proj/_apis/wit/wiql", "/{organization}/{project}/_apis/wit/wiql"],
        ["/org/proj/team-a/_apis/work/teamsettings/iterations", "/{organization}/{project}/{team}/_apis/work/teamsettings/iterations"],
        ["/org/proj/_apis/git/repositories/secret-repo/items", "/{organization}/{project}/_apis/git/repositories/{value}/items"],
        ["/org/_apis/git/repositories/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0/pullrequests/42/threads", "/{organization}/_apis/git/repositories/{id}/pullrequests/{id}/threads"],
        ["/org/_apis/wit/queries/My%20Queries/Ship%20it%20%E2%80%AE", "/{organization}/_apis/wit/queries/{value}/{value}"],
        ["/org/Proj%E2%80%AEevil/_apis/projects", "/{organization}/{project}/_apis/projects"],
        ["/org/proj/notapi/stuff", "/{organization}/{project}/{team}/{value}"],
    ];
    for (const [path, route] of cases) {
        assert.deepEqual(identityTokenRouteTemplate(path), { route }, path);
    }
});

test("F1 the target comes only from the provider's validated values: the configured organization, never a project or a tool argument", async () => {
    const { identityTokenCallContext, IDENTITY_TOKEN_PROVIDERS } = await loadBroker();
    assert.deepEqual(Object.keys(IDENTITY_TOKEN_PROVIDERS).sort(), ["ado", "kusto"]);
    const env = ORG_ENV();
    const call = (httpPath, extra = {}) => ({ toolName: "ado_rest", httpMethod: "GET", httpPath, ...extra });
    assert.deepEqual(identityTokenCallContext("ado", call("/contoso/Fabrikam/_apis/wit/wiql"), env),
        { provider: "Azure DevOps", toolName: "ado_rest", target: "contoso", maskedCall: "GET /{organization}/{project}/_apis/wit/wiql" });
    // A path under another organization, an unconfigured organization or a free-form argument gives no target.
    assert.equal("target" in identityTokenCallContext("ado", call("/other/_apis/projects"), env), false);
    assert.equal("target" in identityTokenCallContext("ado", call("/contoso/_apis/projects"), { ...fixtureKeyProviderEnv(), PILOTSWARM_IDENTITY_ADO_ORGANIZATION: "" }), false);
    assert.equal("target" in identityTokenCallContext("ado", call("/x/_apis/projects", { target: "contoso", resourceOrganization: "contoso" }), env), false);
    // Kusto has no allowlist yet: provider name only. An unknown resource has no provider.
    assert.deepEqual(identityTokenCallContext("kusto", { toolName: "kusto_query" }, env), { provider: "Kusto", toolName: "kusto_query" });
    assert.deepEqual(identityTokenCallContext("__proto__", { toolName: "x" }, env), { toolName: "x" });
});

test("F1 regression: a credential-like string in tool args never reaches the stored request context or the approval events", async () => {
    const SECRET = "pat token abc123SECRETxyz";
    const ctx = await setup({ options: { approvalTimeoutMs: 3_000, env: ORG_ENV() } });
    await assert.rejects(() => ctx.broker.getToken({ ...REQ, sessionId: "child-1", call: {
        toolName: "ado_rest", httpMethod: "POST",
        httpPath: `/contoso/${encodeURIComponent(SECRET)}/_apis/wit/workitems/987654?q=${encodeURIComponent(SECRET)}`,
        project: SECRET, resourceProject: SECRET, resourceOrganization: SECRET, target: SECRET, provider: SECRET,
        maskedCall: SECRET, args: { query: SECRET }, body: SECRET,
    } }));
    const data = ctx.events[0].data;
    assert.equal(data.maskedCall, "POST /{organization}/{project}/_apis/wit/workitems/{id}");
    assert.equal(data.target, "contoso", "only the validated organization");
    assert.equal(data.provider, "Azure DevOps");
    const dump = JSON.stringify([ctx.allEvents, [...ctx.store.requests.values()]]);
    for (const needle of ["SECRET", "abc123", "pat token", "pat%20token", "987654", "resourceProject", "project\"", "resourceOrganization"]) {
        assert.equal(dump.includes(needle), false, `persisted ${needle}`);
    }
});


const ADO_GUID = "499b84ac-1321-427f-aa17-267ca6975798";

test("F1-S one bound scope: the event and the request row carry exactly the scope the sign-in acquires", async () => {
    const ctx = await setup({ options: { approvalTimeoutMs: 3_000, env: ORG_ENV() } });
    await assert.rejects(() => ctx.broker.getToken({ ...REQ, call: { toolName: "ado_rest", httpMethod: "POST", httpPath: "/contoso/_apis/wit/wiql" } }),
        (err) => err?.code === "IDENTITY_TOKEN_APPROVAL_TIMEOUT");
    const { data } = ctx.events[0];
    const [row] = [...ctx.store.requests.values()];
    const acquired = `${ADO_GUID}/.default`;
    assert.equal(data.scope, acquired, "the event names the scope the browser acquires");
    assert.equal(row.context.requestedScope, acquired, "the request row is bound to the same scope");
    assert.equal("requestedScope" in data, false, "the event carries the bound scope once, as scope");
});

test("F1-S a resource with no canonical scope is refused before anything is asked", async () => {
    const { identityTokenRequestScope } = await loadBroker();
    assert.equal(identityTokenRequestScope({ scope: `${ADO_GUID}/vso.code` }), `${ADO_GUID}/vso.code`);
    for (const scope of [undefined, "", ` ${ADO_GUID}/vso.code`, `${ADO_GUID}/vso.code\n${ADO_GUID}/vso.work`, "a;b"]) {
        assert.throws(() => identityTokenRequestScope({ scope }), (err) => err?.code === "IDENTITY_TOKEN_SCOPE_UNBOUND" && err?.status === 500, JSON.stringify(scope));
    }
    const defaultResources = (await loadResources()).resolveIdentityTokenResources({});
    const unbound = await setup({ options: { approvalTimeoutMs: 3_000, env: ORG_ENV(),
        resources: { ...defaultResources, ado: { ...defaultResources.ado, scope: "a;b" } } } });
    await assert.rejects(() => unbound.broker.getToken(REQ), (err) => err?.code === "IDENTITY_TOKEN_SCOPE_UNBOUND");
    assert.equal(unbound.events.length + unbound.store.requests.size, 0, "nothing is asked");
});

test("F1-S the stored bound scope keeps only a well-formed value", async () => {
    const { sanitizeIdentityTokenRequestContext } = await import("../../dist/identity-token-store.js");
    const ok = `${ADO_GUID}/vso.code ${ADO_GUID}/vso.work`;
    assert.equal(sanitizeIdentityTokenRequestContext({ requestedScope: ok }).requestedScope, ok);
    for (const bad of [`${ok}\n${CANARY}`, "a;b", "", "   ", "a".repeat(1001), 7, null, ["vso.code"], `Bearer ${CANARY}`.replace(" ", "\t")]) {
        assert.equal("requestedScope" in sanitizeIdentityTokenRequestContext({ requestedScope: bad }), false, JSON.stringify(bad));
    }
    assert.equal("permissions" in sanitizeIdentityTokenRequestContext({ requestedScope: ok, permissions: [{ permissionScope: "vso.code" }] }), false,
        "no permission list is stored");
});

test("F2 a handoff created before the owner's revoke is refused; nothing is cached", async () => {
    let step = 0;
    const ctx = await setup({
        onSleep: async (c, clock) => {
            if (step++ !== 0) return;
            await c.handOff(CANARY, clock + 60 * 60_000);
            c.store.markOwnerRevoked();
        },
    });
    await assert.rejects(() => ctx.broker.getToken(REQ), (err) => err?.code === "IDENTITY_TOKEN_REVOKED" && !String(err.message).includes(CANARY));
    assert.equal(ctx.store.cache.size, 0);
});

const REVOKED = (err) => err?.code === "IDENTITY_TOKEN_REVOKED" && !String(err.message).includes(CANARY);

test("F2 race regression: a warm cache read before a revoke whose decrypt finishes after it is refused at the dispatch boundary", async () => {
    for (const revoke of [(c) => c.store.bump(TREE), (c) => c.store.markOwnerRevoked()]) {
        const ctx = await setup({ options: { approvalTimeoutMs: 3_000 } });
        await ctx.store.putCache({ rootSessionId: TREE, resource: "ado", owner: OWNER, envelope: await ctx.seal("cache", CANARY), expiresAt: ctx.now() + 3_600_000 });
        const live = await ctx.broker.getToken(REQ);
        await ctx.broker.assertCurrent(live.lease);
        const read = ctx.store.getCache;
        // The row is read under the old generation; the revoke commits while the token is being decrypted.
        ctx.store.getCache = async (...args) => { const row = await read(...args); revoke(ctx); return row; };
        const raced = await ctx.broker.getToken(REQ);
        await assert.rejects(() => ctx.broker.assertCurrent(raced.lease), REVOKED);
        await assert.rejects(() => ctx.broker.assertCurrent(live.lease), REVOKED, "an earlier lease is refused too");
    }
});

test("F2 race regression: a revoke after the handoff's last cache write is refused at the dispatch boundary", async () => {
    let step = 0;
    const ctx = await setup({
        onSleep: async (c, clock) => { if (step++ === 0) await c.handOff(CANARY, clock + 60 * 60_000); },
    });
    const write = ctx.store.putCache;
    ctx.store.putCache = async (row) => { const ok = await write(row); ctx.store.markOwnerRevoked(); return ok; };
    const got = await ctx.broker.getToken(REQ);
    await assert.rejects(() => ctx.broker.assertCurrent(got.lease), REVOKED);
});

test("F2 the dispatch check fails closed without a lease or when the store cannot answer", async () => {
    const ctx = await setup({ options: { approvalTimeoutMs: 3_000 } });
    for (const lease of [undefined, null, {}, { rootSessionId: TREE }]) {
        await assert.rejects(() => ctx.broker.assertCurrent(lease), REVOKED);
    }
    await ctx.store.putCache({ rootSessionId: TREE, resource: "ado", owner: OWNER, envelope: await ctx.seal("cache", CANARY), expiresAt: ctx.now() + 3_600_000 });
    const got = await ctx.broker.getToken(REQ);
    ctx.store.isCurrent = async () => { throw new Error("db down"); };
    await assert.rejects(() => ctx.broker.assertCurrent(got.lease), (err) => typeof err?.code === "string" && err.code !== "" && !String(err.message).includes("db down"));
});

test("F2 last served is stamped only when a live cached token is served, never for an expired row", async () => {
    const ctx = await setup({ options: { approvalTimeoutMs: 3_000 } });
    const sealed = await ctx.seal("cache", CANARY);
    await ctx.store.putCache({ rootSessionId: TREE, resource: "ado", owner: OWNER, envelope: sealed, expiresAt: ctx.now() + 3_600_000 });
    await ctx.broker.getToken(REQ);
    assert.equal(ctx.store.served.length, 1);
    await ctx.store.putCache({ rootSessionId: TREE, resource: "ado", owner: OWNER, envelope: sealed, expiresAt: ctx.now() - 1_000 });
    await assert.rejects(() => ctx.broker.getToken(REQ));
    assert.equal(ctx.store.served.length, 1);
});

test("durable wait: no answer in 2 minutes marks the asking session waiting, ends its turn, and fails closed with a plain next step", async () => {
    const ended = [];
    const ctx = await setup({ options: { onApprovalWaiting: (sessionId) => { ended.push(sessionId); } } });
    const err = await ctx.broker.getToken(REQ).then(() => null, (e) => e);
    assert.equal(err?.code, "IDENTITY_TOKEN_APPROVAL_TIMEOUT");
    assert.match(err.message, /waiting on your approval/i);
    assert.match(err.message, /Retry and ask me/);
    assert.deepEqual([...ctx.store.waiting.values()].map((w) => [w.sessionId, w.rootSessionId, w.resource, w.owner.subject]),
        [["child-1", TREE, "ado", OWNER.subject]]);
    assert.deepEqual(ended, ["child-1"], "the asking session's turn is ended, so no worker is held");
});

test("durable wait: a revoke that lands between the timeout and the flag write leaves no waiting flag", async () => {
    const ctx = await setup();
    const write = ctx.store.markWaiting;
    const seen = [];
    ctx.store.markWaiting = async (row) => {
        seen.push([row.generation, row.ownerGeneration]);
        ctx.store.markOwnerRevoked();
        return write.call(ctx.store, row);
    };
    await assert.rejects(() => ctx.broker.getToken(REQ), (err) => err?.code === "IDENTITY_TOKEN_APPROVAL_TIMEOUT");
    assert.deepEqual(seen, [[0, 0]], "the flag write carries the expired request's generations");
    assert.equal(ctx.store.waiting.size, 0, "a stale flag is not written after the revoke");
});

test("durable wait: a failed flag write still fails closed; a renewal timeout is sign-in expired, not waiting", async () => {
    const ctx = await setup();
    ctx.store.markWaiting = async () => { throw new Error("db down"); };
    await assert.rejects(() => ctx.broker.getToken(REQ), (err) => err?.code === "IDENTITY_TOKEN_APPROVAL_TIMEOUT");
    const ctx2 = await setup();
    const old = await ctx2.seal("cache", CANARY);
    await ctx2.store.putCache({ rootSessionId: TREE, resource: "ado", owner: OWNER, envelope: old, expiresAt: ctx2.now() - 1_000 });
    await assert.rejects(() => ctx2.broker.getToken(REQ), (err) => err?.code === "IDENTITY_SIGNIN_EXPIRED");
    assert.equal(ctx2.store.waiting.size, 0);
});

test("durable wait: a late Allow of the expired request runs nothing; a wake asks again with a fresh request", async () => {
    let expiredId = null;
    const ctx = await setup({
        onSleep: async (c, clock) => {
            const request = [...c.store.requests.values()].at(-1);
            if (!expiredId || !request || request.requestId === expiredId || c.store.handoffs.has(request.requestId)) return;
            await c.handOff(CANARY, clock + 3_600_000);
        },
    });
    await assert.rejects(() => ctx.broker.getToken(REQ), (err) => err?.code === "IDENTITY_TOKEN_APPROVAL_TIMEOUT");
    const expired = [...ctx.store.requests.values()].at(-1);
    // The owner clicks Allow on the expired request: nothing is waiting on it, nothing is cached or run.
    await ctx.handOff(CANARY, ctx.now() + 3_600_000);
    ctx.advance(5_000);
    assert.equal(ctx.store.cache.size, 0, "a late Allow caches nothing");
    // The wake: a fresh call makes a new request with a new id, answered on its own.
    expiredId = expired.requestId;
    const got = await ctx.broker.getToken(REQ);
    assert.equal(got.token.reveal(), CANARY);
    const next = [...ctx.store.requests.values()].at(-1);
    assert.notEqual(next.requestId, expired.requestId);
    assert.equal(ctx.events.filter((e) => e.data.kind === "approval").length, 2);
    // The stale handoff of the expired request was never taken by the fresh call.
    assert.ok(ctx.store.handoffs.has(expired.requestId));
});

const CLAIMS_REFUSED = (err) => err?.code === "IDENTITY_TOKEN_CLAIMS_REFUSED" && err?.status === 403 && !String(err.message).includes("CANARY");
const ROLES_TOKEN = claimsJwt({ roles: ["Things.Read"], scp: "vso.code vso.work" }, "CANARY-roles");

/** A broker whose only request is answered with `token`, handed off once. */
const handingOff = (token) => {
    let handed = false;
    return setup({
        onSleep: async (c, clock) => {
            if (handed || c.store.requests.size === 0) return;
            handed = true;
            await c.handOff(token, clock + 60 * 60_000);
        },
    });
};

test("TOKEN-CLAIMS the broker refuses app tokens and any roles claim on handoff and on a cache hit; nothing is cached", async () => {
    const bad = [
        { idtyp: "app", scp: "vso.code vso.work" },
        { roles: ["vso.code"] },
        { roles: ["vso.code"], scp: "vso.code vso.work" },
        { roles: [], scp: "vso.code vso.work" },
        { roles: null, scp: "vso.code vso.work" },
    ];
    for (const claims of bad) {
        const ctx = await handingOff(claimsJwt(claims, "CANARY-claims"));
        await assert.rejects(() => ctx.broker.getToken(REQ), CLAIMS_REFUSED, JSON.stringify(claims));
        assert.equal(ctx.store.cache.size, 0);
        const ctx2 = await setup({ options: { approvalTimeoutMs: 3_000 } });
        await ctx2.store.putCache({ rootSessionId: TREE, resource: "ado", owner: OWNER, envelope: await ctx2.seal("cache", claimsJwt(claims, "CANARY-claims-cache")), expiresAt: ctx2.now() + 3_600_000 });
        await assert.rejects(() => ctx2.broker.getToken(REQ), CLAIMS_REFUSED, JSON.stringify(claims));
        assert.equal(ctx2.store.cache.size, 0, `${JSON.stringify(claims)}: the refused grant is dropped from the cache`);
        assert.equal(ctx2.events.length, 0, "no renewal asked for a refused grant");
        // The next call does not reuse it: it asks for a fresh approval.
        await assert.rejects(() => ctx2.broker.getToken(REQ), (err) => err?.code === "IDENTITY_TOKEN_APPROVAL_TIMEOUT");
        assert.equal(ctx2.events.at(-1).data.kind, "approval");
    }
    // A handoff that is not a readable JWT payload is refused the same way.
    const ctx = await handingOff("CANARY-not-a-jwt");
    await assert.rejects(() => ctx.broker.getToken(REQ), CLAIMS_REFUSED);
    assert.equal(ctx.store.cache.size, 0);
});

test("TOKEN-CLAIMS the broker does not filter scopes: write-capable, extra, missing or no scp grants are served", async () => {
    for (const claims of [
        { scp: "vso.code vso.work vso.work_write vso.code_write" },
        { scp: "vso.work" },
        { scp: "user_impersonation" },
        { scp: "   " },
        {},
    ]) {
        const token = claimsJwt(claims, "delegated-sig");
        const ctx = await handingOff(token);
        assert.equal((await ctx.broker.getToken(REQ)).token.reveal(), token, JSON.stringify(claims));
        assert.equal(ctx.store.cache.size, 1, `${JSON.stringify(claims)}: cached`);
        assert.equal((await ctx.broker.getToken(REQ)).token.reveal(), token, `${JSON.stringify(claims)}: served from cache`);
    }
});

test("TOKEN-CLAIMS a renewal handoff with a roles claim never replaces the cache", async () => {
    const ctx = await setup();
    const old = await ctx.seal("cache", OLD_TOKEN);
    await ctx.store.putCache({ rootSessionId: TREE, resource: "ado", owner: OWNER, envelope: old, expiresAt: ctx.now() + 2 * 60_000 });
    assert.equal((await ctx.broker.getToken(REQ)).token.reveal(), OLD_TOKEN);
    assert.equal(ctx.events.at(-1).data.kind, "renewal");
    await ctx.handOff(ROLES_TOKEN, ctx.now() + 3_600_000);
    const out = await ctx.broker.getToken(REQ);
    assert.equal(out.token.reveal(), OLD_TOKEN, "the refused renewal is not cached; the still-valid grant is served");
    assert.equal(JSON.stringify([...ctx.store.cache.values()]).includes("CANARY-roles"), false);
});

test("SCOPE-GRANT-RENEWAL-RACE a refused cache hit evicts only the version it read; a newer row written meanwhile survives", async () => {
    const ctx = await setup();
    const bad = await ctx.seal("cache", ROLES_TOKEN);
    await ctx.store.putCache({ rootSessionId: TREE, resource: "ado", owner: OWNER, envelope: bad, expiresAt: ctx.now() + 3_600_000 });
    const fresh = await ctx.seal("cache", CANARY);
    const read = ctx.store.getCache.bind(ctx.store);
    ctx.store.getCache = async (...args) => {
        const row = await read(...args);
        // A concurrent renewal commits a good row after this read.
        await ctx.store.putCache({ rootSessionId: TREE, resource: "ado", owner: OWNER, envelope: fresh, expiresAt: ctx.now() + 3_600_000, generation: 0 });
        ctx.store.getCache = read;
        return row;
    };
    await assert.rejects(() => ctx.broker.getToken(REQ), CLAIMS_REFUSED);
    assert.equal(ctx.store.evictions.length, 1);
    assert.equal(ctx.store.evictions[0].generation, 0, "the eviction names the version it rejected");
    assert.equal(ctx.store.cache.size, 1, "the newer row is not deleted");
    assert.equal(ctx.store.generations.get(TREE) ?? 0, 0, "nothing was invalidated for a row already replaced");
    assert.equal((await ctx.broker.getToken(REQ)).token.reveal(), CANARY);
});

test("SCOPE-GRANT-RENEWAL-RACE an eviction invalidates outstanding renewals: a renewal taken before it cannot commit after it", async () => {
    const { createIdentityTokenBroker } = await loadBroker();
    const { resolveIdentityTokenResources } = await loadResources();
    const ctx = await setup({ options: { approvalTimeoutMs: 3_000 } });
    const brokerB = createIdentityTokenBroker({
        store: ctx.store, keyProvider: ctx.keyProvider, resources: resolveIdentityTokenResources({}),
        recordEvent: async () => {}, now: ctx.now, sleep: async (ms) => { ctx.advance(ms); }, pollMs: 1_000,
        env: fixtureKeyProviderEnv(), approvalTimeoutMs: 3_000,
    });
    // Worker A serves a token near expiry and asks for a silent renewal.
    await ctx.store.putCache({ rootSessionId: TREE, resource: "ado", owner: OWNER, envelope: await ctx.seal("cache", OLD_TOKEN), expiresAt: ctx.now() + 2 * 60_000 });
    assert.equal((await ctx.broker.getToken(REQ)).token.reveal(), OLD_TOKEN);
    assert.equal(ctx.events.at(-1).data.kind, "renewal");
    const RENEWED = fakeJwt("vso.code vso.work", "CANARY-renewed");
    await ctx.handOff(RENEWED, ctx.now() + 3_600_000);
    // Worker A takes the renewal handoff; before it caches it, worker B refuses the cached row and evicts it.
    const take = ctx.store.takeHandoff.bind(ctx.store);
    ctx.store.takeHandoff = async (...args) => {
        const h = await take(...args);
        ctx.store.takeHandoff = take;
        // A refused row replaces the cached one (same generation); worker B reads it, refuses it and evicts it.
        await ctx.store.putCache({ rootSessionId: TREE, resource: "ado", owner: OWNER, envelope: await ctx.seal("cache", ROLES_TOKEN), expiresAt: ctx.now() + 3_600_000, generation: 0 });
        await assert.rejects(() => brokerB.getToken(REQ), CLAIMS_REFUSED);
        return h;
    };
    await assert.rejects(() => ctx.broker.getToken(REQ));
    assert.equal(JSON.stringify([...ctx.store.cache.values()]).includes("CANARY-renewed"), false, "the renewal never commits after the eviction");
    assert.equal(ctx.store.generations.get(TREE), 1);
});

// ── WF-SCRIPT-TOOLS: a non-interactive caller (a Workflow script step) never asks the owner ──

test("WF-SCRIPT-TOOLS non-interactive: a live cached token is served; near expiry no renewal is requested", async () => {
    const ctx = await setup();
    const sealed = await ctx.seal("cache", CANARY);
    await ctx.store.putCache({ rootSessionId: TREE, resource: "ado", owner: OWNER, envelope: sealed, expiresAt: ctx.now() + 2 * 60_000 });
    const out = await ctx.broker.getToken({ ...REQ, interactive: false });
    assert.equal(out.token.reveal(), CANARY);
    assert.equal(ctx.allEvents.length, 0, "no approval or renewal event");
    assert.equal(ctx.store.requests.size, 0, "no request row");
});

test("WF-SCRIPT-TOOLS non-interactive: no cache or an expired cache answers IDENTITY_GRANT_REQUIRED; nothing is asked or revoked", async () => {
    const ctx = await setup();
    await assert.rejects(() => ctx.broker.getToken({ ...REQ, interactive: false }), (err) => err?.code === "IDENTITY_GRANT_REQUIRED");
    const old = await ctx.seal("cache", CANARY);
    await ctx.store.putCache({ rootSessionId: TREE, resource: "ado", owner: OWNER, envelope: old, expiresAt: ctx.now() - 1_000 });
    await assert.rejects(() => ctx.broker.getToken({ ...REQ, interactive: false }), (err) => err?.code === "IDENTITY_GRANT_REQUIRED"
        && !String(err.message).includes(CANARY));
    assert.equal(ctx.allEvents.length, 0, "no approval or renewal event");
    assert.equal(ctx.store.requests.size, 0, "no request row");
    assert.equal(ctx.store.cache.size, 1, "the expired row is left for the interactive path");
});
