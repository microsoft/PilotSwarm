/**
 * Identity token portal regressions: consent profile, vault wiring, approvals and error handling.
 *
 * - The token routes answer only allowlisted codes with fixed messages on both
 *   /api/v1 and /api/rpc; anything else is INTERNAL_ERROR.
 * - Portal submission is refused while identity sessions are off.
 * - One end-to-end canary: a real portal server, the real broker and the
 *   user-token fetch (ctx.userFetch) of a tool in a Run-as-me session, on the success path and on every failure path.
 *   Logs, delayed traces, events/history, facts, artifacts, store dumps and
 *   HTTP bodies are scanned for the token and the data keys, each with a
 *   positive control proving the sink saw data.
 *
 * Synthetic tokens only; the vault is the test-only fixture.
 * Run (after the SDK build): node --test web/test/identity-token-consent.test.mjs
 */
import test, { before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { useRunAsMeRegistry, withIdentityRegistry } from "../../../sdk/test/helpers/identity-registry.mjs";
import * as jose from "jose";
import {
    createFixtureKeyProvider,
    fixtureVault,
    resetFixtureVault,
    FIXTURE_TENANT_ID,
    FIXTURE_CLIENT_ID,
    FIXTURE_RESOURCE_KEY,
    FIXTURE_RESOURCE,
    FIXTURE_RESOURCE_HOST,
    FIXTURE_RESOURCES_JSON,
    fixtureProfileEnv,
    fixtureKeyProviderEnv,
    fixturePortalEnv,
} from "../../../sdk/test/support/identity-token-fixture.mjs";

// The required profile settings (fake values); the validator reads them from the process environment.
Object.assign(process.env, fixtureProfileEnv());
import * as sdk from "pilotswarm-sdk";

// Namespace import: a pre-fix build without these exports fails by assertion, not at link time.
const need = (name) => sdk[name] ?? (() => assert.fail(`pilotswarm-sdk does not export ${name}`));
const createIdentityTokenBroker = need("createIdentityTokenBroker");
const resolveIdentityTokenResources = need("resolveIdentityTokenResources");
const identityTokenTargetBinding = need("identityTokenTargetBinding");
const createRedactingSpanProcessor = need("createRedactingSpanProcessor");
const createIdentityUserFetch = need("createIdentityUserFetch");

const TENANT = FIXTURE_TENANT_ID;
const KEY = FIXTURE_RESOURCE_KEY;
const API = FIXTURE_RESOURCE;
const CLIENT = FIXTURE_CLIENT_ID;
const RESOURCES = resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON });
const ALICE = Object.freeze({ provider: "entra", subject: "oid-alice" });
const PRINCIPAL = { ...ALICE, tenantId: TENANT, oid: ALICE.subject, tid: TENANT, email: "alice@contoso.test", displayName: "Alice", roles: ["user"], groups: [] };

const { publicKey, privateKey } = await jose.generateKeyPair("RS256");

async function mint(claims = {}, key = privateKey) {
    const iat = Math.floor(Date.now() / 1000);
    const body = { aud: API, tid: TENANT, oid: ALICE.subject, scp: "items.read items.write", ver: "1.0", appid: CLIENT,
        iss: `https://sts.windows.net/${TENANT}/`, iat, nbf: iat, exp: iat + 3600, ...claims };
    return new jose.SignJWT(body).setProtectedHeader({ alg: "RS256", kid: "k1" }).sign(key);
}

// ── an in-memory token store shared by the portal transport and the broker ──

