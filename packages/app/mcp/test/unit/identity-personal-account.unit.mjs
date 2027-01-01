/**
 * REQ16 section M, Security Finding 1: the personal lift is bound to the confirmed account on every request.
 *
 * - The personal token provider pins the first cached account: every token comes from that account only, and none at
 *   all once it leaves the cache. It never follows the cache to another account.
 * - Startup confirms the account only when /auth/me says personSignedIn AND its principal is that account
 *   (oid.tid = the pinned homeAccountId). Absent, failing, 401/403, false or another principal: not personal.
 * - Every guard decision, listing, list_bindable_identities and create_session reads the credential's current
 *   account; the lift holds only while it equals the confirmed one. A different, missing or unreadable account drops
 *   it, and another account gets nothing personal in this run.
 * Every denial is checked for exposure: no handler runs, no As Me row is listed, no As Me create passes.
 *
 * Run: node --test mcp/test/unit/identity-personal-account.unit.mjs
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { pinnedAccountTokenProvider } from "../../dist/src/auth.js";
import { currentPersonalCaller, mcpPersonalMode } from "../../dist/src/personal.js";
import { guardIdentityContact, IDENTITY_SESSION_DENIED } from "../../dist/src/identity-guard.js";
import { registerSessionTools } from "../../dist/src/tools/sessions.js";
import { ambientProvider, declareNoInteractionPolicy, ownerTokenBrokerProvider, registerIdentity } from "pilotswarm-sdk";

// The MCP process's own registry, so its local As Me filter knows "user" is owner-bound. (A real Web API MCP process
// registers nothing; there the portal's answer to the per-request downgrade is what filters: REQ16-F1d.)
registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
registerIdentity({ id: "user", label: "As Me", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
declareNoInteractionPolicy();

const A = { oid: "aaaaaaaa-0000-4000-8000-00000000000a", tid: "tttttttt-0000-4000-8000-000000000001" };
const B = { oid: "bbbbbbbb-0000-4000-8000-00000000000b", tid: A.tid };
const key = (who) => `${who.oid}.${who.tid}`;
const ME = (who, extra = {}) => ({ personSignedIn: true, principal: { provider: "entra", subject: who.oid, tenantId: who.tid }, ...extra });

test("REQ16-F1a the personal token provider pins the first account and never follows the cache to another", async () => {
    let accounts = [{ homeAccountId: key(A) }];
    const issued = [];
    const provider = pinnedAccountTokenProvider({
        getAllAccounts: async () => accounts.map((a) => ({ ...a })),
        acquire: async (account) => { issued.push(account.homeAccountId); return `token-for-${account.homeAccountId}`; },
    });
    assert.equal(await provider.getAccessToken(), `token-for-${key(A)}`);
    assert.equal(await provider.accountKey(), key(A));
    accounts = [{ homeAccountId: key(B) }];
    assert.equal(await provider.getAccessToken(), null, "A left the cache: no token, never B's");
    assert.equal(await provider.accountKey(), null);
    accounts = [{ homeAccountId: key(B) }, { homeAccountId: key(A) }];
    assert.equal(await provider.getAccessToken(), `token-for-${key(A)}`, "still A, even with B first");
    assert.equal(await provider.accountKey(), key(A));
    assert.ok(!issued.includes(key(B)), "no token was ever requested for B");
    const empty = pinnedAccountTokenProvider({ getAllAccounts: async () => [], acquire: async () => "x" });
    assert.equal(await empty.getAccessToken(), null);
    assert.equal(await empty.accountKey(), null);
});

test("REQ16-F1c startup confirms only the pinned account itself: /auth/me person for another principal, or none, is not personal", () => {
    const base = { webMode: true, personalLogin: true, transport: "stdio" };
    assert.deepEqual(mcpPersonalMode({ ...base, accountKey: key(A), me: ME(A) }).personalCaller, { provider: "entra", subject: A.oid });
    for (const [label, input] of [
        ["another principal", { accountKey: key(A), me: ME(B) }],
        ["another tenant", { accountKey: key(A), me: ME({ oid: A.oid, tid: "other-tenant" }) }],
        ["no account key", { accountKey: null, me: ME(A) }],
        ["personSignedIn false", { accountKey: key(A), me: ME(A, { personSignedIn: false }) }],
        ["no answer", { accountKey: key(A), me: null }],
    ]) {
        assert.equal(mcpPersonalMode({ ...base, ...input }).personalCaller, null, label);
    }
});

// ─── Per request: the lift holds only while the credential's account is the confirmed one ──────────────────────

const OWN = "11111111-1111-4111-8111-111111111111";
const B_OWN = "22222222-2222-4222-8222-222222222222";
const SHARED = "33333333-3333-4333-8333-333333333333";
const VIEWS = {
    [OWN]: { sessionId: OWN, identityMode: "user", owner: { provider: "entra", subject: A.oid }, title: "A's", updatedAt: 3 },
    [B_OWN]: { sessionId: B_OWN, identityMode: "user", owner: { provider: "entra", subject: B.oid }, title: "B's", updatedAt: 2 },
    [SHARED]: { sessionId: SHARED, identityMode: "default", owner: { provider: "entra", subject: A.oid }, title: "shared", updatedAt: 1 },
};
function personalCtx(account) {
    const state = { account, fail: false };
    const ctx = {
        webMode: true,
        personalCaller: { provider: "entra", subject: A.oid },
        personalAccountKey: key(A),
        credentialAccountKey: async () => { if (state.fail) throw new Error("cache unreadable"); return state.account; },
    };
    return { ctx, state };
}
function guardedTools(ctx) {
    const mgmt = {
        getSession: async (id) => (VIEWS[id] ? { ...VIEWS[id] } : null),
        listSessions: async () => Object.values(VIEWS).map((v) => ({ ...v })),
        listSessionsPage: async () => ({ sessions: Object.values(VIEWS).map((v) => ({ ...v })), hasMore: false }),
    };
    const tools = new Map();
    const server = { registerTool: (name, _spec, handler) => tools.set(name, handler) };
    guardIdentityContact(server, { ...ctx, mgmt });
    const reached = [];
    server.registerTool("send_message", {}, async (args) => { reached.push(args.session_id); return { content: [{ type: "text", text: "sent" }] }; });
    server.registerTool("create_session", {}, async (args) => { reached.push(`create:${args.identity_mode}`); return { content: [{ type: "text", text: "created" }] }; });
    return { tools, reached, mgmt };
}
const denied = (result) => result?.isError === true && JSON.stringify(result).includes(IDENTITY_SESSION_DENIED);

test("REQ16-F1a the guard: confirmed A reaches its own As Me; after the account changes, A's As Me is neither listed nor reachable and B gets nothing personal", async () => {
    const { ctx, state } = personalCtx(key(A));
    assert.deepEqual(await currentPersonalCaller(ctx), { provider: "entra", subject: A.oid });
    const { tools, reached, mgmt } = guardedTools(ctx);
    assert.equal(denied(await tools.get("send_message")({ session_id: OWN }, {})), false);
    assert.deepEqual((await mgmt.listSessions()).map((r) => r.sessionId), [OWN, B_OWN, SHARED], "what the portal shows A, a session shared with A included");
    for (const [label, change] of [["switched to B", () => { state.account = key(B); }], ["account gone", () => { state.account = null; }],
        ["cache unreadable", () => { state.fail = true; }]]) {
        state.account = key(A); state.fail = false; change();
        reached.length = 0;
        assert.equal(await currentPersonalCaller(ctx), null, label);
        for (const id of [OWN, B_OWN]) assert.equal(denied(await tools.get("send_message")({ session_id: id }, {})), true, `${label}: ${id}`);
        assert.equal(denied(await tools.get("send_message")({ identity_only: true }, {})), true, `${label}: an identity request flag`);
        assert.equal(denied(await tools.get("send_message")({ session_id: SHARED }, {})), false, `${label}: default session as before`);
        assert.deepEqual(reached, [SHARED], `${label}: no handler ran for an As Me session or request`);
        assert.deepEqual((await mgmt.listSessions()).map((r) => r.sessionId), [SHARED], `${label}: listing`);
        assert.deepEqual((await mgmt.listSessionsPage({ limit: 10 })).sessions.map((r) => r.sessionId), [SHARED], `${label}: page`);
    }
    // Back on A: the lift returns (the account is the confirmed one again).
    state.account = key(A); state.fail = false;
    assert.equal(denied(await tools.get("send_message")({ session_id: OWN }, {})), false);
});

test("REQ16-F1a the session tools: after the account changes, list_bindable_identities filters As Me and create_session refuses it; nothing is written", async () => {
    const { ctx, state } = personalCtx(key(A));
    const writes = [];
    const handlers = new Map();
    const client = {
        listBindableIdentities: async () => ({ identities: [{ id: "cluster", label: "As Cluster", default: true }, { id: "user", label: "As Me", default: false }] }),
        createSession: async (opts) => { writes.push(opts); return { sessionId: "s1", send: async () => {} }; },
    };
    registerSessionTools({ registerTool: (name, _spec, handler) => handlers.set(name, handler) },
        { ...ctx, identityCaller: false, client, mgmt: { getSession: async () => null, renameSession: async () => {} }, registeredAgents: [], systemAgentIds: new Set() });
    const list = async () => JSON.parse((await handlers.get("list_bindable_identities")({}, {})).content[0].text).identities.map((i) => i.id);
    assert.deepEqual(await list(), ["cluster", "user"], "confirmed A sees what the portal lists");
    state.account = key(B);
    assert.deepEqual(await list(), ["cluster"], "account changed: As Me filtered");
    for (const args of [{ identity_id: "user" }, { identity_mode: "user" }]) {
        const result = await handlers.get("create_session")(args, {});
        assert.equal(result?.isError, true, JSON.stringify(args));
    }
    assert.deepEqual(writes, [], "no As Me create reached the client");
});

// ─── Startup: missing or denied confirmation, end to end through createContext ─────────────────────────────────

const servers = [];
after(() => { for (const s of servers) s.close(); });
function portal(meResponse) {
    const server = http.createServer((req, res) => {
        res.setHeader("content-type", "application/json");
        if (req.url.endsWith("/auth/me")) return meResponse(req, res);
        res.end(JSON.stringify({ ok: true }));
    });
    servers.push(server);
    return new Promise((resolve) => server.listen(0, () => resolve(`http://localhost:${server.address().port}`)));
}
const personalCredential = (account = key(A)) => ({ getAccessToken: async () => "delegated", personalLogin: true, accountKey: async () => account });

for (const [label, meResponse] of [
    ["/auth/me absent (404)", (_req, res) => { res.statusCode = 404; res.end("{}"); }],
    ["/auth/me does not answer (connection reset)", (req) => { req.socket.destroy(); }],
    ["/auth/me says personSignedIn false", (_req, res) => res.end(JSON.stringify({ ok: true, ...ME(A, { personSignedIn: false }), authorization: { allowed: true, role: "user" } }))],
    ["/auth/me 401", (_req, res) => { res.statusCode = 401; res.end(JSON.stringify({ ok: false, error: "Unauthorized" })); }],
    ["/auth/me 403", (_req, res) => { res.statusCode = 403; res.end(JSON.stringify({ ok: false, error: "Forbidden" })); }],
    ["/auth/me confirms another principal", (_req, res) => res.end(JSON.stringify({ ok: true, ...ME(B), authorization: { allowed: true, role: "user" } }))],
]) {
    test(`REQ16-F1b/c ${label}: the context is not personal, and nothing personal is exposed`, async () => {
        const { createContext } = await import("../../dist/src/context.js");
        const url = await portal(meResponse);
        const ctx = await createContext({ apiUrl: url, transport: "stdio", apiCredential: personalCredential() });
        try {
            assert.equal(ctx.personalCaller ?? null, null);
            assert.equal(await currentPersonalCaller(ctx), null);
            const { tools, reached, mgmt } = guardedTools(ctx);
            assert.equal(denied(await tools.get("send_message")({ session_id: OWN }, {})), true);
            assert.equal(denied(await tools.get("send_message")({ identity_only: true }, {})), true);
            assert.deepEqual(reached, []);
            assert.deepEqual((await mgmt.listSessions()).map((r) => r.sessionId), [SHARED]);
        } finally {
            await ctx?.client?.stop?.().catch(() => {});
            await ctx?.web?.stop?.().catch(() => {});
        }
    });
}

test("REQ16-F1 control: /auth/me confirming the pinned account makes the context personal for that account only", async () => {
    const { createContext } = await import("../../dist/src/context.js");
    const url = await portal((_req, res) => res.end(JSON.stringify({ ok: true, ...ME(A), authorization: { allowed: true, role: "user" } })));
    const ctx = await createContext({ apiUrl: url, transport: "stdio", apiCredential: personalCredential() });
    try {
        assert.deepEqual(await currentPersonalCaller(ctx), { provider: "entra", subject: A.oid });
        assert.equal(ctx.personalAccountKey, key(A));
    } finally {
        await ctx?.client?.stop?.().catch(() => {});
        await ctx?.web?.stop?.().catch(() => {});
    }
});

test("REQ16-F1d every request is bound to the confirmed account: after the account changes the portal is asked to treat it as no person", async () => {
    const { createContext } = await import("../../dist/src/context.js");
    const seen = [];
    const url = await portal((req, res) => {
        res.end(JSON.stringify({ ok: true, ...ME(A), authorization: { allowed: true, role: "user" } }));
    });
    const server = servers.at(-1);
    server.prependListener("request", (req) => seen.push({ url: req.url, header: req.headers["x-pilotswarm-non-personal"] }));
    let account = key(A);
    const ctx = await createContext({ apiUrl: url, transport: "stdio",
        apiCredential: { getAccessToken: async () => "delegated", personalLogin: true, accountKey: async () => account } });
    try {
        assert.equal(ctx.personalAccountKey, key(A));
        const probe = seen.filter((r) => r.url.endsWith("/auth/me"));
        assert.ok(probe.length >= 1 && probe.every((r) => r.header === undefined), "the confirmation probe asks as itself");
        seen.length = 0;
        await ctx.api.call("listBindableIdentities", {});
        assert.equal(seen.at(-1).header, undefined, "confirmed account: personal");
        for (const next of [key(B), null]) {
            account = next;
            seen.length = 0;
            await ctx.api.call("listBindableIdentities", {});
            await ctx.api.call("createSession", { identityId: "default" });
            assert.ok(seen.length >= 2 && seen.every((r) => r.header === "1"), `${next}: every request downgraded: ${JSON.stringify(seen)}`);
        }
    } finally {
        await ctx?.client?.stop?.().catch(() => {});
        await ctx?.web?.stop?.().catch(() => {});
    }
});
