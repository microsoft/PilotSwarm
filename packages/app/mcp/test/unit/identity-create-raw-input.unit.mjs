/**
 * START-ID SEC-3 over MCP's real input boundaries.
 *
 * - stdio: the real StdioServerTransport reading the guarded stdin (guardStdin), and HTTP: the real
 *   WebStandardStreamableHTTPServerTransport behind the same pre-parse check (rawHttpRefusal). A create_session call
 *   whose raw arguments repeat a selector, retired or override key is refused from the raw text — the parsed object
 *   keeps only the last copy — with the fixed conflict refusal and no create. Overrides are refused too.
 * - A personal login whose pinned account is not confirmed (at start or now) gets the fixed missing-login refusal before
 *   any create: no create, reference or follow-up. A deliberately nonpersonal connection keeps its allowed creates.
 * - The MCP Web sender against an older receiver: one named request, 503, no reference.
 *
 * Run: node --test mcp/test/unit/identity-create-raw-input.unit.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ambientProvider, declareNoInteractionPolicy, ownerTokenBrokerProvider, registerIdentity, sealIdentityRegistry, WebPilotSwarmClient } from "pilotswarm-sdk";
import { resetIdentityRegistryForTests } from "../../../../sdk/dist/identity-registry.js";
import { NAMED_ROUTES, startStubReceiver } from "../../../../sdk/test/helpers/stub-receiver.mjs";
import { createMcpServer } from "../../dist/src/server.js";
import { guardStdin, rawHttpRefusal } from "../../dist/src/raw-input.js";
import { currentPersonalCaller } from "../../dist/src/personal.js";

resetIdentityRegistryForTests();
registerIdentity({ id: "as-me", label: "As Me", provider: ownerTokenBrokerProvider(), default: false, policy: { ownerBound: true, sharing: "private" } });
registerIdentity({ id: "work", label: "Work", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
declareNoInteractionPolicy();
sealIdentityRegistry({ env: {} });

const A = { oid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", tid: "tttttttt-tttt-4ttt-8ttt-tttttttttttt" };
const KEY = `${A.oid}.${A.tid}`;
const NEW_ID = "55555555-5555-4555-8555-555555555555";
const CONFLICT = { error: "Multiple identity selectors were supplied.", code: "IDENTITY_SELECTOR_CONFLICT", fix: "Send identity alone." };
const AUTH_REQUIRED = {
    error: "A verified user sign-in is required to create this session.",
    code: "IDENTITY_USER_AUTHENTICATION_REQUIRED",
    fix: "Sign in with your own account for this API. For personal MCP, use pilotswarm auth login --api-url with the configured Web API URL.",
};

/** A server context whose client records every create; `personal` picks the connection kind. */
function context({ webMode = true, transport = "stdio", personal = "none", client } = {}) {
    const calls = [];
    const handle = (sessionId) => ({ sessionId, send: async (...a) => { calls.push(["send", sessionId, ...a]); } });
    const recorder = (label) => new Proxy({}, {
        get(_t, prop) {
            if (typeof prop === "symbol" || prop === "then" || prop === "toJSON") return undefined;
            return (...args) => { calls.push([label, String(prop), args]); return Promise.resolve({}); };
        },
    });
    const ctx = {
        client: client ?? {
            createSession: async (opts) => { calls.push(["createSession", opts]); return handle(NEW_ID); },
            createSessionForAgent: async (name, opts) => { calls.push(["createSessionForAgent", name, opts]); return handle(NEW_ID); },
        },
        mgmt: new Proxy({ getSession: async (id) => ({ sessionId: id, identityMode: "default", status: "idle" }), renameSession: async (...a) => { calls.push(["renameSession", ...a]); } },
            { get: (t, p) => (p in t ? t[p] : recorder("mgmt")[p]) }),
        facts: recorder("facts"), enhancedFacts: recorder("enhancedFacts"), graph: recorder("graph"), api: recorder("api"), web: recorder("web"),
        admin: true, agentMgmt: "full", workflowCommands: true, workflowTestMode: false, role: "admin",
        authz: { ownershipEnforced: true, defaultVisibility: "private", systemVisibility: "read" },
        webMode, transport, models: null, skills: [], registeredAgents: [], systemAgentIds: new Set(), async refreshSystemAgentIds() {},
        // A personal login: confirmed (its pinned account holds), or unconfirmed (never confirmed at start).
        ...(personal !== "none" ? { personalConnection: true } : {}),
        ...(personal === "confirmed" ? { personalCaller: { provider: "entra", subject: A.oid }, personalAccountKey: KEY, credentialAccountKey: async () => KEY } : {}),
    };
    return { ctx, calls };
}
const creates = (calls) => calls.filter(([op]) => op === "createSession" || op === "createSessionForAgent");