function memoryStore() {
    const requests = new Map();
    const handoffs = new Map();
    const tokens = new Map();
    const gens = new Map();
    const gen = (root) => gens.get(root) ?? 0;
    return {
        requests, handoffs, tokens,
        dump: () => JSON.stringify({ requests: [...requests], handoffs: [...handoffs], tokens: [...tokens] }),
        async getStoredToken(root, resource, owner) {
            const row = tokens.get(`${root}|${resource}|${owner.subject}`);
            return row ? { ...row, generation: row.generation ?? 0, ownerGeneration: 0 } : null;
        },
        async isCurrent({ rootSessionId, generation, ownerGeneration }) { return generation === gen(rootSessionId) && ownerGeneration === 0; },
        async putStoredToken(row) {
            if ((row.generation ?? 0) !== gen(row.rootSessionId)) return false;
            tokens.set(`${row.rootSessionId}|${row.resource}|${row.owner.subject}`, row);
            return true;
        },
        async revokeStoredToken(root, resource, owner) { return tokens.delete(`${root}|${resource}|${owner.subject}`); },
        async evictStoredToken({ rootSessionId, resource, owner, generation, envelope }) {
            const row = tokens.get(`${rootSessionId}|${resource}|${owner.subject}`);
            if (!row || generation !== gen(rootSessionId) || (row.generation ?? 0) !== generation || JSON.stringify(row.envelope) !== JSON.stringify(envelope)) return false;
            gens.set(rootSessionId, gen(rootSessionId) + 1);
            for (const [id, r] of requests) if (r.rootSessionId === rootSessionId) { requests.delete(id); handoffs.delete(id); }
            for (const key of tokens.keys()) if (key.startsWith(`${rootSessionId}|`)) tokens.delete(key);
            return true;
        },
        async createRequest(row) { requests.set(row.requestId, { ...row, status: "pending", generation: gen(row.rootSessionId) }); return { generation: gen(row.rootSessionId), ownerGeneration: 0 }; },
        async getRequest(id) { return requests.get(id) ?? null; },
        async takeHandoff(id) {
            const h = handoffs.get(id);
            if (!h) return null;
            handoffs.delete(id);
            requests.delete(id);
            return { ...h, currentGeneration: gen(h.rootSessionId) };
        },
        async getStop() { return { stopped: false, generation: 0 }; },
    };
}

const IDENTITY = { mode: "user", provider: "entra", subject: ALICE.subject, rootSessionId: "ida", identity: "user", binding: "owner-token-broker" };
const state = { store: memoryStore(), transportFault: null };

function transport() {
    return {
        getSessionAccess: async (id, viewer) => (id === "ida" ? {
            rootSessionId: "ida", isSystem: false, systemVisibility: null, visibility: "private",
            viewerIsOwner: viewer?.subject === ALICE.subject, owner: { ...ALICE }, viewerShareAccess: null,
            identityMode: "user", identityOwner: { ...ALICE }, viewerIsIdentityOwner: viewer?.subject === ALICE.subject && viewer?.provider === "entra",
        } : null),
        getSessionIdentity: async (id) => (id === "ida" ? { ...IDENTITY } : null),
        getSessionIdentities: async (ids) => new Map(ids.filter((i) => i === "ida").map((i) => [i, { ...IDENTITY }])),
        recordAuthzAudit: async () => {},
        getIdentityTokenRequest: async (requestId) => {
            if (state.transportFault) throw state.transportFault();
            const row = state.store.requests.get(requestId);
            // As the management client: the bound scope is read from the stored request context.
            const requestedScope = row?.requestedScope ?? row?.context?.requestedScope;
            const targetBinding = row?.targetBinding ?? row?.context?.targetBinding;
            return row ? { ...row, ...(requestedScope ? { requestedScope } : {}), ...(targetBinding ? { targetBinding } : {}), requestId } : null;
        },
        writeIdentityTokenHandoff: async (row) => {
            const request = state.store.requests.get(row.requestId);
            if (!request || request.status !== "pending" || request.generation !== row.generation) {
                throw Object.assign(new Error("gone"), { code: "IDENTITY_TOKEN_REQUEST_NOT_FOUND" });
            }
            request.status = "answered";
            state.store.handoffs.set(row.requestId, { status: row.status, envelope: row.envelope, tokenExpiresAt: row.tokenExpiresAt,
                expiresAt: request.expiresAt, rootSessionId: request.rootSessionId, generation: row.generation });
            return { ok: true };
        },
        revokeIdentityTokens: async () => ({ marked: true, rootSessionIds: [] }),
        getIdentityTokenStopState: async () => ({ stopped: false, generation: 0 }),
        mgmt: { getSessionIdentity: async (id) => (id === "ida" ? { ...IDENTITY } : null) },
    };
}

// ── sinks ────────────────────────────────────────────────────────────────

const sinks = { logs: [], spans: [], exported: [], events: [], history: [], facts: new Map(), artifacts: new Map(), http: [], dumps: [] };
const deks = [];
const savedWrite = { out: process.stdout.write, err: process.stderr.write };
function captureStreams() {
    for (const [name, stream] of [["out", process.stdout], ["err", process.stderr]]) {
        const original = savedWrite[name];
        stream.write = function (chunk, ...rest) {
            sinks.logs.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
            return original.call(this, chunk, ...rest);
        };
    }
}
function restoreStreams() {
    process.stdout.write = savedWrite.out;
    process.stderr.write = savedWrite.err;
}

