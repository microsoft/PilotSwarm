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

const CANARY = "CANARY-eyJ0eXAiOiJKV1Qi.s2-broker-canary.sig";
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

test("ADO is pinned to exactly the vso.code + vso.work scopes the owner's app has consent for; configuration cannot change it", async () => {
    const { resolveIdentityTokenResources } = await loadResources();
    const defaults = resolveIdentityTokenResources({});
    assert.equal(defaults.ado.resource, "499b84ac-1321-427f-aa17-267ca6975798");
    assert.equal(defaults.ado.scope, "499b84ac-1321-427f-aa17-267ca6975798/vso.code 499b84ac-1321-427f-aa17-267ca6975798/vso.work");
    assert.ok(defaults.ado.audiences.includes("499b84ac-1321-427f-aa17-267ca6975798"));
    assert.throws(
        () => resolveIdentityTokenResources({
            PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify({ ado: { scope: "499b84ac-1321-427f-aa17-267ca6975798/vso.code" } }),
        }),
        (err) => err?.code === "IDENTITY_TOKEN_RESOURCE_INVALID",
        "the pinned ado scope cannot be widened",
    );
    assert.throws(
        () => resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify({ x: { scope: "offline_access" } }) }),
        (err) => err?.code === "IDENTITY_TOKEN_RESOURCE_INVALID",
        "offline_access (refresh tokens) is never a resource scope",
    );
    assert.throws(
        () => resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify({ x: { scope: "api://example/.default" } }) }),
        (err) => err?.code === "IDENTITY_TOKEN_RESOURCE_INVALID",
        "/.default is never requested; each scope is named",
    );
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
    assert.equal(event.data.scope, "499b84ac-1321-427f-aa17-267ca6975798/vso.code 499b84ac-1321-427f-aa17-267ca6975798/vso.work");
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
    const old = await ctx.seal("cache", "old-token");
    await ctx.store.putCache({ rootSessionId: TREE, resource: "ado", owner: OWNER, envelope: old, expiresAt: ctx.now() + 2 * 60_000 });
    const first = await ctx.broker.getToken(REQ);
    assert.equal(first.token.reveal(), "old-token");
    assert.equal(ctx.events.at(-1).data.kind, "renewal");
    await ctx.handOff(CANARY, ctx.now() + 3_600_000);
    const out = await ctx.broker.getToken(REQ);
    assert.equal(out.token.reveal(), CANARY);
    assert.equal(ctx.store.handoffs.size, 0);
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
    assert.deepEqual(row.context, expected);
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
