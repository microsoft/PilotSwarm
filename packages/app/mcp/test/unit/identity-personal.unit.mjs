/**
 * REQ16 section M on the MCP server: only a personal `pilotswarm auth login` in Web API mode over stdio, confirmed by
 * the portal's /auth/me personSignedIn, lifts MCP's As Me restriction. A static PILOTSWARM_API_TOKEN, a shared HTTP
 * transport and direct mode stay non-personal whatever the token's claims, and ask the portal to treat them so.
 * The identity guard is lifted only for the personal caller's own As Me sessions.
 *
 * Run: node --test mcp/test/unit/identity-personal.unit.mjs
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createApiCredential } from "../../dist/src/auth.js";
import { mcpPersonalMode } from "../../dist/src/personal.js";
import { guardIdentityContact, IDENTITY_SESSION_DENIED } from "../../dist/src/identity-guard.js";

const servers = [];
after(() => { for (const s of servers) s.close(); });
function serveAuthConfig(payload) {
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            res.setHeader("content-type", "application/json");
            res.end(req.url.endsWith("/auth/config") ? JSON.stringify(payload) : "{}");
        });
        servers.push(server);
        server.listen(0, () => resolve(`http://localhost:${server.address().port}`));
    });
}
const ENTRA = { enabled: true, provider: "entra", client: { clientId: "11111111-1111-1111-1111-111111111111", authority: "https://login.invalid/t" } };
const cachedLogin = async () => ({ getAccessToken: async () => "delegated-token-from-cache", accountKey: async () => "alice-oid.tenant" });

test("REQ16-M4 the credential reports a personal login only for the cached pilotswarm auth login", async () => {
    const entra = await serveAuthConfig(ENTRA);
    const dev = await serveAuthConfig({ enabled: true, provider: "dev" });
    const none = await serveAuthConfig({ enabled: false, provider: "none" });
    const saved = process.env.PILOTSWARM_API_TOKEN;
    try {
        delete process.env.PILOTSWARM_API_TOKEN;
        const personal = await createApiCredential(entra, { silentTokenProviderFromCache: cachedLogin });
        assert.equal(personal.personalLogin, true);
        assert.equal(await personal.getAccessToken(), "delegated-token-from-cache");
        assert.equal((await createApiCredential(none, { silentTokenProviderFromCache: cachedLogin })).personalLogin, false, "no-auth");
        // A static credential wins first and is never personal, even with delegated claims and a cached login present.
        process.env.PILOTSWARM_API_TOKEN = "a.delegated.jwt";
        for (const url of [entra, dev]) {
            const fixed = await createApiCredential(url, { silentTokenProviderFromCache: cachedLogin });
            assert.equal(fixed.personalLogin, false, url);
            assert.equal(await fixed.getAccessToken(), "a.delegated.jwt");
        }
    } finally {
        if (saved === undefined) delete process.env.PILOTSWARM_API_TOKEN; else process.env.PILOTSWARM_API_TOKEN = saved;
    }
});

test("REQ16-M5 the personal mode: lifted only for web + personal login + stdio + /auth/me personSignedIn; everything else asks the portal for no person", () => {
    const ME = { personSignedIn: true, principal: { provider: "entra", subject: "alice-oid", tenantId: "tenant", email: "a@x" } };
    const lifted = mcpPersonalMode({ webMode: true, personalLogin: true, transport: "stdio", accountKey: "alice-oid.tenant", me: ME });
    assert.deepEqual(lifted, { nonPersonal: false, personalCaller: { provider: "entra", subject: "alice-oid" } });
    for (const [label, input] of [
        ["static credential", { webMode: true, personalLogin: false, transport: "stdio", me: ME }],
        ["shared HTTP transport", { webMode: true, personalLogin: true, transport: "http", me: ME }],
        ["direct mode", { webMode: false, personalLogin: false, transport: "stdio", me: null }],
        ["the portal says no person", { webMode: true, personalLogin: true, transport: "stdio", me: { ...ME, personSignedIn: false } }],
        ["the portal gives no answer", { webMode: true, personalLogin: true, transport: "stdio", me: null }],
        ["personSignedIn not exactly true", { webMode: true, personalLogin: true, transport: "stdio", me: { ...ME, personSignedIn: "true" } }],
        ["no principal", { webMode: true, personalLogin: true, transport: "stdio", me: { personSignedIn: true, principal: null } }],
    ]) {
        const mode = mcpPersonalMode({ accountKey: "alice-oid.tenant", ...input });
        assert.equal(mode.personalCaller, null, label);
        assert.equal(mode.nonPersonal, !(input.webMode && input.personalLogin && input.transport === "stdio"), label);
    }
    assert.equal(mcpPersonalMode({ webMode: true, personalLogin: true, transport: undefined, accountKey: "alice-oid.tenant", me: ME }).personalCaller?.subject, "alice-oid", "stdio when omitted");
});

// ─── The identity guard, lifted for the owner-bound sessions the portal shows the personal caller ───────────────────────────────

const ALICE = { provider: "entra", subject: "alice-oid" };
const OWN = "11111111-1111-4111-8111-111111111111";
const OTHERS = "22222222-2222-4222-8222-222222222222";
const SHARED = "33333333-3333-4333-8333-333333333333";
const VIEWS = {
    [OWN]: { sessionId: OWN, identityMode: "user", owner: { ...ALICE }, title: "mine", updatedAt: 3 },
    [OTHERS]: { sessionId: OTHERS, identityMode: "user", owner: { provider: "entra", subject: "bob-oid" }, title: "bob's", updatedAt: 2 },
    [SHARED]: { sessionId: SHARED, identityMode: "default", owner: { provider: "entra", subject: "bob-oid" }, title: "shared", updatedAt: 1 },
};
function guarded(personalCaller) {
    const mgmt = {
        getSession: async (id) => (VIEWS[id] ? { ...VIEWS[id] } : null),
        listSessions: async () => Object.values(VIEWS).map((v) => ({ ...v })),
        listSessionsPage: async () => ({ sessions: Object.values(VIEWS).map((v) => ({ ...v })), hasMore: false }),
    };
    const tools = new Map();
    const server = { registerTool: (name, _spec, handler) => tools.set(name, handler) };
    // A personal caller is confirmed for its pinned account, and the credential still holds that account (Finding 1).
    const personal = personalCaller ? { personalCaller, personalAccountKey: "alice-oid.tenant", credentialAccountKey: async () => "alice-oid.tenant" } : { personalCaller };
    guardIdentityContact(server, { mgmt, ...personal });
    const reached = [];
    server.registerTool("send_message", {}, async (args) => { reached.push(args); return { content: [{ type: "text", text: "sent" }] }; });
    server.registerTool("create_session", {}, async (args) => { reached.push(args); return { content: [{ type: "text", text: "created" }] }; });
    return { tools, reached, mgmt };
}
const denied = (result) => result?.isError === true && JSON.stringify(result).includes(IDENTITY_SESSION_DENIED);

test("REQ16-M6 a personal caller reaches and lists the As Me sessions the portal shows it, its own and shared ones, and may ask for As Me", async () => {
    const { tools, reached, mgmt } = guarded(ALICE);
    assert.equal(denied(await tools.get("send_message")({ session_id: OWN, message: "hi" }, {})), false, "own As Me session");
    assert.equal(denied(await tools.get("send_message")({ session_id: OTHERS, message: "hi" }, {})), false, "one shared with them: the portal answers not-found for any other");
    assert.equal(denied(await tools.get("send_message")({ session_id: "44444444-4444-4444-8444-444444444444", message: "hi" }, {})), true, "one the portal does not show");
    assert.equal(denied(await tools.get("send_message")({ session_id: SHARED, message: "hi" }, {})), false, "a default session as before");
    assert.equal(denied(await tools.get("create_session")({ identity_mode: "user" }, {})), false, "may ask for As Me");
    assert.deepEqual(reached.map((a) => a.session_id ?? a.identity_mode), [OWN, OTHERS, SHARED, "user"]);
    assert.deepEqual((await mgmt.listSessions()).map((r) => r.sessionId), [OWN, OTHERS, SHARED]);
    assert.deepEqual((await mgmt.listSessionsPage({ limit: 10 })).sessions.map((r) => r.sessionId), [OWN, OTHERS, SHARED]);
});

test("REQ16-M6 a non-personal connection (static, shared, direct, or no /auth/me person) keeps the guard exactly as before", async () => {
    for (const personalCaller of [null, undefined]) {
        const { tools, reached, mgmt } = guarded(personalCaller);
        for (const id of [OWN, OTHERS]) assert.equal(denied(await tools.get("send_message")({ session_id: id, message: "hi" }, {})), true, id);
        assert.equal(denied(await tools.get("send_message")({ identity_only: true }, {})), true, "an identity request flag");
        assert.equal(denied(await tools.get("send_message")({ session_id: SHARED, message: "hi" }, {})), false);
        assert.deepEqual(reached.map((a) => a.session_id), [SHARED]);
        assert.deepEqual((await mgmt.listSessions()).map((r) => r.sessionId), [SHARED]);
    }
});

test("REQ16-M7 createContext over a static PILOTSWARM_API_TOKEN: every Web API request sends the downgrade, and /auth/me saying person lifts nothing", async () => {
    const { createContext } = await import("../../dist/src/context.js");
    const seen = [];
    const server = http.createServer((req, res) => {
        seen.push({ url: req.url, header: req.headers["x-pilotswarm-non-personal"], credential: Boolean(req.headers.authorization) });
        res.setHeader("content-type", "application/json");
        if (req.url.endsWith("/auth/config")) return res.end(JSON.stringify({ enabled: true, provider: "dev" }));
        if (req.url.endsWith("/auth/me")) {
            return res.end(JSON.stringify({ ok: true, personSignedIn: true, principal: { provider: "dev", subject: "alice" }, authorization: { allowed: true, role: "user" } }));
        }
        res.end(JSON.stringify({ ok: true }));
    });
    servers.push(server);
    const url = await new Promise((resolve) => server.listen(0, () => resolve(`http://localhost:${server.address().port}`)));
    const saved = process.env.PILOTSWARM_API_TOKEN;
    process.env.PILOTSWARM_API_TOKEN = "a.delegated.jwt";
    let ctx;
    try {
        ctx = await createContext({ apiUrl: url, transport: "stdio" });
    } finally {
        if (saved === undefined) delete process.env.PILOTSWARM_API_TOKEN; else process.env.PILOTSWARM_API_TOKEN = saved;
    }
    try {
        assert.equal(ctx.personalCaller, null, "a static credential is never personal");
        const apiCalls = seen.filter((r) => !r.url.endsWith("/auth/config"));
        assert.ok(apiCalls.some((r) => r.url.endsWith("/auth/me")), JSON.stringify(seen));
        // The public health check carries no credential, so there is no person to downgrade.
        for (const r of apiCalls) {
            if (r.url.endsWith("/health")) assert.equal(r.credential, false, r.url);
            else assert.equal(r.header, "1", r.url);
        }
    } finally {
        await ctx?.client?.stop?.().catch(() => {});
        await ctx?.web?.stop?.().catch(() => {});
    }
});

// ─── Subscriptions: MCP's resource subscriptions poll the guarded listing; an As Me session never notifies a
// non-personal connection, and the personal caller hears those the portal shows it. (The portal's WebSocket gate is per session:
// web/api/ws.js:243-257 → runtime.authorizeSessionSubscribe → _gateSession session:read, re-checked every 5 s at ws.js:144-165.)

test("REQ16-M8 resource subscriptions: a non-personal connection never hears an As Me session; a personal caller hears those the portal shows it", async () => {
    const { enableResourceSubscriptions } = await import("../../dist/src/resources/subscriptions.js");
    for (const [personalCaller, expected] of [[null, [SHARED]], [ALICE, [OWN, OTHERS, SHARED]]]) {
        const { mgmt } = guarded(personalCaller);
        const handlers = [];
        const updated = [];
        const fake = { server: { sendResourceUpdated: async ({ uri }) => { updated.push(uri); }, setRequestHandler: (_schema, fn) => handlers.push(fn) } };
        const ctx = { mgmt, facts: null, systemAgentIds: new Set() };
        enableResourceSubscriptions(fake, ctx, 10);
        for (const id of [OWN, OTHERS, SHARED]) await handlers[0]({ params: { uri: `pilotswarm://sessions/${id}` } });
        await new Promise((resolve) => setTimeout(resolve, 80));
        for (const id of [OWN, OTHERS, SHARED]) await handlers[1]({ params: { uri: `pilotswarm://sessions/${id}` } });
        const heard = [...new Set(updated)].map((uri) => uri.split("/").at(-1)).sort();
        assert.deepEqual(heard, [...expected].sort(), JSON.stringify(personalCaller));
    }
});