// A batch processor that queues spans and exports them later, behind the redacting processor.
const batch = {
    onStart() {},
    onEnd(span) { sinks.spans.push(span); },
    async forceFlush() { sinks.exported.push(JSON.stringify(sinks.spans.splice(0))); },
    async shutdown() {},
};
let tracerInstance = null;
const tracer = { onEnd: (s) => (tracerInstance ??= createRedactingSpanProcessor(batch)).onEnd(s), forceFlush: () => (tracerInstance ??= createRedactingSpanProcessor(batch)).forceFlush() };
function trace(name, { body, response, error, token }) {
    tracer.onEnd({
        name,
        attributes: { "w21.marker": "span-seen", "http.request.body": JSON.stringify(body ?? {}), "http.response.body": response ?? "",
            ...(token ? { "http.request.header.authorization": `Bearer ${token}` } : {}) },
        events: error ? [{ name: "exception", attributes: { "exception.message": String(error.message), "exception.stacktrace": String(error.stack) } }] : [],
        links: [],
        status: { code: error ? 2 : 1, message: error ? String(error.message) : "" },
    });
}

let startServer, PortalRuntime, server, base;
const savedEnv = { ...process.env };

// The deployment registers user (Run-as-me).
useRunAsMeRegistry();

before(async () => {
    for (const key of Object.keys(process.env)) {
        if (/^(PORTAL_|AUTHZ_|SESSIONS_|TLS_|PLUGIN_|PILOTSWARM_|DATABASE_URL|KUBERNETES_)/.test(key)) delete process.env[key];
    }
    Object.assign(process.env, {
        PORTAL_MODE: "local", WORKERS: "0", DATABASE_URL: "sqlite::memory:",
        PORTAL_AUTH_PROVIDER: "dev", PORTAL_AUTH_DEV_ALLOW: "true", ...fixtureProfileEnv(),
    });
    captureStreams();
    ({ PortalRuntime } = await import("../runtime.js"));
    mock.method(PortalRuntime.prototype, "start", async function () {
        this.started = true;
        this.transport = transport();
        this.identityTokens = { diagnosticsFetchJwks: async () => ({ keys: [] }), keyResolver: async () => publicKey, now: () => Date.now(), resources: RESOURCES,
            keyProvider: createFixtureKeyProvider(), authProviderId: "entra", env: fixturePortalEnv() };
    });
    mock.method(PortalRuntime.prototype, "stop", async () => {});
    mock.method(PortalRuntime.prototype, "noteSignInRole", () => {});
    mock.method(PortalRuntime.prototype, "_recordAudit", () => {});
    const { getAuthProvider } = await import("../auth.js");
    mock.method(getAuthProvider(), "authenticateRequest", async (token) => (token === "portal-session" ? { ...PRINCIPAL } : null));
    ({ startServer } = await import("../server.js"));
    server = await startServer({ port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    if (server) {
        await server.stopPortal();
        process.removeListener("SIGINT", server.stopPortal);
        process.removeListener("SIGTERM", server.stopPortal);
    }
    restoreStreams();
    mock.restoreAll();
    resetFixtureVault();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
});

async function post(path, body, { token } = {}) {
    const res = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer portal-session" },
        body: JSON.stringify(body),
    });
    const text = await res.text();
    sinks.http.push(text);
    trace(`POST ${path}`, { body, response: text, token });
    return { status: res.status, body: JSON.parse(text), text };
}
const v1 = (op, body, opts) => post(`/api/v1/sessions/ida/identity-token/${op}`, body, opts);
const rpc = (method, params, opts) => post("/api/rpc", { method, params: { sessionId: "ida", ...params } }, opts);

