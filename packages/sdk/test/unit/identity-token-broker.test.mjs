/**
 * Identity sessions — the worker token broker.
 *
 * getToken(tree, resource): stored-token hit, else an "approval requested" event (no
 * token in it), wait up to 2 minutes for the portal's encrypted handoff, take
 * it once, store it encrypted and bound to (tree, resource, owner). Deny and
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
import { createFixtureKeyProvider, fixtureKeyProviderEnv, resetFixtureVault, FIXTURE_RESOURCE, FIXTURE_RESOURCE_KEY, FIXTURE_RESOURCES_JSON } from "../support/identity-token-fixture.mjs";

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
const CANARY = fakeJwt("code.read items.read", "CANARY-s2-broker-canary-sig");
const OLD_TOKEN = fakeJwt("code.read items.read", "old-token");
const OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });
const TREE = "root-1";
const KEY = crypto.randomBytes(32).toString("base64");

import { memoryStore, setup } from "../support/identity-token-broker-fixture.mjs";

const REQ = { sessionId: "child-1", rootSessionId: TREE, owner: OWNER, resourceKey: FIXTURE_RESOURCE_KEY, action: "read connection data", agent: "generic" };

test("every resource is requested as <resource>/.default from configuration; there are no built-in resources", async () => {
    const { resolveIdentityTokenResources } = await loadResources();
    assert.deepEqual(resolveIdentityTokenResources({}), {}, "no resource without configuration");
    const fixture = resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON })[FIXTURE_RESOURCE_KEY];
    assert.equal(fixture.resource, FIXTURE_RESOURCE);
    assert.equal(fixture.scope, `${FIXTURE_RESOURCE}/.default`);
    assert.deepEqual(fixture.audiences, [FIXTURE_RESOURCE]);
    assert.equal(fixture.displayName, "Example API");
    // A made-up resource from configuration: its scope is derived, its audience defaults to the resource.
    const env = (cfg) => ({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify(cfg) });
    const widgets = resolveIdentityTokenResources(env({ widgets: { provider: "entra", resource: "api://contoso-widgets/" } })).widgets;
    assert.deepEqual({ resource: widgets.resource, scope: widgets.scope, audiences: widgets.audiences },
        { resource: "api://contoso-widgets", scope: "api://contoso-widgets/.default", audiences: ["api://contoso-widgets"] });
    assert.equal(resolveIdentityTokenResources(env({ widgets: { provider: "entra", resource: "api://contoso-widgets", scope: "api://contoso-widgets/.default" } })).widgets.scope,
        "api://contoso-widgets/.default", "the same derived scope may be spelled out");
    const refused = [
        [{ widgets: { scope: "offline_access" } }, "a resource is required"],
        [{ widgets: { provider: "entra", resource: "api://contoso-widgets", scope: "api://contoso-widgets/Widgets.Read" } }, "a resource cannot name its scopes"],
        [{ widgets: { provider: "entra", resource: "api://contoso-widgets", scope: "api://contoso-widgets/.default offline_access" } }, "no refresh-token scope"],
        [{ widgets: { provider: "entra", resource: "api://contoso-widgets/.default" } }, "the resource is not a scope"],
        [{ widgets: { provider: "entra", resource: "api://contoso widgets" } }, "a malformed resource"],
        [{ "Bad Key": { provider: "entra", resource: "api://contoso-widgets" } }, "a malformed key"],
    ];
    for (const [cfg, why] of refused) {
        assert.throws(() => resolveIdentityTokenResources(env(cfg)), (err) => err?.code === "IDENTITY_TOKEN_RESOURCE_INVALID", why);
    }
});

test("stored-token miss: posts an approval event with no token, takes the handoff once, stores it encrypted", async () => {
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
    assert.equal(event.data.resource, FIXTURE_RESOURCE_KEY);
    assert.equal(event.data.scope, `${FIXTURE_RESOURCE}/.default`);
    assert.equal(event.data.action, "read connection data");
    assert.equal(event.data.kind, "approval");
    assert.equal(typeof event.data.requestId, "string");
    assert.equal(JSON.stringify(ctx.allEvents).includes(CANARY), false, "no token in the event");
    assert.equal(ctx.store.handoffs.size, 0, "handoff consumed");
    const cached = [...ctx.store.tokens.values()][0];
    assert.ok(cached, "stored");
    assert.equal(JSON.stringify(cached).includes(CANARY), false, "the token store holds ciphertext only");
    // Cache lifetime = token exp minus skew.
    assert.ok(cached.expiresAt < ctx.now() + 60 * 60_000 && cached.expiresAt > ctx.now() + 50 * 60_000);

    // A later call hits the token store: no new event, no wait.
    const before = ctx.now();
    const again = await ctx.broker.getToken(REQ);
    assert.equal(again.token.reveal(), CANARY);
    assert.equal(ctx.events.length, 1);
    assert.equal(ctx.now(), before);
});

test("each prompt logs one line naming its session and resource, never a token; no request means no prompt", async () => {
    const lines = [];
    let handed = false;
    const ctx = await setup({
        options: { log: (line) => lines.push(line) },
        onSleep: async (c, clock) => {
            if (handed || c.store.requests.size === 0) return;
            handed = true;
            await c.handOff(CANARY, clock + 60 * 60_000);
        },
    });
    assert.deepEqual(lines, [], "creating the broker prompts nothing");
    await ctx.broker.getToken(REQ);
    assert.equal(lines.length, 1);
    const line = JSON.parse(lines[0]);
    assert.equal(line.event, "identity_token_prompt");
    assert.equal(line.sessionId, "child-1");
    assert.equal(line.rootSessionId, REQ.rootSessionId);
    assert.equal(line.resource, FIXTURE_RESOURCE_KEY);
    assert.equal(line.kind, "approval");
    assert.equal(lines[0].includes(CANARY), false);
    await ctx.broker.getToken(REQ);
    assert.equal(lines.length, 1, "a stored token raises no second prompt");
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

test("a stored value bound to another tree is not usable here", async () => {
    const ctx = await setup({ options: { approvalTimeoutMs: 3_000 } });
    const { sealIdentityToken } = await loadCrypto();
    const foreign = await sealIdentityToken(ctx.keyProvider, {
        purpose: "cache", rootSessionId: "root-OTHER", resource: FIXTURE_RESOURCE_KEY, ownerProvider: OWNER.provider, ownerSubject: OWNER.subject,
    }, CANARY);
    await ctx.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: foreign, expiresAt: ctx.now() + 3_600_000 });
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

test("near expiry with a tab open: the stored token is served and one silent renewal is requested", async () => {
    const ctx = await setup();
    const sealed = await ctx.seal("cache", CANARY);
    await ctx.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: sealed, expiresAt: ctx.now() + 2 * 60_000 });
    const out = await ctx.broker.getToken(REQ);
    assert.equal(out.token.reveal(), CANARY);
    assert.equal(ctx.events.length, 1);
    assert.equal(ctx.events[0].data.kind, "renewal");
    await ctx.broker.getToken(REQ);
    assert.equal(ctx.events.length, 1, "one renewal request while one is pending");
});

test("a renewal handoff is picked up on the next call and replaces the stored token", async () => {
    const ctx = await setup();
    const old = await ctx.seal("cache", OLD_TOKEN);
    await ctx.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: old, expiresAt: ctx.now() + 2 * 60_000 });
    const first = await ctx.broker.getToken(REQ);
    assert.equal(first.token.reveal(), OLD_TOKEN);
    assert.equal(ctx.events.at(-1).data.kind, "renewal");
    await ctx.handOff(CANARY, ctx.now() + 3_600_000);
    const out = await ctx.broker.getToken(REQ);
    assert.equal(out.token.reveal(), CANARY);
    assert.equal(ctx.store.handoffs.size, 0);
});

test("a renewal the store rejects as written by an outdated release returns no token, not the live stored token", async () => {
    const ctx = await setup();
    const old = await ctx.seal("cache", OLD_TOKEN);
    await ctx.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: old, expiresAt: ctx.now() + 2 * 60_000 });
    await ctx.broker.getToken(REQ);
    assert.equal(ctx.events.at(-1).data.kind, "renewal");
    await ctx.handOff(CANARY, ctx.now() + 3_600_000);
    const { IdentitySessionError } = await import("../../dist/identity-sessions.js");
    // As the PG store maps the writer-epoch fence.
    ctx.store.putStoredToken = async () => {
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
        store: memoryStore(), keyProvider: null, resources: resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON }),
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

// Security F1 (owner decisions): the approval event and the request row carry a resource-generic tool call only:
// tool name, the resource's configured display name, the tool's own target and route template when they pass the
// fixed character checks (else every path segment masked), and the method. No prompt text, title, query, body,
// header or tool argument.
const DESCRIBE = Object.freeze({ routeTemplate: "/{project}/items/{id}", target: "contoso", readOnly: true });

test("F1 the approval event and request row carry no prompt text and no session title", async () => {
    const ctx = await setup({ options: { approvalTimeoutMs: 3_000 } });
    const req = {
        ...REQ,
        sessionId: "child-1",
        call: {
            toolName: "example_rest", httpMethod: "get", httpPath: "/contoso/items/42?token=leak#frag", describe: DESCRIBE,
            authorization: `Bearer ${CANARY}`, body: CANARY,
            promptExcerpt: "Please list my work items", askingSessionTitle: "Work item helper", parentSessionTitle: "Owner root",
        },
    };
    await assert.rejects(() => ctx.broker.getToken(req), (err) => err?.code === "IDENTITY_TOKEN_APPROVAL_TIMEOUT");
    const [event] = ctx.events;
    assert.deepEqual(Object.keys(event.data).sort(), [
        "action", "agent", "askingSessionId", "expiresAt", "kind", "maskedCall", "provider", "requestId", "resource",
        "rootSessionId", "scope", "target", "targetBinding", "toolName",
    ]);
    const expected = { toolName: "example_rest", provider: "Example API", target: "contoso", maskedCall: "GET /{project}/items/{id}" };
    for (const [key, value] of Object.entries(expected)) assert.equal(event.data[key], value, key);
    const [row] = [...ctx.store.requests.values()];
    assert.deepEqual(row.context, { ...expected, requestedScope: event.data.scope, targetBinding: event.data.targetBinding });
    assert.match(event.data.targetBinding, /^[A-Za-z0-9_-]{43}$/, "the binding is a fixed-length hash, never target data");
    const dump = JSON.stringify([ctx.allEvents, [...ctx.store.requests.values()]]);
    for (const needle of [CANARY, "leak", "authorization", "Please list", "Work item helper", "Owner root", "promptExcerpt", "Title", "httpRoute", "httpPath", "readOnly"]) {
        assert.equal(dump.includes(needle), false, `persisted ${needle}`);
    }
});

test("F1 without a valid route template every path segment becomes a placeholder; query and fragment are dropped", async () => {
    const { identityTokenMaskedPath, identityTokenCallContext } = await loadBroker();
    const cases = [
        ["/org/Fabrikam%20Web/items/123", "/{value}/{value}/{value}/{value}"],
        ["/org/proj/items?q=secret#frag", "/{value}/{value}/{value}"],
        ["/org/Proj%E2%80%AEevil/projects", "/{value}/{value}/{value}"],
        ["", ""],
        [undefined, ""],
        [7, ""],
    ];
    for (const [path, route] of cases) assert.equal(identityTokenMaskedPath(path), route, String(path));
    const resource = { displayName: "Example API" };
    const call = (describe) => ({ toolName: "example_rest", httpMethod: "GET", httpPath: "/contoso/secret-repo/items/7", describe });
    assert.equal(identityTokenCallContext(resource, call({ routeTemplate: "/{project}/items/{id}" })).maskedCall, "GET /{project}/items/{id}");
    // A template with a query, spaces, control or bidi characters, no leading slash or over 400 characters is dropped.
    for (const routeTemplate of ["/{project}/items?id=7", "/a b", "/a\nb", "/a\u202eb", "items/{id}", `/${"a".repeat(400)}`, 7, null]) {
        assert.equal(identityTokenCallContext(resource, call({ routeTemplate })).maskedCall, "GET /{value}/{value}/{value}/{value}", JSON.stringify(routeTemplate));
    }
});

test("F1 the target comes only from the tool's description and only when it passes the fixed character check", async () => {
    const { identityTokenCallContext } = await loadBroker();
    const resource = { displayName: "Example API" };
    const call = (describe, extra = {}) => ({ toolName: "example_rest", httpMethod: "GET", httpPath: "/contoso/items", describe, ...extra });
    assert.deepEqual(identityTokenCallContext(resource, call({ routeTemplate: "/{account}/items", target: "contoso" })),
        { provider: "Example API", toolName: "example_rest", target: "contoso", maskedCall: "GET /{account}/items" });
    // A target with spaces, slashes, control characters or over 80 characters gives none.
    for (const target of ["two words", "a/b", "a\u202eb", "x".repeat(81), "", 7]) {
        assert.equal("target" in identityTokenCallContext(resource, call({ target })), false, JSON.stringify(target));
    }
    // Free-form fields on the call itself are never a target.
    assert.equal("target" in identityTokenCallContext(resource, call(undefined, { target: "contoso", resourceOrganization: "contoso" })), false);
    // The provider is the resource's display name; no resource gives no provider. A malformed tool name is dropped.
    assert.deepEqual(identityTokenCallContext(null, { toolName: "x" }), { toolName: "x" });
    assert.deepEqual(identityTokenCallContext(resource, { toolName: "bad name" }), { provider: "Example API" });
});

test("F1 regression: a credential-like string in tool args never reaches the stored request context or the approval events", async () => {
    const SECRET = "pat token abc123SECRETxyz";
    const ctx = await setup({ options: { approvalTimeoutMs: 3_000 } });
    await assert.rejects(() => ctx.broker.getToken({ ...REQ, sessionId: "child-1", call: {
        toolName: "example_rest", httpMethod: "POST",
        httpPath: `/contoso/${encodeURIComponent(SECRET)}/items/987654?q=${encodeURIComponent(SECRET)}`,
        describe: { routeTemplate: `/{project}/${SECRET}`, target: SECRET, action: SECRET },
        project: SECRET, resourceProject: SECRET, resourceOrganization: SECRET, target: SECRET, provider: SECRET,
        maskedCall: SECRET, args: { query: SECRET }, body: SECRET,
    } }));
    const data = ctx.events[0].data;
    assert.equal(data.maskedCall, "POST /{value}/{value}/{value}/{value}");
    assert.equal("target" in data, false, "no target that fails the check");
    assert.equal(data.provider, "Example API");
    const dump = JSON.stringify([ctx.allEvents, [...ctx.store.requests.values()]]);
    for (const needle of ["SECRET", "abc123", "pat token", "pat%20token", "987654", "resourceProject", "project\"", "resourceOrganization"]) {
        assert.equal(dump.includes(needle), false, `persisted ${needle}`);
    }
});

const SCOPE = `${FIXTURE_RESOURCE}/.default`;

test("BOUND-SCOPE one bound scope: the event and the request row carry exactly the scope the sign-in acquires", async () => {
    const ctx = await setup({ options: { approvalTimeoutMs: 3_000 } });
    await assert.rejects(() => ctx.broker.getToken({ ...REQ, call: { toolName: "example_rest", httpMethod: "POST", httpPath: "/contoso/items/query", describe: DESCRIBE } }),
        (err) => err?.code === "IDENTITY_TOKEN_APPROVAL_TIMEOUT");
    const { data } = ctx.events[0];
    const [row] = [...ctx.store.requests.values()];
    assert.equal(data.scope, SCOPE, "the event names the scope the browser acquires");
    assert.equal(row.context.requestedScope, SCOPE, "the request row is bound to the same scope");
    assert.match(row.context.targetBinding, /^[A-Za-z0-9_-]{43}$/);
    assert.equal("requestedScope" in data, false, "the event carries the bound scope once, as scope");
});

test("BOUND-TARGET a live approval is refused when the current provider target changes", async () => {
    const ctx = await setup();
    await assert.rejects(
        () => ctx.broker.getToken({ ...REQ, deferApproval: true }),
        (err) => err?.code === "IDENTITY_SIGNIN_PENDING",
    );
    const [open] = [...ctx.store.requests.values()];
    open.context.targetBinding = "A".repeat(43);
    await assert.rejects(
        () => ctx.broker.getToken({ ...REQ, deferApproval: true }),
        (err) => err?.code === "IDENTITY_SIGNIN_PENDING",
    );
    assert.equal(ctx.store.requests.size, 2, "changed target requires a fresh approval");
});

test("PRV-03 a legacy row or handoff (no credential metadata) is never served: it is dropped and a fresh approval is asked", async () => {
    const { FIXTURE_RESOURCE } = await import("../support/identity-token-fixture.mjs");
    // Even a token whose audience names this exact target: its historical owner cannot be proven.
    for (const aud of [FIXTURE_RESOURCE, "api://other-service", "API://EXAMPLE-API"]) {
        const ctx = await setup({ options: { approvalTimeoutMs: 3_000 } });
        await ctx.store.putStoredToken({
            rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER,
            envelope: await ctx.seal("cache", claimsJwt({ aud, scp: "items.read" }, "CANARY-legacy-row"), { legacy: true }),
            expiresAt: ctx.now() + 3_600_000,
        });
        let served;
        await assert.rejects(async () => { served = await ctx.broker.getToken(REQ); }, (err) => err?.code === "IDENTITY_TOKEN_APPROVAL_TIMEOUT", aud);
        assert.equal(served, undefined, `${aud}: nothing served`);
        assert.equal(ctx.store.tokens.size, 0, `${aud}: the legacy row is dropped`);
        assert.equal(ctx.events.at(-1).data.kind, "approval", `${aud}: the owner is asked afresh`);
    }
    // A legacy handoff (an older portal answering) is refused too; nothing is stored.
    const ctx = await setup({ options: { approvalTimeoutMs: 3_000 }, onSleep: async (c) => {
        if (c.store.requests.size && !c.handedOff) {
            c.handedOff = true;
            await c.handOff(claimsJwt({ aud: FIXTURE_RESOURCE, scp: "items.read" }, "CANARY-legacy-handoff"), c.now() + 3_600_000, {}, { legacy: true });
        }
    } });
    let served;
    await assert.rejects(async () => { served = await ctx.broker.getToken(REQ); });
    assert.equal(served, undefined);
    assert.equal(ctx.store.tokens.size, 0);
    // Current rows (with provider and kind) are served as before.
    const ok = await setup({ options: { approvalTimeoutMs: 3_000 } });
    const token = claimsJwt({ aud: FIXTURE_RESOURCE, scp: "items.read" }, "CANARY-current");
    await ok.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: await ok.seal("cache", token), expiresAt: ok.now() + 3_600_000 });
    const grant = await ok.broker.getToken(REQ);
    assert.equal(typeof grant.token === "string" ? grant.token : grant.token.reveal(), token);
    assert.deepEqual(grant.credential, { version: 1, provider: "entra", kind: "bearer" });
});

test("PRV-04 a changed target (host or audience) gets nothing until the owner approves afresh: neither the old renewal nor the stored token", async () => {
    const { resolveIdentityTokenResources } = await loadResources();
    const resolved = resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON });
    for (const change of [{ hosts: ["new.example.test"] }, { audiences: [...resolved[FIXTURE_RESOURCE_KEY].audiences, "api://added"] }]) {
        const label = JSON.stringify(change);
        const resources = { [FIXTURE_RESOURCE_KEY]: { ...resolved[FIXTURE_RESOURCE_KEY] } };
        const ctx = await setup({ options: { resources, approvalTimeoutMs: 3_000 } });
        await ctx.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: await ctx.seal("cache", OLD_TOKEN), expiresAt: ctx.now() + 2 * 60_000 });
        await ctx.broker.getToken(REQ);
        assert.equal(ctx.events.at(-1).data.kind, "renewal");
        await ctx.handOff(CANARY, ctx.now() + 3_600_000);
        resources[FIXTURE_RESOURCE_KEY] = { ...resources[FIXTURE_RESOURCE_KEY], ...change };
        let served;
        await assert.rejects(async () => { served = await ctx.broker.getToken(REQ); }, (err) => err?.code === "IDENTITY_TOKEN_APPROVAL_TIMEOUT", label);
        assert.equal(served, undefined, `${label}: no grant for the changed target`);
        assert.equal(ctx.store.handoffs.size, 1, `${label}: the stale renewal answer is left unconsumed`);
        assert.equal(ctx.store.tokens.size, 0, `${label}: the token approved for the old target is dropped`);
        assert.equal(ctx.events.at(-1).data.kind, "approval", `${label}: the owner is asked afresh`);
    }
    // Without any renewal in flight: a stored token approved for another target, or one that names no target, is not served.
    for (const [label, sealOpts] of [["other target", { target: "B".repeat(43) }], ["no target", { untargeted: true }]]) {
        const ctx = await setup({ options: { approvalTimeoutMs: 3_000 } });
        await ctx.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: await ctx.seal("cache", CANARY, sealOpts), expiresAt: ctx.now() + 3_600_000 });
        let served;
        await assert.rejects(async () => { served = await ctx.broker.getToken(REQ); }, (err) => err?.code === "IDENTITY_TOKEN_APPROVAL_TIMEOUT", label);
        assert.equal(served, undefined, `${label}: nothing served`);
        assert.equal(ctx.store.tokens.size, 0, `${label}: the row is dropped`);
        assert.equal(ctx.events.at(-1).data.kind, "approval", `${label}: the owner is asked afresh`);
    }
    // The stored target is authenticated: relabelling a row sealed for another target does not open it.
    {
        const ctx = await setup({ options: { approvalTimeoutMs: 3_000 } });
        const envelope = { ...(await ctx.seal("cache", CANARY, { target: "B".repeat(43) })), credentialTarget: ctx.currentTarget() };
        await ctx.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope, expiresAt: ctx.now() + 3_600_000 });
        let served;
        await assert.rejects(async () => { served = await ctx.broker.getToken(REQ); });
        assert.equal(served, undefined, "a relabelled row is not served");
    }
    // Control: an unchanged (or merely reordered) target consumes the renewal, and the token it stores is served.
    const resources = { [FIXTURE_RESOURCE_KEY]: { ...resolved[FIXTURE_RESOURCE_KEY], hosts: ["a.example.test", "b.example.test"] } };
    const ctx = await setup({ options: { resources } });
    await ctx.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: await ctx.seal("cache", OLD_TOKEN), expiresAt: ctx.now() + 2 * 60_000 });
    await ctx.broker.getToken(REQ);
    await ctx.handOff(CANARY, ctx.now() + 3_600_000);
    resources[FIXTURE_RESOURCE_KEY] = { ...resources[FIXTURE_RESOURCE_KEY], hosts: ["b.example.test", "a.example.test"] };
    assert.equal((await ctx.broker.getToken(REQ)).token.reveal(), CANARY);
    assert.equal((await ctx.broker.getToken(REQ)).token.reveal(), CANARY, "the renewed row names the target and is served");
});

test("BOUND-SCOPE a resource with no canonical scope is refused before anything is asked", async () => {
    const { identityTokenRequestScope } = await loadBroker();
    assert.equal(identityTokenRequestScope({ scope: `${FIXTURE_RESOURCE}/code.read` }), `${FIXTURE_RESOURCE}/code.read`);
    for (const scope of [undefined, "", ` ${FIXTURE_RESOURCE}/code.read`, `${FIXTURE_RESOURCE}/code.read\n${FIXTURE_RESOURCE}/items.read`, "a;b"]) {
        assert.throws(() => identityTokenRequestScope({ scope }), (err) => err?.code === "IDENTITY_TOKEN_SCOPE_UNBOUND" && err?.status === 500, JSON.stringify(scope));
    }
    const configured = (await loadResources()).resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON });
    const unbound = await setup({ options: { approvalTimeoutMs: 3_000,
        resources: { ...configured, [FIXTURE_RESOURCE_KEY]: { ...configured[FIXTURE_RESOURCE_KEY], scope: "a;b" } } } });
    await assert.rejects(() => unbound.broker.getToken(REQ), (err) => err?.code === "IDENTITY_TOKEN_SCOPE_UNBOUND");
    assert.equal(unbound.events.length + unbound.store.requests.size, 0, "nothing is asked");
});

test("BOUND-SCOPE the stored bound scope keeps only a well-formed value", async () => {
    const { sanitizeIdentityTokenRequestContext } = await import("../../dist/identity-token-store.js");
    const ok = `${FIXTURE_RESOURCE}/code.read ${FIXTURE_RESOURCE}/items.read`;
    assert.equal(sanitizeIdentityTokenRequestContext({ requestedScope: ok }).requestedScope, ok);
    for (const bad of [`${ok}\n${CANARY}`, "a;b", "", "   ", "a".repeat(1001), 7, null, ["code.read"], `Bearer ${CANARY}`.replace(" ", "\t")]) {
        assert.equal("requestedScope" in sanitizeIdentityTokenRequestContext({ requestedScope: bad }), false, JSON.stringify(bad));
    }
    assert.equal("permissions" in sanitizeIdentityTokenRequestContext({ requestedScope: ok, permissions: [{ permissionScope: "code.read" }] }), false,
        "no permission list is stored");
});

test("F2 a handoff created before the owner's revoke is refused; nothing is stored", async () => {
    let step = 0;
    const ctx = await setup({
        onSleep: async (c, clock) => {
            if (step++ !== 0) return;
            await c.handOff(CANARY, clock + 60 * 60_000);
            c.store.markOwnerRevoked();
        },
    });
    await assert.rejects(() => ctx.broker.getToken(REQ), (err) => err?.code === "IDENTITY_TOKEN_REVOKED" && !String(err.message).includes(CANARY));
    assert.equal(ctx.store.tokens.size, 0);
});

const REVOKED = (err) => err?.code === "IDENTITY_TOKEN_REVOKED" && !String(err.message).includes(CANARY);

test("F2 race regression: a warm stored token read before a revoke whose decrypt finishes after it is refused at the dispatch boundary", async () => {
    for (const revoke of [(c) => c.store.bump(TREE), (c) => c.store.markOwnerRevoked()]) {
        const ctx = await setup({ options: { approvalTimeoutMs: 3_000 } });
        await ctx.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: await ctx.seal("cache", CANARY), expiresAt: ctx.now() + 3_600_000 });
        const live = await ctx.broker.getToken(REQ);
        await ctx.broker.assertCurrent(live.lease);
        const read = ctx.store.getStoredToken;
        // The row is read under the old generation; the revoke commits while the token is being decrypted.
        ctx.store.getStoredToken = async (...args) => { const row = await read(...args); revoke(ctx); return row; };
        const raced = await ctx.broker.getToken(REQ);
        await assert.rejects(() => ctx.broker.assertCurrent(raced.lease), REVOKED);
        await assert.rejects(() => ctx.broker.assertCurrent(live.lease), REVOKED, "an earlier lease is refused too");
    }
});

test("F2 race regression: a revoke after the handoff's last token write is refused at the dispatch boundary", async () => {
    let step = 0;
    const ctx = await setup({
        onSleep: async (c, clock) => { if (step++ === 0) await c.handOff(CANARY, clock + 60 * 60_000); },
    });
    const write = ctx.store.putStoredToken;
    ctx.store.putStoredToken = async (row) => { const ok = await write(row); ctx.store.markOwnerRevoked(); return ok; };
    const got = await ctx.broker.getToken(REQ);
    await assert.rejects(() => ctx.broker.assertCurrent(got.lease), REVOKED);
});

test("F2 the dispatch check fails closed without a lease or when the store cannot answer", async () => {
    const ctx = await setup({ options: { approvalTimeoutMs: 3_000 } });
    for (const lease of [undefined, null, {}, { rootSessionId: TREE }]) {
        await assert.rejects(() => ctx.broker.assertCurrent(lease), REVOKED);
    }
    await ctx.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: await ctx.seal("cache", CANARY), expiresAt: ctx.now() + 3_600_000 });
    const got = await ctx.broker.getToken(REQ);
    ctx.store.isCurrent = async () => { throw new Error("db down"); };
    await assert.rejects(() => ctx.broker.assertCurrent(got.lease), (err) => typeof err?.code === "string" && err.code !== "" && !String(err.message).includes("db down"));
});

test("F2 last served is stamped only when a live stored token is served, never for an expired row", async () => {
    const ctx = await setup({ options: { approvalTimeoutMs: 3_000 } });
    const sealed = await ctx.seal("cache", CANARY);
    await ctx.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: sealed, expiresAt: ctx.now() + 3_600_000 });
    await ctx.broker.getToken(REQ);
    assert.equal(ctx.store.served.length, 1);
    await ctx.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: sealed, expiresAt: ctx.now() - 1_000 });
    await assert.rejects(() => ctx.broker.getToken(REQ));
    assert.equal(ctx.store.served.length, 1);
});

test("durable wait: no answer in 2 minutes marks the asking session waiting, ends its turn, and fails closed with a plain next step", async () => {
    const ended = [];
    const ctx = await setup({ options: { onApprovalWaiting: (sessionId) => { ended.push(sessionId); } } });
    const start = ctx.now();
    const err = await ctx.broker.getToken(REQ).then(() => null, (e) => e);
    const waited = ctx.now() - start;
    assert.ok(waited >= 120_000 && waited <= 122_000, `waited ${waited} ms`);
    assert.equal(err?.code, "IDENTITY_TOKEN_APPROVAL_TIMEOUT");
    assert.match(err.message, /waiting on your approval/i);
    assert.match(err.message, /Retry and ask me/);
    assert.deepEqual([...ctx.store.waiting.values()].map((w) => [w.sessionId, w.rootSessionId, w.resource, w.owner.subject]),
        [["child-1", TREE, FIXTURE_RESOURCE_KEY, OWNER.subject]]);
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
    await ctx2.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: old, expiresAt: ctx2.now() - 1_000 });
    await assert.rejects(() => ctx2.broker.getToken(REQ), (err) => err?.code === "IDENTITY_SIGNIN_EXPIRED");
    assert.deepEqual(ctx2.events.map((e) => e.data.kind), ["renewal"], "exactly one renewal request");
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
    // The owner clicks Allow on the expired request: nothing is waiting on it, nothing is stored or run.
    await ctx.handOff(CANARY, ctx.now() + 3_600_000);
    ctx.advance(5_000);
    assert.equal(ctx.store.tokens.size, 0, "a late Allow stores nothing");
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
const ROLES_TOKEN = claimsJwt({ roles: ["Things.Read"], scp: "code.read items.read" }, "CANARY-roles");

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

test("TOKEN-CLAIMS the broker refuses app tokens and any roles claim on handoff and on a stored-token hit; nothing is stored", async () => {
    const bad = [
        { idtyp: "app", scp: "code.read items.read" },
        { roles: ["code.read"] },
        { roles: ["code.read"], scp: "code.read items.read" },
        { roles: [], scp: "code.read items.read" },
        { roles: null, scp: "code.read items.read" },
    ];
    for (const claims of bad) {
        const ctx = await handingOff(claimsJwt(claims, "CANARY-claims"));
        await assert.rejects(() => ctx.broker.getToken(REQ), CLAIMS_REFUSED, JSON.stringify(claims));
        assert.equal(ctx.store.tokens.size, 0);
        const ctx2 = await setup({ options: { approvalTimeoutMs: 3_000 } });
        await ctx2.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: await ctx2.seal("cache", claimsJwt(claims, "CANARY-claims-cache")), expiresAt: ctx2.now() + 3_600_000 });
        await assert.rejects(() => ctx2.broker.getToken(REQ), CLAIMS_REFUSED, JSON.stringify(claims));
        assert.equal(ctx2.store.tokens.size, 0, `${JSON.stringify(claims)}: the refused grant is dropped from the token store`);
        assert.equal(ctx2.events.length, 0, "no renewal asked for a refused grant");
        // The next call does not reuse it: it asks for a fresh approval.
        await assert.rejects(() => ctx2.broker.getToken(REQ), (err) => err?.code === "IDENTITY_TOKEN_APPROVAL_TIMEOUT");
        assert.equal(ctx2.events.at(-1).data.kind, "approval");
    }
    // A handoff that is not a readable JWT payload is refused the same way.
    const ctx = await handingOff("CANARY-not-a-jwt");
    await assert.rejects(() => ctx.broker.getToken(REQ), CLAIMS_REFUSED);
    assert.equal(ctx.store.tokens.size, 0);
});

test("PRV-05 an async provider recheck is refused before use: a stored grant whose denial settles later is never served", async () => {
    const { createDelegatedCredentialRegistry } = await import("../../dist/identity-credential-provider.js");
    const { createEntraDelegatedCredentialProvider } = await import("../../dist/identity-providers/index.js");
    let denied = 0;
    const providers = createDelegatedCredentialRegistry();
    providers.register({
        ...createEntraDelegatedCredentialProvider(),
        async recheck() {
            await new Promise((resolve) => setTimeout(resolve, 20));
            denied += 1;
            throw new Error("grant denied");
        },
    });
    const ctx = await setup({ options: { providers, approvalTimeoutMs: 3_000 } });
    await ctx.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: await ctx.seal("cache", CANARY), expiresAt: ctx.now() + 3_600_000 });
    let served;
    await assert.rejects(async () => { served = await ctx.broker.getToken(REQ); });
    assert.equal(served, undefined, "nothing served");
    assert.equal(ctx.store.tokens.size, 0, "the stored grant is dropped");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(denied >= 1, "the delayed denial settled after the refusal, unobserved");
});

test("TOKEN-CLAIMS the broker does not filter scopes: write-capable, extra, missing or no scp grants are served", async () => {
    for (const claims of [
        { scp: "code.read items.read items.write code.write" },
        { scp: "items.read" },
        { scp: "user_impersonation" },
        { scp: "   " },
        {},
    ]) {
        const token = claimsJwt(claims, "delegated-sig");
        const ctx = await handingOff(token);
        assert.equal((await ctx.broker.getToken(REQ)).token.reveal(), token, JSON.stringify(claims));
        assert.equal(ctx.store.tokens.size, 1, `${JSON.stringify(claims)}: stored`);
        assert.equal((await ctx.broker.getToken(REQ)).token.reveal(), token, `${JSON.stringify(claims)}: served from the token store`);
    }
});

test("TOKEN-CLAIMS a renewal handoff with a roles claim never replaces the stored token", async () => {
    const ctx = await setup();
    const old = await ctx.seal("cache", OLD_TOKEN);
    await ctx.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: old, expiresAt: ctx.now() + 2 * 60_000 });
    assert.equal((await ctx.broker.getToken(REQ)).token.reveal(), OLD_TOKEN);
    assert.equal(ctx.events.at(-1).data.kind, "renewal");
    await ctx.handOff(ROLES_TOKEN, ctx.now() + 3_600_000);
    const out = await ctx.broker.getToken(REQ);
    assert.equal(out.token.reveal(), OLD_TOKEN, "the refused renewal is not stored; the still-valid grant is served");
    assert.equal(JSON.stringify([...ctx.store.tokens.values()]).includes("CANARY-roles"), false);
});

test("SCOPE-GRANT-RENEWAL-RACE a refused stored-token hit evicts only the version it read; a newer row written meanwhile survives", async () => {
    const ctx = await setup();
    const bad = await ctx.seal("cache", ROLES_TOKEN);
    await ctx.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: bad, expiresAt: ctx.now() + 3_600_000 });
    const fresh = await ctx.seal("cache", CANARY);
    const read = ctx.store.getStoredToken.bind(ctx.store);
    ctx.store.getStoredToken = async (...args) => {
        const row = await read(...args);
        // A concurrent renewal commits a good row after this read.
        await ctx.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: fresh, expiresAt: ctx.now() + 3_600_000, generation: 0 });
        ctx.store.getStoredToken = read;
        return row;
    };
    await assert.rejects(() => ctx.broker.getToken(REQ), CLAIMS_REFUSED);
    assert.equal(ctx.store.evictions.length, 1);
    assert.equal(ctx.store.evictions[0].generation, 0, "the eviction names the version it rejected");
    assert.equal(ctx.store.tokens.size, 1, "the newer row is not deleted");
    assert.equal(ctx.store.generations.get(TREE) ?? 0, 0, "nothing was invalidated for a row already replaced");
    assert.equal((await ctx.broker.getToken(REQ)).token.reveal(), CANARY);
});

test("SCOPE-GRANT-RENEWAL-RACE an eviction invalidates outstanding renewals: a renewal taken before it cannot commit after it", async () => {
    const { createIdentityTokenBroker } = await loadBroker();
    const { resolveIdentityTokenResources } = await loadResources();
    const ctx = await setup({ options: { approvalTimeoutMs: 3_000 } });
    const brokerB = createIdentityTokenBroker({
        store: ctx.store, keyProvider: ctx.keyProvider, resources: resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON }),
        recordEvent: async () => {}, now: ctx.now, sleep: async (ms) => { ctx.advance(ms); }, pollMs: 1_000,
        env: fixtureKeyProviderEnv(), approvalTimeoutMs: 3_000,
    });
    // Worker A serves a token near expiry and asks for a silent renewal.
    await ctx.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: await ctx.seal("cache", OLD_TOKEN), expiresAt: ctx.now() + 2 * 60_000 });
    assert.equal((await ctx.broker.getToken(REQ)).token.reveal(), OLD_TOKEN);
    assert.equal(ctx.events.at(-1).data.kind, "renewal");
    const RENEWED = fakeJwt("code.read items.read", "CANARY-renewed");
    await ctx.handOff(RENEWED, ctx.now() + 3_600_000);
    // Worker A takes the renewal handoff; before it stores it, worker B refuses the stored row and evicts it.
    const take = ctx.store.takeHandoff.bind(ctx.store);
    ctx.store.takeHandoff = async (...args) => {
        const h = await take(...args);
        ctx.store.takeHandoff = take;
        // A refused row replaces the stored tokend one (same generation); worker B reads it, refuses it and evicts it.
        await ctx.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope: await ctx.seal("cache", ROLES_TOKEN), expiresAt: ctx.now() + 3_600_000, generation: 0 });
        await assert.rejects(() => brokerB.getToken(REQ), CLAIMS_REFUSED);
        return h;
    };
    await assert.rejects(() => ctx.broker.getToken(REQ));
    assert.equal(JSON.stringify([...ctx.store.tokens.values()]).includes("CANARY-renewed"), false, "the renewal never commits after the eviction");
    assert.equal(ctx.store.generations.get(TREE), 1);
});

// ── Workflow script steps use the same Allow prompt as agent steps: there is no non-interactive (grant-only) mode ──

test("SCRIPT-TOOLS a request flagged interactive:false still asks the owner on a stored-token miss (the one Allow prompt)", async () => {
    let handed = false;
    const ctx = await setup({
        onSleep: async (c, clock) => {
            if (handed || c.store.requests.size === 0) return;
            handed = true;
            await c.handOff(CANARY, clock + 60 * 60_000);
        },
    });
    const out = await ctx.broker.getToken({ ...REQ, interactive: false });
    assert.equal(out.token.reveal(), CANARY);
    assert.deepEqual(ctx.events.map(e => e.eventType), ["identity.token_approval_requested"]);
    assert.equal(ctx.store.requests.size, 1);
});

test("SCRIPT-TOOLS static: the broker has no grant-only mode and no IDENTITY_GRANT_REQUIRED", () => {
    const src = fs.readFileSync(new URL("../../src/identity-token-broker.ts", import.meta.url), "utf8");
    assert.doesNotMatch(src, /IDENTITY_GRANT_REQUIRED|interactive/);
});
