/**
 * START-ID (item 6) over MCP: the refusal order of create_session (T8) and the reference release after an account
 * change (T4).
 *
 * T8: a connection that is not personal Web API mode (direct store, including the system_message branch; a static or
 * service bearer; shared HTTP) gets ONE connection refusal for every create that does not succeed — the same text and
 * structured result for an owner-bound name, an unknown or forbidden name, an omitted owner-bound default, the legacy
 * As Me selector and the feature on or off. A permitted non-user create still succeeds there. A personal connection gets
 * the one generic selection refusal for unavailable or denied names.
 *
 * T4: the session reference is released only while the confirmed caller still holds. After the account changes or
 * cannot be confirmed — with no follow-ups, before the rename, before the first prompt — the tool returns the safe 401
 * with no reference anywhere, does nothing more, and lists the actions already done in `completed`.
 *
 * Run: node --test mcp/test/unit/identity-create-selector.unit.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ambientProvider, declareNoInteractionPolicy, identityBindError, IdentitySessionError, ownerTokenBrokerProvider, registerIdentity, sealIdentityRegistry } from "pilotswarm-sdk";
import { resetIdentityRegistryForTests } from "../../../../sdk/dist/identity-registry.js";
import { createMcpServer } from "../../dist/src/server.js";

const A = { oid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", tid: "tttttttt-tttt-4ttt-8ttt-tttttttttttt" };
const B = { oid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", tid: A.tid };
const key = (p) => `${p.oid}.${p.tid}`;
const NEW_ID = "55555555-5555-4555-8555-555555555555";

/** The MCP process's own registry: as-me owner-bound; work ambient; `ownerBoundDefault` picks the default. */
function deploy({ ownerBoundDefault }) {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "as-me", label: "As Me", provider: ownerTokenBrokerProvider(), default: ownerBoundDefault, policy: { ownerBound: true, sharing: "private" } });
    registerIdentity({ id: "work", label: "Work", provider: ambientProvider(), default: !ownerBoundDefault, policy: { sharing: "allowed" } });
    declareNoInteractionPolicy();
    sealIdentityRegistry({ env: {} });
}
deploy({ ownerBoundDefault: false });

/**
 * A context whose create answers as the writer or the Web API would: `work` binds; `as-me` binds only for a personal
 * caller with the feature on (otherwise the writer's own refusal); anything else is the unknown-identity 403. Every
 * downstream call is recorded.
 */
function fakeContext({ webMode = true, transport = "stdio", personal = false, flagOff = false, ownerBoundDefault = false } = {}) {
    const calls = [];
    const state = { account: key(A), fail: false };
    const decide = (opts) => {
        const id = opts?.identity ?? opts?.identityId ?? (ownerBoundDefault ? "as-me" : "work");
        if (id === "work") return;
        if (id === "as-me") {
            if (flagOff) throw new IdentitySessionError("Create refused: identity sessions are disabled: managed identity.", "IDENTITY_SESSIONS_DISABLED", 403);
            if (personal && webMode) return;
        }
        throw identityBindError("IDENTITY_NOT_BINDABLE");
    };
    const handle = (sessionId) => ({
        sessionId,
        send: async (...a) => { calls.push(["session", "send", [sessionId, ...a]]); },
    });
    const client = {
        createSession: async (opts) => { calls.push(["client", "createSession", [opts]]); decide(opts); return handle(NEW_ID); },
        createSessionForAgent: async (name, opts) => { calls.push(["client", "createSessionForAgent", [name, opts]]); decide(opts); return handle(NEW_ID); },
    };
    const recorder = (label) => new Proxy({}, {
        get(_t, prop) {
            if (typeof prop === "symbol" || prop === "then" || prop === "toJSON") return undefined;
            return (...args) => { calls.push([label, String(prop), args]); return Promise.resolve({}); };
        },
    });
    const mgmt = new Proxy({
        getSession: async (id) => ({ sessionId: id, identityMode: "default", status: "idle" }),
        renameSession: async (...a) => { calls.push(["mgmt", "renameSession", a]); },
    }, { get: (t, p) => (p in t ? t[p] : recorder("mgmt")[p]) });
    const ctx = {
        client, mgmt,
        facts: recorder("facts"), enhancedFacts: recorder("enhancedFacts"), graph: recorder("graph"), api: recorder("api"),
        web: recorder("web"),
        admin: true, agentMgmt: "full", workflowCommands: true, workflowTestMode: false, role: "admin",
        authz: { ownershipEnforced: true, defaultVisibility: "private", systemVisibility: "read" },
        webMode, transport, models: null, skills: [], registeredAgents: [], systemAgentIds: new Set(), async refreshSystemAgentIds() {},
        ...(personal ? {
            personalConnection: true,
            personalCaller: { provider: "entra", subject: A.oid },
            personalAccountKey: key(A),
            credentialAccountKey: async () => { if (state.fail) throw new Error("cache unreadable"); return state.account; },
        } : {}),
    };
    return { ctx, calls, state };
}