/** Run a user-token tool against a broker on the shared store; `answer(event)` plays the owner's tab. */
async function runTool(answer, { approvalTimeoutMs = 10_000 } = {}) {
    let sent = null;
    const workerEnv = fixtureKeyProviderEnv();
    const broker = createIdentityTokenBroker({
        store: state.store, keyProvider: createFixtureKeyProvider(), resources: RESOURCES, env: workerEnv,
        recordEvent: async (sessionId, ev) => {
            sinks.events.push(JSON.stringify({ sessionId, ...ev }));
            setImmediate(() => { void answer(ev.data).catch((error) => { sinks.history.push(String(error?.stack ?? error)); }); });
        },
        pollMs: 5, approvalTimeoutMs,
    });
    const userFetchFor = createIdentityUserFetch({
        broker, env: workerEnv,
        resolveIdentity: async (id) => (id === "ida" ? { ...IDENTITY } : null),
        fetch: async (url, init) => {
            sent = { url: String(url), authorization: new Headers(init?.headers).get("authorization") };
            const user = { id: "example-alice", providerDisplayName: "Alice Owner" };
            return new Response(JSON.stringify({ authenticatedUser: user, authorizedUser: user }), { status: 200, headers: { "content-type": "application/json" } });
        },
    });
    // The shape a user-token tool gives the model: the parsed body, or a failure result carrying the code.
    let result;
    try {
        const userFetch = userFetchFor({ sessionId: "ida", toolName: "example_rest", agent: "generic" });
        const res = await userFetch({ audience: API, describe: { routeTemplate: "/me/profile", target: "me", readOnly: true } },
            `https://${FIXTURE_RESOURCE_HOST}/me/profile`);
        result = await res.json();
    } catch (error) {
        result = { resultType: "failure", error: error?.code, textResultForLlm: String(error?.message) };
    }
    const text = JSON.stringify(result);
    // What the agent keeps: the turn history, and anything it chooses to save as a fact or an artifact.
    sinks.history.push(text);
    sinks.facts.set(`tool/${sinks.facts.size}`, text);
    sinks.artifacts.set(`tool-${sinks.artifacts.size}.json`, text);
    sinks.dumps.push(state.store.dump());
    return { result, sent };
}

// ── route allowlist and flag-off gate ───────────────────────────────────

test("P01 portal submission is refused under a registry without Run-as-me; nothing is written", async () => {
    state.store = memoryStore();
    await state.store.createRequest({ requestId: "r-off", sessionId: "ida", rootSessionId: "ida", resource: KEY, owner: { ...ALICE },
        requestedScope: RESOURCES[KEY].scope, targetBinding: identityTokenTargetBinding(RESOURCES[KEY]), action: "act", agent: "a", kind: "approval", expiresAt: Date.now() + 60_000 });
    const token = await mint();
    await withIdentityRegistry(false, async () => {
        for (const call of [() => v1("submit", { requestId: "r-off", action: "act", token }, { token }),
            () => rpc("submitIdentityToken", { requestId: "r-off", action: "act", token }, { token })]) {
            const r = await call();
            assert.equal(r.status, 403);
            assert.equal(r.body.error.code, "IDENTITY_SESSIONS_DISABLED");
            assert.equal(r.text.includes(token), false);
        }
    });
    assert.equal(state.store.handoffs.size, 0);
    assert.equal(state.store.requests.get("r-off").status, "pending");
    const ok = await v1("submit", { requestId: "r-off", action: "act", token }, { token });
    assert.equal(ok.status, 200, "positive control: flag on accepts");
    assert.equal(state.store.handoffs.size, 1);
});