const line = (obj) => `${JSON.stringify(obj)}\n`;
const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
const INITIALIZED = { jsonrpc: "2.0", method: "notifications/initialized" };
/** A tools/call create_session request whose arguments are written out as raw JSON text (repeats kept). */
const rawCall = (id, argsText) => `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"create_session","arguments":${argsText}}}\n`;

/** The real stdio transport over the guarded stdin; returns the parsed responses by id. */
async function overStdio(ctx, rawLines, guardOptions) {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const responses = new Map();
    let buffer = "";
    stdout.on("data", (chunk) => {
        buffer += chunk.toString();
        let nl;
        while ((nl = buffer.indexOf("\n")) >= 0) {
            const text = buffer.slice(0, nl);
            buffer = buffer.slice(nl + 1);
            if (text.trim()) { const msg = JSON.parse(text); if (msg.id !== undefined) responses.set(msg.id, msg); }
        }
    });
    const server = createMcpServer(ctx);
    await server.connect(new StdioServerTransport(guardStdin(stdin, stdout, guardOptions), stdout));
    stdin.write(line(INIT));
    stdin.write(line(INITIALIZED));
    // A string is one write; an array of Buffers is several writes of one line's bytes (a chunk boundary inside it).
    for (const text of rawLines) {
        if (Array.isArray(text)) for (const part of text) { stdin.write(part); await new Promise((r) => setTimeout(r, 5)); }
        else stdin.write(text);
    }
    const want = rawLines.length + 1;
    for (let i = 0; i < 200 && responses.size < want; i++) await new Promise((r) => setTimeout(r, 10));
    await server.close();
    return responses;
}

const toolBody = (msg) => JSON.parse(msg.result.content[0].text);

test("SEC-3 stdio: a repeated selector, retired or override key in the raw create_session arguments is refused from the raw text; nothing is created", async () => {
    for (const argsText of [
        `{"identity":"work","identity":"as-me"}`,
        `{"identity":"as-me","identity":"work"}`,
        `{"identity_id":"work","identity_id":"work"}`,
        `{"identity":"work","identity_mode":"user","identity_mode":"user"}`,
        `{"owner":{"subject":"a"},"owner":{"subject":"b"}}`,
    ]) {
        const { ctx, calls } = context({ webMode: false });
        const responses = await overStdio(ctx, [rawCall(7, argsText)]);
        const msg = responses.get(7);
        assert.ok(msg, `${argsText}: answered`);
        assert.equal(msg.result?.isError, true, argsText);
        assert.deepEqual(toolBody(msg), CONFLICT, argsText);
        assert.deepEqual(creates(calls), [], `${argsText}: no create`);
    }
});

test("a repeated selector is refused from the raw text of create_session_for_workflow too", async () => {
    const { ctx } = context({ webMode: false });
    const call = rawCall(7, `{"ref":"demo/echo","identity":"work","identity":"as-me"}`).replace('"create_session"', '"create_session_for_workflow"');
    assert.deepEqual(toolBody((await overStdio(ctx, [call])).get(7)), CONFLICT);
});

test("SEC-3 stdio: an override is refused and one plain name still creates once (control)", async () => {
    const { ctx, calls } = context({ webMode: false });
    const responses = await overStdio(ctx, [rawCall(8, `{"identity":"work","owner":{"provider":"x","subject":"y"}}`), rawCall(9, `{"identity":"work"}`)]);
    assert.equal(toolBody(responses.get(8)).code, "IDENTITY_SELECTOR_INVALID");
    assert.equal(JSON.parse(responses.get(9).result.content[0].text).session_id, NEW_ID);
    assert.equal(creates(calls).length, 1);
});