function tools(ctx) {
    const found = new Map();
    const proto = McpServer.prototype;
    const registerTool = proto.registerTool;
    proto.registerTool = function (name, spec, handler) { found.set(name, handler); return registerTool.call(this, name, spec, handler); };
    try { createMcpServer(ctx); } finally { proto.registerTool = registerTool; }
    return found;
}

const createCall = (ctx, args) => tools(ctx).get("create_session")(args, ctx.transport === "http" ? { requestInfo: { headers: { authorization: "Bearer k" } } } : {});
/** The complete public result: the text and any structured content. */
const whole = (result) => JSON.stringify({ isError: result?.isError === true, content: result?.content, structuredContent: result?.structuredContent });
const parsed = (result) => JSON.parse(result.content[0].text);

const NOT_PERSONAL = {
    "direct store": { webMode: false },
    "static or service bearer (stdio)": { webMode: true, transport: "stdio" },
    "shared HTTP": { webMode: true, transport: "http" },
};
const SERVICE_ONLY = {
    error: "This connection cannot create a session on your behalf.",
    code: "IDENTITY_USER_AUTHENTICATION_REQUIRED",
    fix: "Use personal Web API mode with your own Entra login, without a static token or shared HTTP connection.",
};

test("T8 a connection that is not personal gets one connection refusal for every create that does not succeed, whatever the name class or flag state; nothing more happens", async () => {
    for (const ownerBoundDefault of [false, true]) {
        deploy({ ownerBoundDefault });
        const requests = [
            ["owner-bound name", { identity_id: "as-me" }],
            ["unknown name", { identity_id: "never-registered" }],
            ["owner-bound name, named agent", { identity_id: "as-me", agent: "reader" }],
            ["unknown name, named agent", { identity_id: "never-registered", agent: "reader" }],
            ["owner-bound name with system_message", { identity_id: "as-me", agent: "reader", system_message: "s" }],
            ["owner-bound name (identity)", { identity: "as-me" }],
            ["owner-bound name (identity), named agent", { identity: "as-me", agent: "reader" }],
            ["owner-bound name (identity) with system_message", { identity: "as-me", agent: "reader", system_message: "s" }],
            ["unknown name (identity)", { identity: "never-registered" }],
            ...(ownerBoundDefault ? [["omitted owner-bound default", {}], ["omitted owner-bound default, named agent", { agent: "reader" }],
                ["omitted owner-bound default with system_message", { agent: "reader", system_message: "s" }]] : []),
        ];
        // Refused here, before any create: an owner-bound name or an omitted owner-bound default on this connection.
        const localRefusal = (args) => args.identity === "as-me" || args.identity_id === "as-me" || (ownerBoundDefault && args.identity === undefined && args.identity_id === undefined);
        for (const flagOff of [false, true]) {
            for (const [mode, opts] of Object.entries(NOT_PERSONAL)) {
                const seen = new Set();
                for (const [label, args] of requests) {
                    const { ctx, calls } = fakeContext({ ...opts, flagOff, ownerBoundDefault });
                    const result = await createCall(ctx, args);
                    assert.equal(result?.isError, true, `${mode}: ${label}`);
                    assert.deepEqual(parsed(result), SERVICE_ONLY, `${mode}: ${label}, default ${ownerBoundDefault ? "as-me" : "work"}, flag ${flagOff ? "off" : "on"}`);
                    seen.add(whole(result));
                    assert.deepEqual(calls.filter(([, op]) => op === "renameSession" || op === "send"), [], `${mode}: ${label}: no follow-up`);
                    if (localRefusal(args)) assert.deepEqual(calls.filter(([, op]) => /^createSession/.test(op)), [], `${mode}: ${label}: no client create`);
                }
                assert.equal(seen.size, 1, `${mode}: byte-identical across every name class`);
            }
        }
    }
    deploy({ ownerBoundDefault: false });
});