test("P02 token routes answer only fixed allowlisted bodies on /api/v1 and /api/rpc; anything else is INTERNAL_ERROR", async () => {
    state.store = memoryStore();
    await state.store.createRequest({ requestId: "r-1", sessionId: "ida", rootSessionId: "ida", resource: KEY, owner: { ...ALICE },
        requestedScope: RESOURCES[KEY].scope, targetBinding: identityTokenTargetBinding(RESOURCES[KEY]), action: "act", agent: "a", kind: "approval", expiresAt: Date.now() + 60_000 });
    const good = await mint();
    const wrongAud = await mint({ aud: "https://management.azure.com" });
    const cases = [
        { name: "unknown request", params: { requestId: "nope", action: "act", token: good },
            want: { status: 404, error: { code: "IDENTITY_TOKEN_REQUEST_NOT_FOUND", message: "No pending token request matches." } } },
        { name: "wrong action", params: { requestId: "r-1", action: "other", token: good },
            want: { status: 404, error: { code: "IDENTITY_TOKEN_REQUEST_NOT_FOUND", message: "No pending token request matches." } } },
        { name: "wrong audience", params: { requestId: "r-1", action: "act", token: wrongAud }, codes: /^IDENTITY_TOKEN_(INVALID|PROFILE_MISMATCH)$/,
            want: { status: 400, message: "The token was not accepted." } },
        { name: "upstream fault", fault: () => new Error(`pg: connection to db-7.internal failed for ${good}`), params: { requestId: "r-1", action: "act", token: good },
            want: { status: 500, error: { code: "INTERNAL_ERROR", message: "Internal server error" } } },
    ];
    for (const c of cases) {
        for (const [route, call] of [["v1", () => v1("submit", c.params, { token: c.params.token })],
            ["rpc", () => rpc("submitIdentityToken", c.params, { token: c.params.token })]]) {
            state.transportFault = c.fault ?? null;
            let r;
            try { r = await call(); } finally { state.transportFault = null; }
            assert.equal(r.status, c.want.status, `${c.name} ${route}`);
            assert.deepEqual(Object.keys(r.body).sort(), ["error", "ok"], `${c.name} ${route}: envelope`);
            assert.equal(r.body.ok, false, `${c.name} ${route}`);
            assert.deepEqual(Object.keys(r.body.error).sort(), ["code", "message"], `${c.name} ${route}: only code and message`);
            if (c.want.error) assert.deepEqual(r.body.error, c.want.error, `${c.name} ${route}`);
            else {
                assert.match(r.body.error.code, c.codes, `${c.name} ${route}`);
                assert.equal(r.body.error.message, c.want.message, `${c.name} ${route}`);
            }
            for (const needle of [c.params.token, "db-7.internal", "pg:", "aud", "scp"]) {
                assert.equal(r.text.includes(needle), false, `${c.name} ${route}: body forwards ${needle.slice(0, 8)}`);
            }
        }
    }
    assert.equal(state.store.handoffs.size, 0, "no case wrote a handoff");
});

test("P02b a selector or owner key on a token route gets the common refusal body on /api/v1 and /api/rpc; nothing is written", async () => {
    state.store = memoryStore();
    await state.store.createRequest({ requestId: "r-1", sessionId: "ida", rootSessionId: "ida", resource: KEY, owner: { ...ALICE },
        requestedScope: RESOURCES[KEY].scope, targetBinding: identityTokenTargetBinding(RESOURCES[KEY]), action: "act", agent: "a", kind: "approval", expiresAt: Date.now() + 60_000 });
    const token = await mint();
    const params = { requestId: "r-1", action: "act", token };
    for (const [extra, status, code] of [[{ identity: "default" }, 409, "IDENTITY_BINDING_IMMUTABLE"], [{ subject: "mallory" }, 400, "IDENTITY_SELECTOR_INVALID"]]) {
        const answers = [await v1("submit", { ...params, ...extra }, { token }), await rpc("submitIdentityToken", { ...params, ...extra }, { token })];
        for (const r of answers) {
            assert.equal(r.status, status, r.text);
            assert.deepEqual(Object.keys(r.body).sort(), ["code", "error", "fix", "ok"]);
            assert.equal(r.body.code, code);
            assert.equal(r.text.includes(token), false);
        }
        assert.deepEqual(answers[0].body, answers[1].body);
    }
    assert.equal(state.store.handoffs.size, 0);
    assert.equal((await v1("submit", params, { token })).status, 200, "the request is still pending: the same call without the extra key is accepted");
    assert.equal(state.store.handoffs.size, 1);
});

// ── end-to-end canary ───────────────────────────────────────────────────