test("SEC-3 HTTP: the same raw check before the real streamable HTTP transport parses the body; nothing is created", async () => {
    const { ctx, calls } = context({ webMode: true, transport: "http" });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => "sid-1", enableJsonResponse: true });
    await createMcpServer(ctx).connect(transport);
    const post = async (text, sid) => {
        const request = new Request("http://mcp.test/mcp", { method: "POST", body: text,
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer k", ...(sid ? { "mcp-session-id": sid, "mcp-protocol-version": "2025-03-26" } : {}) } });
        return (await rawHttpRefusal(request)) ?? transport.handleRequest(request);
    };
    const init = await post(JSON.stringify(INIT));
    assert.equal(init.status, 200);
    await post(JSON.stringify(INITIALIZED), "sid-1");
    for (const argsText of [`{"identity":"work","identity":"as-me"}`, `{"owner":"a","owner":"b"}`]) {
        const res = await post(rawCall(11, argsText).trim(), "sid-1");
        const msg = await res.json();
        assert.equal(msg.id, 11);
        assert.deepEqual(toolBody(msg), CONFLICT, argsText);
    }
    assert.deepEqual(creates(calls), [], "no create");
    const ok = await (await post(rawCall(12, `{"identity":"work"}`).trim(), "sid-1")).json();
    assert.equal(JSON.parse(ok.result.content[0].text).session_id, NEW_ID, "a plain create still reaches the tool");
    assert.equal(creates(calls).length, 1);
});

test("SEC-3 an unconfirmed personal login gets the fixed missing-login refusal before any create — whatever the name, omission included — with no reference or follow-up", async () => {
    for (const args of [{}, { identity: "work" }, { identity: "as-me" }, { identity: "work", agent: "reader" }, { title: "t", prompt: "hello" }]) {
        const { ctx, calls } = context({ webMode: true, personal: "unconfirmed" });
        const responses = await overStdio(ctx, [line({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "create_session", arguments: args } })]);
        const msg = responses.get(5);
        assert.equal(msg.result?.isError, true, JSON.stringify(args));
        assert.deepEqual(toolBody(msg), AUTH_REQUIRED, JSON.stringify(args));
        assert.equal(JSON.stringify(msg).includes(NEW_ID), false, "no reference");
        assert.deepEqual(calls, [], `${JSON.stringify(args)}: no create, rename, prompt or other call`);
    }
    // A pinned account that changed before the create is the same refusal, before the create.
    const { ctx, calls } = context({ webMode: true, personal: "confirmed" });
    ctx.credentialAccountKey = async () => "someone-else.tenant";
    const msg = (await overStdio(ctx, [line({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "create_session", arguments: { identity: "work" } } })])).get(6);
    assert.deepEqual(toolBody(msg), AUTH_REQUIRED);
    assert.deepEqual(creates(calls), []);
});

test("SEC-3 control: a deliberately nonpersonal connection keeps its allowed creates (a non-owner-bound name and omission)", async () => {
    for (const opts of [{ webMode: false }, { webMode: true, transport: "stdio" }, { webMode: true, transport: "http" }]) {
        for (const args of [{}, { identity: "work" }]) {
            const { ctx, calls } = context(opts);
            const msg = (await overStdio(ctx, [line({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "create_session", arguments: args } })])).get(4);
            assert.notEqual(msg.result?.isError, true, `${JSON.stringify(opts)} ${JSON.stringify(args)}: ${msg.result?.content?.[0]?.text}`);
            assert.equal(creates(calls).length, 1);
        }
    }
});

test("SEC-3 the MCP Web sender on an older receiver: one named request, the fixed 503, no reference and no follow-up", async (t) => {
    const stub = await startStubReceiver({ behavior: "old-build" });
    t.after(stub.close);
    const { ctx } = context({ webMode: true, personal: "confirmed", client: new WebPilotSwarmClient({ apiUrl: stub.url }) });
    const msg = (await overStdio(ctx, [line({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "create_session", arguments: { identity: "as-me", title: "t", prompt: "hi" } } })])).get(3);
    assert.equal(msg.result?.isError, true);
    assert.equal(toolBody(msg).code, "IDENTITY_BIND_CHECK_UNAVAILABLE");
    assert.deepEqual(stub.requests.map((r) => `${r.method} ${r.path}`), [`POST ${NAMED_ROUTES.createSessionWithIdentity}`]);
    assert.equal(JSON.stringify(msg).includes("session_id"), false);
});

// ─── r3: sign-in before the duplicate response; UTF-8 across stdin chunks ────────────────────────────────────────

/** The guard's sign-in condition, as the MCP binary wires it: a personal login whose pinned account is not confirmed now. */
const signInRequired = (ctx) => async () => ctx.personalConnection === true && !(await currentPersonalCaller(ctx));

const DUPLICATES = [`{"identity":"work","identity":"as-me"}`, `{"owner":"a","owner":"b"}`];

