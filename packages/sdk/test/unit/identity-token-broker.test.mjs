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
            return cache.get(k(root, resource, owner.provider, owner.subject)) ?? null;
        },
        async markCacheServed(root, resource, owner) {
            served.push(k(root, resource, owner.provider, owner.subject));
        },
        async putCache(row) {
            if (row.generation !== undefined && row.generation !== gen(row.rootSessionId)) return false;
            if (row.ownerGeneration !== undefined && row.ownerGeneration !== ownerGeneration) return false;
            cache.set(k(row.rootSessionId, row.resource, row.owner.provider, row.owner.subject), { envelope: row.envelope, expiresAt: row.expiresAt });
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

test("ADO is pinned to the vso.code scope the owner's app has consent for; configuration cannot change it", async () => {
    const { resolveIdentityTokenResources } = await loadResources();
    const defaults = resolveIdentityTokenResources({});
    assert.equal(defaults.ado.resource, "499b84ac-1321-427f-aa17-267ca6975798");
    assert.equal(defaults.ado.scope, "499b84ac-1321-427f-aa17-267ca6975798/vso.code");
    assert.ok(defaults.ado.audiences.includes("499b84ac-1321-427f-aa17-267ca6975798"));
    assert.throws(
        () => resolveIdentityTokenResources({
            PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify({ ado: { scope: "499b84ac-1321-427f-aa17-267ca6975798/vso.work" } }),
        }),
        (err) => err?.code === "IDENTITY_TOKEN_RESOURCE_INVALID",
        "the pinned ado scope cannot be widened",
    );
    assert.throws(
        () => resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify({ x: { scope: "offline_access" } }) }),
        (err) => err?.code === "IDENTITY_TOKEN_RESOURCE_INVALID",
        "offline_access (refresh tokens) is never a resource scope",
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
    assert.equal(event.data.scope, "499b84ac-1321-427f-aa17-267ca6975798/vso.code");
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

// Security F1 (owner decision): the approval event and the request row carry the tool call as a route
// template only. No prompt text, no session title, no query, body or header, and user path values become placeholders.
test("F1 the approval event and request row carry no prompt text and no session title", async () => {
    const ctx = await setup({ options: { approvalTimeoutMs: 3_000 } });
    const req = {
        ...REQ,
        sessionId: "child-1",
        call: {
            toolName: "ado_rest", httpMethod: "get", httpPath: "/org/_apis/connectionData?token=leak#frag",
            resourceOrganization: "org", authorization: `Bearer ${CANARY}`, body: CANARY,
            promptExcerpt: "Please list my work items", askingSessionTitle: "Work item helper", parentSessionTitle: "Owner root",
        },
    };
    await assert.rejects(() => ctx.broker.getToken(req), (err) => err?.code === "IDENTITY_TOKEN_APPROVAL_TIMEOUT");
    const [event] = ctx.events;
    assert.deepEqual(Object.keys(event.data).sort(), [
        "action", "agent", "askingSessionId", "expiresAt", "httpMethod", "httpRoute", "kind", "requestId", "resource",
        "resourceOrganization", "rootSessionId", "scope", "toolName",
    ]);
    assert.equal(event.data.httpRoute, "/{organization}/_apis/connectionData");
    assert.equal(event.data.httpMethod, "GET");
    const [row] = [...ctx.store.requests.values()];
    assert.deepEqual(row.context, { toolName: "ado_rest", httpMethod: "GET", httpRoute: "/{organization}/_apis/connectionData", resourceOrganization: "org" });
    const dump = JSON.stringify([ctx.allEvents, [...ctx.store.requests.values()]]);
    for (const needle of [CANARY, "leak", "authorization", "Please list", "Work item helper", "Owner root", "promptExcerpt", "Title"]) {
        assert.equal(dump.includes(needle), false, `persisted ${needle}`);
    }
});

test("F1 user path values become placeholders; only fixed API words, the organization and a plain project name are kept", async () => {
    const { identityTokenRouteTemplate } = await loadBroker();
    const cases = [
        ["/org/Fabrikam%20Web/_apis/wit/workitems/123", { route: "/{organization}/{project}/_apis/wit/workitems/{id}", organization: "org", project: "Fabrikam Web" }],
        ["/org/proj/_apis/wit/wiql", { route: "/{organization}/{project}/_apis/wit/wiql", organization: "org", project: "proj" }],
        ["/org/proj/team-a/_apis/work/teamsettings/iterations", { route: "/{organization}/{project}/{team}/_apis/work/teamsettings/iterations", organization: "org", project: "proj" }],
        ["/org/proj/_apis/git/repositories/secret-repo/items", { route: "/{organization}/{project}/_apis/git/repositories/{value}/items", organization: "org", project: "proj" }],
        ["/org/_apis/git/repositories/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0/pullrequests/42/threads", { route: "/{organization}/_apis/git/repositories/{id}/pullrequests/{id}/threads", organization: "org" }],
        ["/org/_apis/wit/queries/My%20Queries/Ship%20it%20%E2%80%AE", { route: "/{organization}/_apis/wit/queries/{value}/{value}", organization: "org" }],
        ["/org/Proj%E2%80%AEevil/_apis/projects", { route: "/{organization}/{project}/_apis/projects", organization: "org" }],
        ["/org/proj/notapi/stuff", { route: "/{organization}/{project}/{team}/{value}", organization: "org", project: "proj" }],
    ];
    for (const [path, expected] of cases) {
        assert.deepEqual(identityTokenRouteTemplate(path), expected, path);
    }
    const ctx = await setup({ options: { approvalTimeoutMs: 3_000 } });
    await assert.rejects(() => ctx.broker.getToken({ ...REQ, call: { toolName: "ado_rest", httpMethod: "POST", httpPath: "/org/Secret%20Project/_apis/wit/workitems/987654", resourceOrganization: "org" } }));
    assert.equal(ctx.events[0].data.httpRoute, "/{organization}/{project}/_apis/wit/workitems/{id}");
    assert.equal(ctx.events[0].data.resourceProject, "Secret Project");
    assert.equal(JSON.stringify(ctx.allEvents).includes("987654"), false, "the work item number is not persisted");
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