test("P03 end-to-end canary through real HTTP, the broker and the tool: success and every failure path leave no token or data key in any sink", async () => {
    state.store = memoryStore();
    resetFixtureVault();
    fixtureVault.onDek = (dek) => deks.push(Buffer.from(dek));
    const tokens = [];
    const outcomes = {};

    // Success: the owner's tab submits the canary; the tool calls the resource with it.
    const canary = await mint();
    tokens.push(canary);
    const ok = await runTool((d) => v1("submit", { requestId: d.requestId, action: d.action, token: canary }, { token: canary }));
    outcomes.success = ok.result;
    assert.equal(ok.sent?.authorization, `Bearer ${canary}`, "positive control: the token reached the resource");
    assert.equal(ok.sent?.url, `https://${FIXTURE_RESOURCE_HOST}/me/profile`);
    assert.equal(ok.result.authenticatedUser?.providerDisplayName, "Alice Owner");
    assert.equal(state.store.tokens.size, 1, "positive control: the token store holds a sealed token");

    // Replay of an answered request is refused.
    const answered = JSON.parse(sinks.events.at(-1)).data;
    const replay = await v1("submit", { requestId: answered.requestId, action: answered.action, token: canary }, { token: canary });
    assert.equal(replay.status, 404);
    await v1("revoke", { resource: KEY });
    state.store.tokens.clear();

    // Failure paths, each ended by the owner's deny so the tool returns.
    const failures = {
        badAlgorithm: async () => new jose.SignJWT({ aud: API, tid: TENANT, oid: ALICE.subject }).setProtectedHeader({ alg: "HS256" }).sign(new Uint8Array(32)),
        wrongAudience: async () => mint({ aud: "https://management.azure.com" }),
        vaultFailure: async () => { fixtureVault.fail = true; return mint(); },
        internalError: async () => mint(),
    };
    for (const [name, make] of Object.entries(failures)) {
        const r = await runTool(async (d) => {
            const token = await make();
            tokens.push(token);
            state.transportFault = name === "internalError" ? () => new Error(`crash while reading ${token}`) : state.transportFault;
            try {
                const refused = await v1("submit", { requestId: d.requestId, action: d.action, token }, { token });
                assert.ok(refused.status >= 400, `${name}: refused`);
                outcomes[`${name}.http`] = refused.body.error.code;
            } finally {
                fixtureVault.fail = false;
                state.transportFault = null;
            }
            await v1("deny", { requestId: d.requestId, action: d.action });
        });
        outcomes[name] = r.result;
        assert.equal(r.sent, null, `${name}: nothing was sent to the resource`);
        assert.equal(r.result.resultType, "failure", `${name}: the tool failed`);
        assert.equal(r.result.error, "IDENTITY_TOKEN_APPROVAL_DENIED", `${name}: the code reaches the model`);
    }
    assert.equal(outcomes["vaultFailure.http"], "IDENTITY_TOKEN_KEY_PROVIDER_UNAVAILABLE");
    assert.equal(outcomes["internalError.http"], "INTERNAL_ERROR");

    // Timeout: nobody answers.
    const timeout = await runTool(async () => {}, { approvalTimeoutMs: 60 });
    assert.equal(timeout.result.error, "IDENTITY_TOKEN_APPROVAL_TIMEOUT");

    // Crash with a stack that carries a token, logged by a careless caller.
    const crash = new Error(`unhandled: Authorization: Bearer ${canary}`);
    console.error(crash);
    console.log(`w21-log-marker ${canary}`);

    // Let the redaction tail hold flush, then export the queued spans late.
    await new Promise((resolve) => setTimeout(resolve, 100));
    await tracer.forceFlush();
    sinks.dumps.push(state.store.dump());

    const needles = [...tokens, ...tokens.map((t) => t.split(".")[2]), ...deks.flatMap((d) => [d.toString("base64"), d.toString("base64url"), d.toString("hex")])];
    const corpus = {
        logs: sinks.logs.join(""),
        traces: sinks.exported.join("\n"),
        events: sinks.events.join("\n"),
        history: sinks.history.join("\n"),
        facts: [...sinks.facts.values()].join("\n"),
        artifacts: [...sinks.artifacts.values()].join("\n"),
        dumps: sinks.dumps.join("\n"),
        http: sinks.http.join("\n"),
    };
    // Positive controls: each sink saw data from this run.
    assert.ok(deks.length >= 2, "positive control: data keys were captured");
    assert.match(corpus.logs, /w21-log-marker/);
    assert.match(corpus.traces, /span-seen/);
    assert.match(corpus.events, /requestId/);
    assert.match(corpus.history, /Alice Owner/);
    assert.match(corpus.facts, /IDENTITY_TOKEN_APPROVAL_DENIED/);
    assert.match(corpus.artifacts, /IDENTITY_TOKEN_APPROVAL_TIMEOUT/);
    assert.match(corpus.dumps, /"envelope"/);
    assert.match(corpus.http, /IDENTITY_TOKEN_REQUEST_NOT_FOUND/);
    for (const [sink, text] of Object.entries(corpus)) {
        for (const needle of needles) assert.equal(text.includes(needle), false, `${sink} carries a secret (${needle.length} chars)`);
    }
});