test("r3 stdio: an unconfirmed or changed personal login gets the sign-in refusal before any duplicate-selector response; a confirmed login with duplicates gets the conflict", async () => {
    for (const argsText of DUPLICATES) {
        for (const [label, make] of [
            ["unconfirmed", () => context({ webMode: true, personal: "unconfirmed" })],
            ["changed", () => { const made = context({ webMode: true, personal: "confirmed" }); made.ctx.credentialAccountKey = async () => "someone-else.tenant"; return made; }],
        ]) {
            const { ctx, calls } = make();
            const msg = (await overStdio(ctx, [rawCall(21, argsText)], { signInRequired: signInRequired(ctx) })).get(21);
            assert.equal(msg.result?.isError, true, `${label} ${argsText}`);
            assert.deepEqual(toolBody(msg), AUTH_REQUIRED, `${label} ${argsText}`);
            assert.equal(JSON.stringify(msg).includes(NEW_ID), false, "no reference");
            assert.deepEqual(calls, [], `${label} ${argsText}: no create or any other call`);
        }
        const { ctx, calls } = context({ webMode: true, personal: "confirmed" });
        const msg = (await overStdio(ctx, [rawCall(22, argsText)], { signInRequired: signInRequired(ctx) })).get(22);
        assert.deepEqual(toolBody(msg), CONFLICT, `confirmed ${argsText}`);
        assert.deepEqual(creates(calls), []);
    }
});

test("r3 HTTP: the same order before the streamable HTTP transport parses the body", async () => {
    for (const argsText of DUPLICATES) {
        for (const [label, personal, expected] of [["unconfirmed", "unconfirmed", AUTH_REQUIRED], ["confirmed", "confirmed", CONFLICT]]) {
            const { ctx, calls } = context({ webMode: true, transport: "http", personal });
            const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => "sid-r3", enableJsonResponse: true });
            await createMcpServer(ctx).connect(transport);
            const guard = { signInRequired: signInRequired(ctx) };
            const post = async (text, sid) => {
                const request = new Request("http://mcp.test/mcp", { method: "POST", body: text,
                    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(sid ? { "mcp-session-id": sid, "mcp-protocol-version": "2025-03-26" } : {}) } });
                return (await rawHttpRefusal(request, guard)) ?? transport.handleRequest(request);
            };
            await post(JSON.stringify(INIT));
            await post(JSON.stringify(INITIALIZED), "sid-r3");
            const msg = await (await post(rawCall(23, argsText).trim(), "sid-r3")).json();
            assert.deepEqual(toolBody(msg), expected, `${label} ${argsText}`);
            assert.equal(JSON.stringify(msg).includes(NEW_ID), false);
            assert.deepEqual(creates(calls), [], `${label}: no create`);
        }
    }
});

test("r3 stdio: a multibyte character split across two stdin writes reaches the tool unchanged, in exactly one call", async () => {
    const title = "Café – 漢字 😀 done";
    const bytes = Buffer.from(rawCall(31, JSON.stringify({ identity: "work", title })), "utf8");
    const emoji = bytes.indexOf(Buffer.from("😀", "utf8"));
    for (const cut of [emoji + 1, emoji + 2, emoji + 3, bytes.indexOf(Buffer.from("漢", "utf8")) + 1]) {
        const { ctx, calls } = context({ webMode: false });
        const msg = (await overStdio(ctx, [[bytes.subarray(0, cut), bytes.subarray(cut)]])).get(31);
        assert.notEqual(msg?.result?.isError, true, `cut ${cut}: ${msg?.result?.content?.[0]?.text}`);
        assert.equal(creates(calls).length, 1, `cut ${cut}: exactly one create`);
        assert.deepEqual(calls.filter(([op]) => op === "renameSession").map(([, , t]) => t), [title], `cut ${cut}: the text is unchanged`);
    }
});

test("r3 the binary's sign-in condition is the exported one (personalSignInRequired)", async () => {
    const { personalSignInRequired } = await import("../../dist/src/raw-input.js");
    assert.equal(typeof personalSignInRequired, "function");
    for (const [personal, expected] of [["unconfirmed", true], ["confirmed", false], ["none", false]]) {
        const { ctx } = context({ webMode: true, personal });
        assert.equal(await personalSignInRequired(ctx), expected, personal);
    }
    const { ctx } = context({ webMode: true, personal: "confirmed" });
    ctx.credentialAccountKey = async () => "someone-else.tenant";
    assert.equal(await personalSignInRequired(ctx), true, "changed");
});