test("T8 a permitted non-user create still succeeds on a connection that is not personal: an allowed name, and omission with a non-owner-bound default", async () => {
    deploy({ ownerBoundDefault: false });
    for (const [mode, opts] of Object.entries(NOT_PERSONAL)) {
        for (const args of [{ identity_id: "work" }, { identity: "work" }, {}, { agent: "reader" }]) {
            const { ctx } = fakeContext(opts);
            const result = await createCall(ctx, args);
            assert.notEqual(result?.isError, true, `${mode}: ${JSON.stringify(args)}: ${result?.content?.[0]?.text}`);
            assert.equal(parsed(result).session_id, NEW_ID);
        }
    }
});

test("T8 a personal connection gets the one generic selection refusal for an unavailable or denied name, with the flag on or off", async () => {
    deploy({ ownerBoundDefault: false });
    const generic = { error: "This identity is not available for binding.", code: "IDENTITY_NOT_BINDABLE" };
    for (const flagOff of [false, true]) {
        for (const args of [{ identity_id: "never-registered" }, ...(flagOff ? [{ identity_id: "as-me" }] : [])]) {
            const { ctx } = fakeContext({ personal: true, flagOff });
            const result = await createCall(ctx, args);
            assert.deepEqual(parsed(result), generic, `${JSON.stringify(args)} flag ${flagOff ? "off" : "on"}`);
        }
    }
    const { ctx } = fakeContext({ personal: true });
    assert.equal(parsed(await createCall(ctx, { identity_id: "as-me" })).session_id, NEW_ID, "the personal caller's own As Me binds");
});

test("a Workflow's session takes an identity with the same checks and refusals as any other session", async () => {
    deploy({ ownerBoundDefault: false });
    const run = async (opts, args) => {
        const made = fakeContext(opts);
        const created = [];
        const mgmt = made.ctx.mgmt;
        made.ctx.mgmt = new Proxy(mgmt, { get: (t, p) => (p === "createSessionForWorkflow" ? async (ref, o) => {
            created.push(o);
            if (!["work", "as-me", undefined].includes(o.identity)) throw identityBindError("IDENTITY_NOT_BINDABLE");
            if (opts.leave) made.state.account = key(B);
            return { sessionId: NEW_ID, workflowRef: ref, title: "T" };
        } : t[p]) });
        const result = await tools(made.ctx).get("create_session_for_workflow")({ ref: "demo/echo", ...args }, {});
        return { answer: parsed(result), created };
    };
    const personal = { personal: true };
    const named = await run(personal, { identity: "as-me" });
    assert.equal(named.answer.session_id, NEW_ID);
    assert.equal(named.created[0].identity, "as-me");
    assert.equal("identity" in (await run(personal, {})).created[0], false, "omitted: the deployment's default decides");
    assert.equal((await run(personal, { identity: "never-registered" })).answer.code, "IDENTITY_NOT_BINDABLE");
    assert.equal((await run(personal, { identity: "work", identity_id: "work" })).answer.code, "IDENTITY_SELECTOR_CONFLICT");
    for (const opts of Object.values(NOT_PERSONAL)) {
        const { answer, created } = await run(opts, { identity: "as-me" });
        assert.deepEqual([answer, created], [SERVICE_ONLY, []]);
        assert.equal((await run(opts, { identity: "work" })).answer.session_id, NEW_ID);
    }
    const left = await run({ personal: true, leave: true }, { identity: "as-me" });
    assert.equal(left.answer.session_id, undefined, "the account changed: no reference");
    assert.deepEqual(left.answer.completed, ["create"]);
});

// ─── T4: the reference is released only while the confirmed caller still holds ──────────────────────────────────

const AUTH_REQUIRED = {
    error: "A verified user sign-in is required to create this session.",
    code: "IDENTITY_USER_AUTHENTICATION_REQUIRED",
    fix: "Sign in with your own account for this API. For personal MCP, use pilotswarm auth login --api-url with the configured Web API URL.",
};

/** A context whose account changes (to B, gone, unreadable) at the named point of create_session. */
function changingAt(point, change) {
    const made = fakeContext({ personal: true });
    const { ctx, calls, state } = made;
    const flip = () => change(state);
    const create = ctx.client.createSession;
    const createForAgent = ctx.client.createSessionForAgent;
    if (point === "after-create") {
        ctx.client.createSession = async (...a) => { const s = await create(...a); flip(); return s; };
        ctx.client.createSessionForAgent = async (...a) => { const s = await createForAgent(...a); flip(); return s; };
    }
    if (point === "after-rename") {
        const rename = ctx.mgmt.renameSession;
        ctx.mgmt = new Proxy(ctx.mgmt, { get: (t, p) => (p === "renameSession" ? async (...a) => { await rename(...a); flip(); } : t[p]) });
    }
    return { ctx, calls };
}

const CHANGES = {
    "switched to B": (s) => { s.account = key(B); },
    "account gone": (s) => { s.account = null; },
    "cache unreadable": (s) => { s.fail = true; },
};

test("T4 after the account changes or cannot be confirmed, no reference is released — with no follow-ups, before the rename, before the first prompt — and nothing more happens", async () => {
    deploy({ ownerBoundDefault: false });
    for (const [label, change] of Object.entries(CHANGES)) {
        for (const [point, args, completed] of [
            ["after-create", { identity_id: "as-me" }, ["create"]],
            ["after-create", { identity_id: "work" }, ["create"]],
            ["after-create", { identity_id: "as-me", agent: "reader" }, ["create"]],
            ["after-create", { identity_id: "as-me", title: "t" }, ["create"]],
            ["after-create", { identity_id: "as-me", prompt: "hello" }, ["create"]],
            ["after-rename", { identity_id: "as-me", title: "t", prompt: "hello" }, ["create", "rename"]],
        ]) {
            const { ctx, calls } = changingAt(point, change);
            const result = await createCall(ctx, args);
            const text = JSON.stringify(result);
            assert.equal(result?.isError, true, `${label} ${point} ${JSON.stringify(args)}`);
            assert.deepEqual(parsed(result), { ...AUTH_REQUIRED, completed }, `${label} ${point} ${JSON.stringify(args)}`);
            assert.equal(text.includes(NEW_ID), false, "no reference in the text or structured content");
            assert.equal(text.includes("session_id"), false);
            const creates = calls.filter(([, op]) => op === "createSession" || op === "createSessionForAgent").length;
            assert.equal(creates, 1, "one create, no second");
            const renames = calls.filter(([, op]) => op === "renameSession").length;
            assert.equal(renames, completed.includes("rename") ? 1 : 0, "no rename after the change");
            assert.deepEqual(calls.filter(([, op]) => op === "send"), [], "no prompt after the change");
            assert.deepEqual(calls.filter(([, op]) => /delete|update|rebind/i.test(op)), [], "no delete, update or rebind");
        }
    }
});

test("T4 control: the confirmed caller still holding gets the reference, the rename and the prompt", async () => {
    deploy({ ownerBoundDefault: false });
    const { ctx, calls } = fakeContext({ personal: true });
    const result = await createCall(ctx, { identity_id: "as-me", title: "t", prompt: "hello" });
    assert.notEqual(result?.isError, true);
    assert.equal(parsed(result).session_id, NEW_ID);
    assert.equal(calls.filter(([, op]) => op === "renameSession").length, 1);
    assert.equal(calls.filter(([, op]) => op === "send").length, 1);
});

// ─── The `identity` parameter (START-ID): read raw, before the connection class; Web mode forwards it unchanged ──

const RETIRED = { error: "identityMode is not supported.", code: "IDENTITY_SELECTOR_INVALID", fix: "Send identity instead." };
const CONFLICT = { error: "Multiple identity selectors were supplied.", code: "IDENTITY_SELECTOR_CONFLICT", fix: "Send identity alone." };

test("identity_mode is retired: refused by presence on every connection (any value), before the connection class and before any create", async () => {
    deploy({ ownerBoundDefault: false });
    for (const [mode, opts] of Object.entries({ ...NOT_PERSONAL, personal: { personal: true } })) {
        for (const value of ["user", "default", "anything"]) {
            const { ctx, calls } = fakeContext(opts);
            const result = await createCall(ctx, { identity_mode: value });
            assert.deepEqual(parsed(result), RETIRED, `${mode} ${value}`);
            assert.deepEqual(calls.filter(([, op]) => /^createSession/.test(op)), [], `${mode} ${value}: no create`);
        }
    }
});

test("identity with identity_id is a conflict; null, malformed or another spelling is refused; nothing is created", async () => {
    deploy({ ownerBoundDefault: false });
    for (const [args, expected] of [
        [{ identity: "work", identity_id: "work" }, CONFLICT],
        [{ identity: null }, "IDENTITY_SELECTOR_INVALID"],
        [{ identity: "Work" }, "IDENTITY_SELECTOR_INVALID"],
        [{ identityId: "work" }, "IDENTITY_SELECTOR_INVALID"],
        [{ logical_identity: "work" }, "IDENTITY_SELECTOR_INVALID"],
        [{ owner: "someone-else", identity: "work" }, "IDENTITY_SELECTOR_INVALID"],
    ]) {
        for (const opts of [{ personal: true }, { webMode: false }]) {
            const { ctx, calls } = fakeContext(opts);
            const result = await createCall(ctx, args);
            assert.equal(result?.isError, true, JSON.stringify(args));
            if (typeof expected === "string") assert.equal(parsed(result).code, expected, JSON.stringify(args));
            else assert.deepEqual(parsed(result), expected);
            assert.deepEqual(calls.filter(([, op]) => /^createSession/.test(op)), [], `${JSON.stringify(args)}: no create`);
        }
    }
});

test("identity reaches the client as identity (Web mode: the web client sends it only on the named create); omission sends no selector", async () => {
    deploy({ ownerBoundDefault: false });
    for (const [args, op] of [[{ identity: "as-me" }, "createSession"], [{ identity: "as-me", agent: "reader" }, "createSessionForAgent"], [{ identity_id: "work" }, "createSession"]]) {
        const { ctx, calls } = fakeContext({ personal: true });
        const result = await createCall(ctx, args);
        assert.equal(parsed(result).session_id, NEW_ID, JSON.stringify(args));
        const [[, called, callArgs]] = calls.filter(([, o]) => /^createSession/.test(o));
        assert.equal(called, op);
        const opts = callArgs.at(-1);
        assert.equal(opts.identity, args.identity ?? args.identity_id, "the one name, as identity");
        for (const key of ["identityId", "identityMode", "identityBindContext"]) assert.equal(Object.hasOwn(opts, key), false, `Web mode sends no ${key}`);
    }
    const { ctx, calls } = fakeContext({ personal: true });
    await createCall(ctx, {});
    const opts = calls.find(([, o]) => o === "createSession")[2][0];
    for (const key of ["identity", "identityId", "identityMode"]) assert.equal(Object.hasOwn(opts, key), false, `omission sends no ${key}`);
});

test("T4 an existing reference is preserved across an account change: the earlier session is not renamed, prompted, deleted or rebound, and only the new create is withheld", async () => {
    deploy({ ownerBoundDefault: false });
    const { ctx, calls, state } = fakeContext({ personal: true });
    let n = 0;
    const create = ctx.client.createSession;
    ctx.client.createSession = async (...a) => { const s = await create(...a); n += 1; return { ...s, sessionId: `${s.sessionId.slice(0, -1)}${n}` }; };
    const first = await createCall(ctx, { identity: "as-me" });
    const firstId = parsed(first).session_id;
    assert.ok(firstId, "the first reference is released while the caller holds");
    state.account = key(B);
    const before = calls.length;
    const second = await createCall(ctx, { identity: "as-me", title: "t", prompt: "hello" });
    assert.equal(parsed(second).code, "IDENTITY_USER_AUTHENTICATION_REQUIRED");
    const after = calls.slice(before);
    assert.equal(JSON.stringify(after).includes(firstId), false, "nothing touches the earlier session");
    assert.deepEqual(after.filter(([, op]) => /rename|send|delete|update|rebind/i.test(op)), [], "no follow-up of any kind");
});
