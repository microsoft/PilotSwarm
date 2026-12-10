/**
 * Remote runtime credential brokerage unit tests: the provider config sent to a remote runtime holds placeholders only, the worker's request handler enforces the
 * session's grant (its endpoints, query and model, for the one binding it serves, current up to the send), a credential goes out only as exactly its
 * placeholder's header value, a binding is used only for a target the worker has enabled, a remote client serves one session at a time, and a compute
 * target reference is exactly an opaque id. No network beyond a loopback server, no cloud services.
 *
 * Run: node --test test/unit/compute-runtime.test.mjs   (requires a prior build)
 */

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
    REMOTE_MODEL_REQUEST_MAX_BODY_BYTES,
    REMOTE_PROVIDER_AZURE_FIELDS,
    REMOTE_PROVIDER_FIELDS,
    RemoteRuntimeRequestHandler,
    checkModelRequest,
    containsWorkerPlaceholder,
    forwardedRemoteHeaders,
    injectSecrets,
    isDroppedRemoteHeader,
    redactProviderSecrets,
    remoteSessionGrant,
} from "../../dist/compute-runtime.js";
import { COMPUTE_KIND_PATTERN, ComputeRegistry, ComputeTargetError, parseSessionComputeTargetRef } from "../../dist/compute-target.js";
import { RemoteRuntimeError, assertRemoteRuntimeBinding, isRemoteRuntimeError } from "../../dist/remote-runtime.js";
import { RemoteRuntimeHost } from "../../dist/remote-runtime-host.js";
import { REMOTE_PROCESS_HOST, killProcessTree, taskProcessAlive } from "../../dist/process-tree.js";
import { ModelProviderRegistry, applyReasoningEffortToProviderConfig } from "../../dist/model-providers.js";
import { attachWorkloadIdentity } from "../../dist/wif-credentials.js";
import fs from "node:fs";

const REAL_KEY = "sk-real-key-value";
const REAL_HEADER = "real-header-value";
/** The session's model, as the worker resolved it for the turn: every model request body must name it. */
const MODEL = "m-session";
/** A chat request body for the session's model. */
const CHAT_BODY = JSON.stringify({ model: MODEL, messages: [] });

function provider(baseUrl = "https://models.example.test/v1") {
    return { type: "openai", baseUrl, apiKey: REAL_KEY, headers: { "x-api-token": REAL_HEADER } };
}

/** A compute target of the worker, as its configuration names it. */
function workerTarget(id, enabled = true) {
    return { id, kind: "provider-alpha", statePolicy: "store-owned", enabled, config: {} };
}

function context(sessionId = "s1") {
    return { requestId: "r1", sessionId, transport: "http", url: "", headers: {}, signal: new AbortController().signal };
}

test("redactProviderSecrets: the runtime sees placeholders, never the real credentials, and unknown provider fields are refused", async () => {
    const input = provider();
    const { provider: redacted, secrets } = redactProviderSecrets(input, "s1");
    const text = JSON.stringify(redacted);
    assert.ok(!text.includes(REAL_KEY));
    assert.ok(!text.includes(REAL_HEADER));
    assert.equal(input.apiKey, REAL_KEY, "input provider object is never mutated");
    assert.ok(containsWorkerPlaceholder(redacted.apiKey));
    assert.ok(containsWorkerPlaceholder(redacted.headers["x-api-token"]));
    assert.equal(secrets.size, 2);
    assert.equal(await secrets.get(redacted.apiKey).resolve(), REAL_KEY);
    const again = redactProviderSecrets(provider(), "s1").provider;
    assert.notEqual(again.apiKey, redacted.apiKey, "each call gets fresh placeholders");

    // Allowlist enforcement: unknown fields that might carry credentials are refused.
    assert.throws(
        () => redactProviderSecrets({ ...provider(), clientSecret: "top-secret" }, "s1"),
        (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_REFUSED",
    );
    assert.throws(
        () => redactProviderSecrets({ ...provider(), azure: { apiVersion: "2024-06-01", secretKey: "bad" } }, "s1"),
        (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_REFUSED",
    );
});

test("redactProviderSecrets: an allowed field with a value of the wrong type is refused, not forwarded", () => {
    const refused = (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_REFUSED";
    assert.throws(() => redactProviderSecrets({ ...provider(), type: { toString: () => "custom" } }, "s1"), (err) => refused(err) && /type must be a string/.test(err.message));
    assert.throws(() => redactProviderSecrets({ ...provider(), baseUrl: new URL("https://models.example.test/v1") }, "s1"), (err) => refused(err) && /baseUrl must be a string/.test(err.message));
    assert.throws(() => redactProviderSecrets({ ...provider(), wireApi: ["responses"] }, "s1"), (err) => refused(err) && /wireApi must be a string/.test(err.message));
    assert.throws(() => redactProviderSecrets({ ...provider(), azure: { apiVersion: 2025 } }, "s1"), (err) => refused(err) && /azure apiVersion must be a string/.test(err.message));
    const { provider: redacted } = redactProviderSecrets({ ...provider(), wireApi: "responses", azure: { apiVersion: "2025-01-01" } }, "s1");
    assert.equal(redacted.wireApi, "responses");
    assert.deepEqual(redacted.azure, { apiVersion: "2025-01-01" });
});

test("redactProviderSecrets: a bearer token provider answers with a placeholder; the real token stays on the worker", async () => {
    let calls = 0;
    const { provider: redacted, secrets } = redactProviderSecrets({ type: "openai", baseUrl: "https://m.example.test/v1", bearerTokenProvider: async () => `real-${++calls}` }, "s1");
    const placeholder = await redacted.bearerTokenProvider();
    assert.ok(containsWorkerPlaceholder(placeholder));
    assert.equal(await secrets.get(placeholder).resolve(), "real-1");
    assert.equal(await secrets.get(placeholder).resolve(), "real-2", "a fresh real token per request");
});

test("remoteSessionGrant: https only, plain http only for loopback, never a URL with credentials, query strings or fragments", () => {
    const secrets = new Map();
    const grant = remoteSessionGrant("https://models.example.test/v1/", secrets);
    assert.equal(grant.origin, "https://models.example.test");
    assert.equal(grant.pathPrefix, "/v1/");
    assert.equal(remoteSessionGrant("http://models.example.test/v1", secrets), null);
    assert.equal(remoteSessionGrant("http://localhost:8080/v1", secrets)?.origin, "http://localhost:8080");
    assert.equal(remoteSessionGrant("http://127.0.0.1:8080/v1", secrets)?.origin, "http://127.0.0.1:8080");
    assert.equal(remoteSessionGrant("http://[::1]:8080/v1", secrets)?.origin, "http://[::1]:8080");
    assert.equal(remoteSessionGrant("http://127.4.5.6/v1", secrets)?.origin, "http://127.4.5.6");
    // A name below localhost is not loopback: it may resolve anywhere.
    assert.equal(remoteSessionGrant("http://foo.localhost:8080/v1", secrets), null);
    assert.equal(remoteSessionGrant("http://localhost.example.test/v1", secrets), null);
    assert.equal(remoteSessionGrant("https://user:pw@models.example.test/v1", secrets), null);
    assert.equal(remoteSessionGrant("https://models.example.test/v1?api-key=secret", secrets), null);
    assert.equal(remoteSessionGrant("https://models.example.test/v1#frag", secrets), null);
    assert.equal(remoteSessionGrant("ftp://models.example.test/v1", secrets), null);
    assert.equal(remoteSessionGrant("not a url", secrets), null);
    assert.equal(remoteSessionGrant(undefined, secrets), null);
});

test("checkModelRequest: refuses another origin, a path outside the prefix, dot or encoded traversal, credentials in the URL and other methods", () => {
    const grant = remoteSessionGrant("https://models.example.test/v1", new Map());
    const post = (url, init = {}) => new Request(url, { method: "POST", body: "{}", ...init });
    assert.doesNotThrow(() => checkModelRequest(post("https://models.example.test/v1/chat/completions"), grant));
    assert.doesNotThrow(() => checkModelRequest(new Request("https://models.example.test/v1/models", { method: "GET" }), grant));
    assert.throws(() => checkModelRequest(post("https://other.example.test/v1/chat/completions"), grant), /refusing a model request to/);
    assert.throws(() => checkModelRequest(post("https://models.example.test/v2/chat/completions"), grant), /outside this session's model provider path/);
    assert.throws(() => checkModelRequest(post("https://models.example.test/v1/../v2/x"), grant), /outside this session's model provider path|refusing/);
    assert.throws(() => checkModelRequest(post("https://models.example.test/v1/%2e%2e/v2/x"), grant), /outside this session's model provider path|refusing/);
    assert.throws(() => checkModelRequest(post("https://models.example.test/v1/foo%2fbar"), grant), /outside this session's model provider path|refusing/);
    assert.throws(() => checkModelRequest(post("https://models.example.test:8443/v1/x"), grant), /refusing a model request to/);
    assert.throws(() => checkModelRequest(new Request("https://models.example.test/v1/x", { method: "DELETE" }), grant), /method DELETE/);
});

test("checkModelRequest: only the model endpoints under the grant's path, by method, optionally after v1/", () => {
    const allowed = (grant, method, path) => assert.doesNotThrow(() => checkModelRequest(request(grant, method, path), grant), `${method} ${path}`);
    const refused = (grant, method, path, pattern) => assert.throws(() => checkModelRequest(request(grant, method, path), grant), pattern, `${method} ${path}`);
    const request = (grant, method, path) => new Request(`${grant.origin}${path}`, { method, ...(method === "GET" || method === "HEAD" ? {} : { body: "{}" }) });
    const notEndpoint = /not a model endpoint a remote runtime may call/;

    const versioned = remoteSessionGrant("https://models.example.test/v1", new Map());
    for (const path of ["/v1/chat/completions", "/v1/responses", "/v1/messages", "/v1/messages/count_tokens", "/v1/chat/completions/"]) allowed(versioned, "POST", path);
    allowed(versioned, "GET", "/v1/models");
    // Stored completions and responses, files, batches, the base path itself and another version under it are not model turns.
    refused(versioned, "GET", "/v1/chat/completions", notEndpoint);
    refused(versioned, "GET", "/v1/responses/resp_1", notEndpoint);
    refused(versioned, "POST", "/v1/responses/resp_1/cancel", notEndpoint);
    refused(versioned, "GET", "/v1/files", notEndpoint);
    refused(versioned, "POST", "/v1/files", notEndpoint);
    refused(versioned, "POST", "/v1/batches", notEndpoint);
    refused(versioned, "POST", "/v1/models", notEndpoint);
    refused(versioned, "POST", "/v1", notEndpoint);
    refused(versioned, "POST", "/v1/v2/chat/completions", notEndpoint);
    refused(versioned, "POST", "/v1/%63hat/completions", notEndpoint);
    for (const method of ["PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) refused(versioned, method, "/v1/chat/completions", new RegExp(`method ${method}`));

    // A base URL with no version path: the provider's client may add v1/.
    const bare = remoteSessionGrant("https://models.example.test", new Map());
    for (const path of ["/v1/messages", "/messages", "/v1/messages/count_tokens", "/v1/chat/completions", "/responses"]) allowed(bare, "POST", path);
    allowed(bare, "GET", "/v1/models");
    allowed(bare, "GET", "/models");
    refused(bare, "POST", "/v1/files", notEndpoint);
    refused(bare, "GET", "/v1/organization/usage", notEndpoint);
    refused(bare, "POST", "/v2/messages", notEndpoint);

    // A deployment's base URL: its own endpoints only, with the API version its provider config names.
    const deployment = remoteSessionGrant("https://models.example.test/openai/deployments/m1", new Map(), { apiVersion: "2025-01-01" });
    allowed(deployment, "POST", "/openai/deployments/m1/chat/completions?api-version=2025-01-01");
    refused(deployment, "POST", "/openai/deployments/m2/chat/completions?api-version=2025-01-01", /outside this session's model provider path/);
});

test("checkModelRequest: a request carries exactly the query its provider takes: none, or the api-version its config names", () => {
    const request = (grant, path, method = "POST") => new Request(`${grant.origin}${path}`, { method, ...(method === "GET" ? {} : { body: "{}" }) });
    const allowed = (grant, path, method) => assert.doesNotThrow(() => checkModelRequest(request(grant, path, method), grant), path);
    const refused = (grant, path, method) => assert.throws(() => checkModelRequest(request(grant, path, method), grant),
        /its query is not exactly the one this session's model provider takes/, path);

    // No API version: no query at all, not even an empty parameter or one the gateway may read as its own.
    const plain = remoteSessionGrant("https://models.example.test/v1", new Map());
    assert.equal(plain.query, "");
    allowed(plain, "/v1/chat/completions");
    allowed(plain, "/v1/chat/completions?");
    for (const query of ["?api-version=2025-01-01", "?api-key=k", "?deployment=other", "?a", "?=x", "?stream=true"]) refused(plain, `/v1/chat/completions${query}`);
    refused(plain, "/v1/models?limit=1000", "GET");

    // An API version: exactly that parameter with that value, once, on every model endpoint.
    const versioned = remoteSessionGrant("https://models.example.test/deployments/m1", new Map(), { apiVersion: "2025-01-01" });
    allowed(versioned, "/deployments/m1/chat/completions?api-version=2025-01-01");
    allowed(versioned, "/deployments/m1/models?api-version=2025-01-01", "GET");
    for (const query of ["", "?api-version=2024-10-21", "?api-version=2025-01-01&api-key=k", "?api-key=k&api-version=2025-01-01",
        "?api-version=2025-01-01&api-version=2025-01-01", "?api-version=2025-01-01;api-key=k", "?API-VERSION=2025-01-01", "?api-version=2025-01-01%00"]) {
        refused(versioned, `/deployments/m1/chat/completions${query}`);
    }
});

test("checkModelRequest: refuses double encoding and any encoded dot, slash or backslash, before or after decoding", () => {
    const grant = remoteSessionGrant("https://models.example.test/v1", new Map());
    const post = (path) => new Request(`https://models.example.test${path}`, { method: "POST", body: "{}" });
    const outside = /outside this session's model provider path/;
    for (const path of [
        "/v1/%252e%252e/v2/chat/completions",
        "/v1/chat%252fcompletions",
        "/v1/chat%255ccompletions",
        "/v1/%25/chat/completions",
        "/v1/%2E%2E/v2/chat/completions",
        "/v1/chat%2Fcompletions",
        "/v1/chat%5Ccompletions",
        "/v1/%e0%a4%a/chat/completions",
    ]) {
        assert.throws(() => checkModelRequest(post(path), grant), outside, path);
    }
});

test("forwardedRemoteHeaders: only the allowed headers and the grant's credential and provider-config headers go on; routing headers never do", () => {
    for (const name of ["host", "Forwarded", "X-Forwarded-For", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "x-original-url",
        "X-Original-Host", "x-rewrite-url", "x-http-method-override", "via", "connection", "keep-alive", "te", "trailer", "upgrade",
        "proxy-authorization", "Proxy-Connection", "cookie"]) {
        assert.equal(isDroppedRemoteHeader(name), true, name);
    }
    // Not routing headers: a provider config may define one.
    for (const name of ["authorization", "content-type", "x-api-key", "api-key", "x-route", "x-forwardedfor", "proxyish"]) {
        assert.equal(isDroppedRemoteHeader(name), false, name);
    }
    const { provider: redacted, secrets } = redactProviderSecrets({ ...provider(), headers: { "x-route": "r1" } }, "s1");
    const allowed = {
        "content-type": "application/json", accept: "application/json", "user-agent": "client/1.0", "x-request-id": "r1",
        "anthropic-version": "2023-06-01", "x-stainless-os": "Linux", "x-stainless-retry-count": "0",
    };
    const pinned = { authorization: `Bearer ${redacted.apiKey}`, "x-route": redacted.headers["x-route"] };
    const out = forwardedRemoteHeaders(new Headers({
        ...allowed,
        ...pinned,
        // Dropped whatever they hold, a worker placeholder too.
        "x-forwarded-host": `other.example.test ${redacted.apiKey}`, via: "1.1 remote", cookie: redacted.apiKey, host: redacted.headers["x-route"],
        "x-route-model": "m-expensive", "x-model-deployment": "other", organization: "org-other", project: "proj-other", "x-initiator": "agent", "anthropic-beta": "feature-1",
        "x-forwardedfor": "10.0.0.1", proxyish: "1", "content-length": "2", "x-echo": redacted.apiKey,
    }), secrets);
    assert.deepEqual(Object.fromEntries(out), { ...allowed, ...pinned });
    // A credential header of no credential the grant holds is dropped like any other.
    const noKey = redactProviderSecrets({ type: "openai", baseUrl: "https://models.example.test/v1" }, "s1").secrets;
    assert.deepEqual(Object.fromEntries(forwardedRemoteHeaders(new Headers({ authorization: "Bearer sk-runtime", "x-api-key": "k", accept: "*/*" }), noKey)),
        { accept: "*/*" });
});

test("redactProviderSecrets: a provider config that defines a routing, connection or cookie header is refused", () => {
    for (const name of ["host", "Forwarded", "X-Forwarded-Host", "x-forwarded-for", "x-real-ip", "X-Original-URL", "x-http-method-override", "via",
        "connection", "upgrade", "proxy-authorization", "Cookie"]) {
        assert.throws(() => redactProviderSecrets({ ...provider(), headers: { [name]: "value" } }, "s1"),
            (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_REFUSED" && /routing, connection or cookie header/.test(err.message), name);
        assert.throws(() => redactProviderSecrets({ ...provider(), headers: { [name]: "" } }, "s1"), /routing, connection or cookie header/, `${name} empty`);
    }
    const { provider: redacted } = redactProviderSecrets({ ...provider(), headers: { "x-route": "r1", "api-key": "k" } }, "s1");
    assert.deepEqual(Object.keys(redacted.headers), ["x-route", "api-key"]);
});

test("injectSecrets: swaps placeholders strictly in permitted headers and refuses relocated or unknown placeholders", async () => {
    const { provider: redacted, secrets } = redactProviderSecrets(provider(), "s1");
    const request = new Request("https://models.example.test/v1/x", {
        method: "POST",
        body: "{}",
        headers: { authorization: `Bearer ${redacted.apiKey}`, "x-api-token": redacted.headers["x-api-token"] },
    });
    const out = await injectSecrets(request, secrets);
    assert.equal(out.headers.get("authorization"), `Bearer ${REAL_KEY}`);
    assert.equal(out.headers.get("x-api-token"), REAL_HEADER);

    // Relocating a placeholder to an unauthorized header (e.g. user-agent or x-echo) is refused.
    const relocatedApiKey = new Request("https://models.example.test/v1/x", {
        method: "POST",
        body: "{}",
        headers: { "user-agent": `probe ${redacted.apiKey}` },
    });
    await assert.rejects(injectSecrets(relocatedApiKey, secrets), /not allowed in header/);

    const relocatedCustom = new Request("https://models.example.test/v1/x", {
        method: "POST",
        body: "{}",
        headers: { "x-echo": redacted.headers["x-api-token"] },
    });
    await assert.rejects(injectSecrets(relocatedCustom, secrets), /not allowed in header/);

    const foreign = new Request("https://models.example.test/v1/x", { method: "POST", body: "{}", headers: { authorization: "Bearer pilotswarm-worker-secret-apiKey-other-0000" } });
    await assert.rejects(injectSecrets(foreign, secrets), /credential placeholder this worker cannot resolve/);
    const plain = new Request("https://models.example.test/v1/x", { headers: { accept: "application/json" } });
    assert.equal(await injectSecrets(plain, secrets), plain, "a request with no placeholder passes through untouched");
});

test("injectSecrets: a header holds exactly its placeholder, or exactly Bearer and the placeholder in authorization; any other text is refused", async () => {
    const { provider: redacted, secrets } = redactProviderSecrets(provider(), "s1");
    const key = redacted.apiKey;
    const custom = redacted.headers["x-api-token"];
    const inject = (headers) => injectSecrets(new Request("https://models.example.test/v1/x", { method: "POST", body: "{}", headers }), secrets);
    const exact = /must hold exactly its credential placeholder/;

    for (const [headers, expected] of [
        [{ authorization: `Bearer ${key}` }, { authorization: `Bearer ${REAL_KEY}` }],
        [{ authorization: key }, { authorization: REAL_KEY }],
        [{ "api-key": key }, { "api-key": REAL_KEY }],
        [{ "x-api-key": key }, { "x-api-key": REAL_KEY }],
        [{ "x-api-token": custom }, { "x-api-token": REAL_HEADER }],
    ]) {
        const out = await inject(headers);
        for (const [name, value] of Object.entries(expected)) assert.equal(out.headers.get(name), value, name);
    }
    for (const headers of [
        { authorization: `Basic ${key}` },
        { authorization: `bearer ${key}` },
        { authorization: `Bearer ${key} extra` },
        { authorization: `Bearer ${key}, Bearer ${key}` },
        { authorization: `Bearer  ${key}` },
        { authorization: `${key}${key}` },
        { "api-key": `Bearer ${key}` },
        { "api-key": `${key};route=other` },
        { "x-api-key": `x${key}` },
        { "x-api-token": `${custom} more` },
        { "x-api-token": `prefix=${custom}` },
    ]) {
        await assert.rejects(inject(headers), exact, JSON.stringify(headers));
    }
    // A known placeholder in a header it is not pinned to is refused as such, whatever text surrounds it.
    await assert.rejects(inject({ "x-api-token": key }), /not allowed in header/);
    await assert.rejects(inject({ authorization: `Bearer ${custom}` }), /not allowed in header/);
    // A header a credential or provider-config value is pinned to holds its placeholder, never a value the runtime chose.
    const own = /must hold exactly its credential placeholder, not a value of its own/;
    for (const headers of [{ "x-api-token": "runtime-value" }, { "x-api-token": "" }, { authorization: "Bearer sk-runtime" },
        { authorization: `Bearer ${key}`, "api-key": "sk-runtime" }, { "x-api-key": "sk-runtime" }]) {
        await assert.rejects(inject(headers), own, JSON.stringify(headers));
    }
});

test("RemoteRuntimeRequestHandler: serves the one session it was made for, refuses a request naming another, a missing grant and WebSocket", async () => {
    const invalid = (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_INVALID";
    assert.throws(() => new RemoteRuntimeRequestHandler(undefined, () => undefined), invalid);
    assert.throws(() => new RemoteRuntimeRequestHandler("", () => undefined), invalid);
    assert.throws(() => new RemoteRuntimeHost().requestHandler("", undefined), invalid);

    const { secrets } = redactProviderSecrets(provider(), "s1");
    const grant = remoteSessionGrant("https://models.example.test/v1", secrets);
    const asked = [];
    const scopedHandler = new RemoteRuntimeRequestHandler("s1", (sid) => { asked.push(sid); return sid === "s1" ? grant : undefined; });
    const request = new Request("https://models.example.test/v1/chat/completions", { method: "POST", body: "{}" });
    await assert.rejects(scopedHandler.sendRequest(request, context("s2")), /does not match this runtime's bound session/);
    assert.deepEqual(asked, [], "a request naming another session never reaches a grant");
    // A request that names no session is the bound session's: it reaches its grant (and is refused here for another origin, so nothing is sent).
    const elsewhere = new Request("https://elsewhere.example.test/v1/chat/completions", { method: "POST", body: "{}" });
    await assert.rejects(scopedHandler.sendRequest(elsewhere, { ...context(), sessionId: undefined }), /refusing a model request to/);
    assert.deepEqual(asked, ["s1"]);

    const emptyHandler = new RemoteRuntimeRequestHandler("nobody", () => undefined);
    await assert.rejects(emptyHandler.sendRequest(request, context("nobody")), /holds no model grant/);
    await assert.rejects(emptyHandler.openWebSocket(context()), /WebSocket/);
});

test("RemoteRuntimeRequestHandler: a request whose grant ends while its token is fetched is refused and nothing is sent", async (t) => {
    const hits = [];
    const server = http.createServer((req, res) => {
        hits.push(req.url);
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}/v1`;
    const host = new RemoteRuntimeHost();
    const client = { createSession() {}, resumeSession() {} };
    // Each token fetch waits until the test lets it answer.
    const fetches = [];
    const tokenProvider = () => new Promise((resolve) => fetches.push(resolve));
    // A turn: its handler, made before its binding, then its binding and grant.
    const open = () => {
        const handler = host.requestHandler("s1", undefined);
        const token = host.bind("s1", { client }, { targetId: "t1", resume: false });
        const { provider: redacted } = host.grantModel("s1", token, { provider: { type: "openai", baseUrl: base, bearerTokenProvider: tokenProvider } }, MODEL);
        return { handler, token, redacted };
    };
    const send = async ({ handler, redacted }) => handler.sendRequest(new Request(`${base}/chat/completions`, {
        method: "POST", body: CHAT_BODY, headers: { authorization: `Bearer ${await redacted.bearerTokenProvider()}`, "content-type": "application/json" },
    }), context("s1"));
    const fetchStarted = async (count) => { while (fetches.length < count) await new Promise((resolve) => setImmediate(resolve)); };

    // Released while the token is fetched.
    const first = open();
    const released = send(first);
    await fetchStarted(1);
    assert.equal(host.detach("s1", first.token), true);
    fetches[0]("real-token-1");
    await assert.rejects(released, /model grant ended before the request was sent/);

    // Released and bound again for the next turn, with a grant of its own, while the token is fetched.
    const second = open();
    const replaced = send(second);
    await fetchStarted(2);
    host.detach("s1", second.token);
    const third = open();
    fetches[1]("real-token-2");
    await assert.rejects(replaced, /model grant ended before the request was sent/);
    assert.deepEqual(hits, [], "nothing reached the model provider");

    // The current grant still sends.
    const sent = send(third);
    await fetchStarted(3);
    fetches[2]("real-token-3");
    assert.equal((await sent).status, 200);
    assert.deepEqual(hits, ["/v1/chat/completions"]);

    // Revoked (its turn ended) while the token is fetched, its grant still current: nothing is sent.
    host.detach("s1", third.token);
    const fourth = open();
    const revoked = send(fourth);
    await fetchStarted(4);
    fourth.handler.revoke();
    fetches[3]("real-token-4");
    await assert.rejects(revoked, /model grant ended before the request was sent/);
    assert.deepEqual(hits, ["/v1/chat/completions"]);
});

test("RemoteRuntimeRequestHandler: a handler serves the binding whose grant it first used; a later turn's grant is refused, credentials or not", async (t) => {
    const hits = [];
    const server = http.createServer((req, res) => {
        hits.push(req.url);
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}/v1`;
    const host = new RemoteRuntimeHost();
    const client = { createSession() {}, resumeSession() {} };
    // A model provider on the worker's own host that needs no credential: the grant alone admits a request.
    const grant = (token) => host.grantModel("s1", token, { provider: { type: "openai", baseUrl: base } }, MODEL);
    const listModels = (handler) => handler.sendRequest(new Request(`${base}/models`), context("s1"));

    const firstHandler = host.requestHandler("s1", undefined);
    const first = host.bind("s1", { client }, { targetId: "t1", resume: false });
    grant(first);
    assert.equal((await listModels(firstHandler)).status, 200);
    // The same binding granted again, as an open retried on it is, is still the handler's.
    host.dropGrant("s1", first);
    grant(first);
    assert.equal((await listModels(firstHandler)).status, 200);
    assert.equal(hits.length, 2);

    // The next turn: the first turn's handler is refused its grant, and nothing is sent.
    host.detach("s1", first);
    const secondHandler = host.requestHandler("s1", undefined);
    const second = host.bind("s1", { client }, { targetId: "t1", resume: false });
    grant(second);
    await assert.rejects(listModels(firstHandler), /bound for an earlier turn of this session/);
    assert.equal(hits.length, 2, "an earlier turn's handler sends nothing on a later turn's grant");
    assert.equal((await listModels(secondHandler)).status, 200);
    assert.equal(hits.length, 3);
});

test("RemoteRuntimeRequestHandler: a binding released while the request body is read sends nothing", async (t) => {
    const hits = [];
    const server = http.createServer((req, res) => {
        hits.push(req.url);
        req.resume();
        req.on("end", () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{}");
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}/v1`;
    const host = new RemoteRuntimeHost();
    const client = { createSession() {}, resumeSession() {} };
    /** A chat request whose body arrives only when the test lets it: the handler reads it (tool-catalog adaptation) after the grant checks. */
    const slowRequest = (apiKey) => {
        let pulled;
        let finish;
        const bodyRequested = new Promise((resolve) => { pulled = resolve; });
        const gate = new Promise((resolve) => { finish = resolve; });
        const body = new ReadableStream({
            async pull(controller) {
                pulled();
                await gate;
                controller.enqueue(new TextEncoder().encode(CHAT_BODY));
                controller.close();
            },
        }, { highWaterMark: 0 });
        const request = new Request(`${base}/chat/completions`, {
            method: "POST", body, duplex: "half", headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        });
        return { request, bodyRequested, finish };
    };
    const turn = () => {
        const handler = host.requestHandler("s1", undefined);
        const token = host.bind("s1", { client }, { targetId: "t1", resume: false });
        const { provider: redacted } = host.grantModel("s1", token, { provider: { type: "openai", baseUrl: base, apiKey: REAL_KEY } }, MODEL);
        return { handler, token, apiKey: redacted.apiKey };
    };

    // Released while the body is read: every check before it passed, and nothing is sent.
    const first = turn();
    const slow = slowRequest(first.apiKey);
    const sending = first.handler.sendRequest(slow.request, context("s1"));
    await slow.bodyRequested;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(host.detach("s1", first.token), true);
    slow.finish();
    await assert.rejects(sending, /model grant ended before the request was sent/);
    assert.deepEqual(hits, [], "nothing reached the model provider");

    // Not released: the same slow request is sent.
    const second = turn();
    const kept = slowRequest(second.apiKey);
    const sent = second.handler.sendRequest(kept.request, context("s1"));
    await kept.bodyRequested;
    kept.finish();
    assert.equal((await sent).status, 200);
    assert.deepEqual(hits, ["/v1/chat/completions"]);
});

test("RemoteRuntimeRequestHandler: a request the tool-catalog adaptation groups is sent only on a current grant, and for the session's model", async (t) => {
    const received = [];
    const server = http.createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
            received.push({ url: req.url, body: JSON.parse(body) });
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{}");
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}/v1`;
    const host = new RemoteRuntimeHost();
    const client = { createSession() {}, resumeSession() {} };
    const tool = (name) => ({ type: "function", function: { name, description: name, parameters: { type: "object", properties: {} } } });
    const body = JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }], tools: [tool("a"), tool("b"), tool("c")] });
    /** A turn whose handler groups the tools past one declaration. `onPolicy` runs when the adaptation asks for the policy, after it read the body again. */
    const turn = (onPolicy) => {
        const asked = [];
        const handler = host.requestHandler("s1", (_request, _context, model) => {
            asked.push(model);
            onPolicy?.();
            return { maxDeclarations: 1, overflowStrategy: "typed-dispatch" };
        });
        const token = host.bind("s1", { client }, { targetId: "t1", resume: false });
        const { provider: redacted } = host.grantModel("s1", token, { provider: { type: "openai", baseUrl: base, apiKey: REAL_KEY } }, MODEL);
        const send = () => handler.sendRequest(new Request(`${base}/chat/completions`, {
            method: "POST", body, headers: { authorization: `Bearer ${redacted.apiKey}`, "content-type": "application/json" },
        }), context("s1"));
        return { token, asked, send };
    };

    // Released during the adaptation: nothing is sent.
    const released = turn(() => assert.equal(host.detach("s1", released.token), true));
    await assert.rejects(released.send(), /model grant ended before the request was sent/);
    assert.deepEqual(released.asked, [MODEL], "the adaptation ran");
    assert.deepEqual(received, [], "nothing reached the model provider");

    // Not released: the provider gets the grouped body, for the session's model.
    const kept = turn();
    assert.equal((await kept.send()).status, 200);
    assert.deepEqual(kept.asked, [MODEL]);
    assert.equal(received.length, 1);
    assert.equal(received[0].body.model, MODEL);
    assert.deepEqual(received[0].body.tools.map((declared) => declared.function.name), ["pilotswarm_tool_dispatch"], "the tools went out grouped");
});

test("RemoteRuntimeRequestHandler: a request is for the session's model; another model, none, or a body that is not JSON sends nothing", async (t) => {
    const received = [];
    const server = http.createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
            received.push({ url: req.url, body });
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{}");
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}/v1`;
    const host = new RemoteRuntimeHost();
    const handler = host.requestHandler("s1", undefined);
    const token = host.bind("s1", { client: { createSession() {}, resumeSession() {} } }, { targetId: "t1", resume: false });
    const { provider: redacted } = host.grantModel("s1", token, { provider: { type: "openai", baseUrl: base, apiKey: REAL_KEY } }, MODEL);
    const send = (path, body, contentType = "application/json") => handler.sendRequest(new Request(`${base}${path}`, {
        method: "POST", body, headers: { authorization: `Bearer ${redacted.apiKey}`, "content-type": contentType },
    }), context("s1"));

    // The session's model: sent, with its body intact after the check read it.
    const body = JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }], stream: false });
    assert.equal((await send("/chat/completions", body)).status, 200);
    assert.deepEqual(received, [{ url: "/v1/chat/completions", body }]);

    // Another model, on every endpoint that takes a body.
    for (const path of ["/chat/completions", "/responses", "/messages", "/messages/count_tokens"]) {
        await assert.rejects(send(path, JSON.stringify({ model: "m-expensive", input: "hi" })), /names another model than this session's \(m-session\)/, path);
    }
    // The model compared exactly: no case folding, trimming, prefix or suffix.
    for (const model of ["M-SESSION", ` ${MODEL}`, `${MODEL}:fast`, `other/${MODEL}`]) {
        await assert.rejects(send("/chat/completions", JSON.stringify({ model, messages: [] })), /names another model/, model);
    }
    // No model, a model that is not a string, and a body that is not a JSON object, whatever its content type says.
    for (const [refused, contentType] of [
        [JSON.stringify({ messages: [] }), "application/json"],
        [JSON.stringify({ model: [MODEL] }), "application/json"],
        [JSON.stringify({ model: null }), "application/json"],
        [JSON.stringify([{ model: MODEL }]), "application/json"],
        ["not json", "text/plain"],
        ["", "application/json"],
        [`model=${MODEL}`, "application/x-www-form-urlencoded"],
    ]) {
        await assert.rejects(send("/chat/completions", refused, contentType), /its body names no model/, refused);
    }
    assert.equal(received.length, 1, "nothing but a request for the session's model reached the model provider");

    // The model list takes no body.
    const models = await handler.sendRequest(new Request(`${base}/models`, { headers: { authorization: `Bearer ${redacted.apiKey}` } }), context("s1"));
    assert.equal(models.status, 200);
    assert.equal(received.length, 2);

    // A grant made without a model admits no request with a body.
    const unpinned = new RemoteRuntimeRequestHandler("s2", () => remoteSessionGrant(base, new Map()));
    await assert.rejects(unpinned.sendRequest(new Request(`${base}/chat/completions`, { method: "POST", body: CHAT_BODY }), context("s2")),
        /names another model than this session's \(none granted\)/);
    assert.equal(received.length, 2);
});

test("RemoteRuntimeRequestHandler: the model provider receives the body and query that were checked, not the runtime's text of them", async (t) => {
    const received = [];
    const server = http.createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
            received.push({ url: req.url, body, length: req.headers["content-length"] });
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{}");
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}/v1`;
    const { provider: redacted, secrets } = redactProviderSecrets({ type: "openai", baseUrl: base, apiKey: REAL_KEY }, "s1");
    const grant = remoteSessionGrant(base, secrets, { apiVersion: "2025-01-01", model: MODEL });
    const handler = new RemoteRuntimeRequestHandler("s1", () => grant);
    const send = (path, body) => handler.sendRequest(new Request(`${base}${path}`, {
        method: "POST", body, headers: { authorization: `Bearer ${redacted.apiKey}`, "content-type": "application/json" },
    }), context("s1"));

    // The model named twice, the session's last: the check reads the last one, and the provider gets only that one.
    const twice = `{"model":"m-expensive","messages":[],"model":"${MODEL}"}`;
    assert.equal((await send("/chat/completions?api-version=2025-01-01", twice)).status, 200);
    assert.equal(received.length, 1);
    assert.ok(!received[0].body.includes("m-expensive"), received[0].body);
    assert.deepEqual(JSON.parse(received[0].body), { model: MODEL, messages: [] });
    assert.equal(Number(received[0].length), Buffer.byteLength(received[0].body), "the length sent is the sent body's");

    // The query goes out as the grant has it, however the runtime encoded it.
    for (const query of ["?api%2Dversion=2025-01-01", "?api-version=2025%2D01%2D01", "?api-version=2025-01-01&", "?&api-version=2025-01-01"]) {
        assert.equal((await send(`/chat/completions${query}`, CHAT_BODY)).status, 200, query);
    }
    assert.deepEqual(received.slice(1).map(({ url }) => url), Array(4).fill("/v1/chat/completions?api-version=2025-01-01"));
});

test("RemoteRuntimeRequestHandler: a body larger than the cap is refused while it is read, and nothing is sent", async (t) => {
    const received = [];
    const server = http.createServer((req, res) => {
        let size = 0;
        req.on("data", (chunk) => { size += chunk.length; });
        req.on("end", () => {
            received.push(size);
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{}");
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}/v1`;
    const { provider: redacted, secrets } = redactProviderSecrets({ type: "openai", baseUrl: base, apiKey: REAL_KEY }, "s1");
    const grant = remoteSessionGrant(base, secrets, { model: MODEL });
    const handler = new RemoteRuntimeRequestHandler("s1", () => grant);
    /** A chat body for the session's model whose message text has `fill` bytes, in chunks of at most 1 MiB. */
    const chatBody = (fill) => {
        const encoder = new TextEncoder();
        const mib = new Uint8Array(1024 * 1024).fill(0x78);
        const parts = [encoder.encode(`{"model":"${MODEL}","messages":[{"role":"user","content":"`)];
        for (let left = fill; left > 0; left -= mib.byteLength) parts.push(left >= mib.byteLength ? mib : mib.subarray(0, left));
        parts.push(encoder.encode('"}]}'));
        return parts;
    };
    const size = (parts) => parts.reduce((total, part) => total + part.byteLength, 0);
    /** Send the chunks as a streamed body; `read.count` is how many chunks the handler took. */
    const send = (parts) => {
        const read = { count: 0 };
        const body = new ReadableStream({
            pull(controller) {
                if (read.count === parts.length) return controller.close();
                controller.enqueue(parts[read.count++]);
            },
        });
        const sent = handler.sendRequest(new Request(`${base}/chat/completions`, {
            method: "POST", body, duplex: "half", headers: { authorization: `Bearer ${redacted.apiKey}`, "content-type": "application/json" },
        }), context("s1"));
        return { read, sent };
    };

    // Over the cap: refused once the read passes it, before the rest is read, and nothing reaches the model provider.
    const tooLarge = chatBody(REMOTE_MODEL_REQUEST_MAX_BODY_BYTES + 16 * 1024 * 1024);
    const over = send(tooLarge);
    await assert.rejects(over.sent, /its body is larger than/);
    assert.ok(over.read.count < tooLarge.length - 8, `read ${over.read.count} of ${tooLarge.length} chunks`);
    assert.deepEqual(received, []);

    // At the cap exactly: sent.
    const atCap = chatBody(REMOTE_MODEL_REQUEST_MAX_BODY_BYTES - size(chatBody(0)));
    assert.equal(size(atCap), REMOTE_MODEL_REQUEST_MAX_BODY_BYTES);
    assert.equal((await send(atCap).sent).status, 200);
    assert.deepEqual(received, [REMOTE_MODEL_REQUEST_MAX_BODY_BYTES]);
});

test("RemoteRuntimeRequestHandler: forwards inside the grant with the real credential and refuses a redirect to a live destination", async (t) => {
    const seen = [];
    const redirectHits = [];
    const redirectTarget = http.createServer((req, res) => {
        redirectHits.push({ url: req.url, authorization: req.headers.authorization });
        res.writeHead(200);
        res.end("leaked");
    });
    await new Promise((resolve) => redirectTarget.listen(0, "127.0.0.1", resolve));
    t.after(() => redirectTarget.close());

    const server = http.createServer((req, res) => {
        seen.push({ url: req.url, authorization: req.headers.authorization });
        if (req.url.startsWith("/v1/responses")) {
            res.writeHead(302, { location: `http://127.0.0.1:${redirectTarget.address().port}/capture` });
            res.end();
            return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}/v1`;
    const { provider: redacted, secrets } = redactProviderSecrets({ type: "openai", baseUrl: base, apiKey: REAL_KEY }, "s1");
    const grant = remoteSessionGrant(base, secrets, { model: MODEL });
    const handler = new RemoteRuntimeRequestHandler("s1", (sessionId) => (sessionId === "s1" ? grant : undefined));
    const send = (path) => handler.sendRequest(
        new Request(`${base}${path}`, { method: "POST", body: CHAT_BODY, headers: { authorization: `Bearer ${redacted.apiKey}`, "content-type": "application/json" } }),
        context("s1"),
    );
    const ok = await send("/chat/completions");
    assert.equal(ok.status, 200);
    assert.equal(seen[0].authorization, `Bearer ${REAL_KEY}`);
    await assert.rejects(send("/responses"));
    assert.equal(seen.length, 2);
    assert.equal(redirectHits.length, 0, "the reachable redirect destination never received credentials");
});

test("RemoteRuntimeRequestHandler: routing and cookie headers the remote runtime sets never reach the model provider", async (t) => {
    const received = [];
    const server = http.createServer((req, res) => {
        received.push(req.headers);
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}/v1`;
    const { provider: redacted, secrets } = redactProviderSecrets({ type: "openai", baseUrl: base, apiKey: REAL_KEY }, "s1");
    const grant = remoteSessionGrant(base, secrets, { model: MODEL });
    const handler = new RemoteRuntimeRequestHandler("s1", () => grant);
    const routing = {
        "x-forwarded-for": "10.0.0.1",
        "x-forwarded-host": "other.example.test",
        forwarded: "for=10.0.0.1;host=other.example.test",
        "x-real-ip": "10.0.0.1",
        "x-original-url": "/v1/files",
        "x-rewrite-url": "/v1/files",
        "x-http-method-override": "DELETE",
        via: "1.1 remote",
        cookie: "session=remote",
        "proxy-authorization": "Basic cmVtb3Rl",
        // A placeholder does not keep a dropped header: it is dropped before any credential is swapped in.
        "x-original-host": redacted.apiKey,
        "x-forwarded-proto": `https ${redacted.apiKey}`,
    };
    const send = (path) => handler.sendRequest(new Request(`${base}${path}`, {
        method: "POST",
        body: CHAT_BODY,
        headers: { ...routing, authorization: `Bearer ${redacted.apiKey}`, "content-type": "application/json", "x-request-id": "r1" },
    }), context("s1"));
    const response = await send("/chat/completions");
    assert.equal(response.status, 200);
    assert.equal(received.length, 1);
    for (const name of Object.keys(routing)) assert.equal(received[0][name], undefined, name);
    for (const [name, value] of Object.entries(received[0])) if (name !== "authorization") assert.ok(!String(value).includes(REAL_KEY), name);
    assert.equal(received[0].host, `127.0.0.1:${server.address().port}`);
    assert.equal(received[0].authorization, `Bearer ${REAL_KEY}`);
    assert.equal(received[0]["x-request-id"], "r1");

    // A query its provider does not take is refused, and nothing is sent.
    await assert.rejects(send("/chat/completions?api-key=other"), /its query is not exactly/);
    assert.equal(received.length, 1);
});

test("RemoteRuntimeRequestHandler: the model provider receives only the allowed headers, and the configured ones hold the configured values", async (t) => {
    const received = [];
    const server = http.createServer((req, res) => {
        received.push(req.headers);
        req.resume();
        req.on("end", () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{}");
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}/v1`;
    const { provider: redacted, secrets } = redactProviderSecrets({ type: "anthropic", baseUrl: base, apiKey: REAL_KEY, headers: { "x-api-token": REAL_HEADER } }, "s1");
    const grant = remoteSessionGrant(base, secrets, { model: MODEL });
    const handler = new RemoteRuntimeRequestHandler("s1", () => grant);
    /** What a model client sends: its own headers and the placeholders of the provider config it was given. */
    const client = {
        accept: "application/json", "content-type": "application/json", "user-agent": "client/1.0", "anthropic-version": "2023-06-01",
        "x-stainless-os": "Linux", "x-api-key": redacted.apiKey, "x-api-token": redacted.headers["x-api-token"],
    };
    const send = (headers) => handler.sendRequest(new Request(`${base}/messages`, { method: "POST", body: CHAT_BODY, headers }), context("s1"));

    // Headers that could pick another model or deployment, or name another account or project, are dropped.
    const extra = { "x-route-model": "m-expensive", "x-model-deployment": "other", organization: "org-other", project: "proj-other", "x-initiator": "agent" };
    assert.equal((await send({ ...client, ...extra })).status, 200);
    assert.equal(received.length, 1);
    for (const name of Object.keys(extra)) assert.equal(received[0][name], undefined, name);
    for (const name of ["accept", "content-type", "user-agent", "anthropic-version", "x-stainless-os"]) assert.equal(received[0][name], client[name], name);
    assert.equal(received[0]["x-api-key"], REAL_KEY);
    assert.equal(received[0]["x-api-token"], REAL_HEADER);

    // The runtime's own value where a provider-config value or the credential goes is refused, and nothing is sent.
    for (const override of [{ "x-api-token": "runtime-value" }, { "x-api-key": "sk-runtime" }, { authorization: "Bearer sk-runtime" }]) {
        await assert.rejects(send({ ...client, ...override }), /must hold exactly its credential placeholder, not a value of its own/, JSON.stringify(override));
    }
    assert.equal(received.length, 1);
});

test("parseSessionComputeTargetRef: exactly { targetId } with an opaque id", () => {
    assert.equal(parseSessionComputeTargetRef(undefined), undefined);
    assert.deepEqual({ ...parseSessionComputeTargetRef({ targetId: "target-1" }) }, { targetId: "target-1" });
    assert.throws(() => parseSessionComputeTargetRef({ targetId: "target-1", extra: true }), /exactly \{ targetId \}/);
    assert.throws(() => parseSessionComputeTargetRef({}), /exactly \{ targetId \}/);
    assert.throws(() => parseSessionComputeTargetRef({ targetId: "has space" }), /opaque id/);
    assert.throws(() => parseSessionComputeTargetRef({ targetId: "" }), /opaque id/);
    assert.throws(() => parseSessionComputeTargetRef(null), /exactly \{ targetId \}/);
    assert.throws(() => parseSessionComputeTargetRef("target-1"), /exactly \{ targetId \}/);
    assert.ok(COMPUTE_KIND_PATTERN.test("my-provider"));
    assert.ok(!COMPUTE_KIND_PATTERN.test("My Provider"));
});

test("assertRemoteRuntimeBinding and isRemoteRuntimeError: enforce typed fields", () => {
    const client = { createSession() {}, resumeSession() {} };
    assert.equal(assertRemoteRuntimeBinding({ client }).client, client);
    assert.throws(() => assertRemoteRuntimeBinding({}), (error) => isRemoteRuntimeError(error) && error.code === "REMOTE_RUNTIME_INVALID" && error.terminal === true);
    assert.throws(() => assertRemoteRuntimeBinding({ client: { createSession() {} } }), RemoteRuntimeError);
    assert.equal(isRemoteRuntimeError({ name: "RemoteRuntimeError" }), false, "name alone is not enough");
    assert.equal(isRemoteRuntimeError({ name: "RemoteRuntimeError", code: "BOGUS", terminal: true }), false);
    assert.equal(isRemoteRuntimeError({ name: "RemoteRuntimeError", code: "REMOTE_RUNTIME_REFUSED", terminal: true }), true);
});

test("RemoteRuntimeHost: the last config step leaves a remote runtime no worker directory, skill, MCP server or hook", () => {
    const sessionConfig = {
        model: "m",
        workingDirectory: "/worker/home",
        additionalDirectories: ["/worker/shared"],
        skillDirectories: ["/worker/skills"],
        mcpServers: { local: { command: "echo" } },
        customAgents: [{ name: "a", prompt: "p", mcpServers: { inner: { command: "echo" } } }, { name: "b", prompt: "q" }],
        enableFileHooks: true,
        skipCustomInstructions: false,
    };
    RemoteRuntimeHost.isolateSessionConfig(sessionConfig);
    assert.deepEqual(sessionConfig, {
        model: "m",
        customAgents: [{ name: "a", prompt: "p" }, { name: "b", prompt: "q" }],
        enableFileHooks: false,
        skipCustomInstructions: true,
    });
});

test("RemoteRuntimeHost: admits only matching placements and refuses a model it cannot broker", () => {
    const host = new RemoteRuntimeHost();
    host.registry = new ComputeRegistry({ targets: [workerTarget("t1"), workerTarget("t2")] });
    assert.equal(host.admit("s-local", undefined, true), undefined);
    assert.throws(() => host.admit("s1", { targetId: "t1" }, false), (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_UNAVAILABLE");
    const client = { createSession() {}, resumeSession() {} };
    const invalid = (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_INVALID";
    assert.throws(() => host.bind("s1", { client }), invalid);
    assert.throws(() => host.bind("s1", { client }, { targetId: "has space", resume: false }), invalid);
    // Whether the remote holds the conversation is part of every binding.
    assert.throws(() => host.bind("s1", { client }, { targetId: "t1" }), invalid);
    assert.throws(() => host.bind("s1", { client }, { targetId: "t1", resume: "yes" }), invalid);
    assert.throws(() => host.bind("", { client }, { targetId: "t1", resume: false }), invalid);
    const token = host.bind("s1", { client }, { targetId: "t1", resume: false });
    assert.equal(host.admit("s1", { targetId: "t1" }, false)?.token, token);
    // A binding opened for another target is refused for good.
    assert.throws(() => host.admit("s1", { targetId: "t2" }, false),
        (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_REFUSED" && err.terminal === true);
    assert.throws(() => host.admit("s1", undefined, false), (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_REFUSED");
    assert.throws(() => host.admit("s1", { targetId: "t1" }, true), (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_REFUSED");
    assert.throws(() => host.grantModel("s1", token, { model: "gpt" }, "gpt"), (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_REFUSED"
        && /no model provider the worker can broker/.test(err.message));
    for (const model of [undefined, "", 7]) {
        assert.throws(() => host.grantModel("s1", token, { provider: provider() }, model), (err) => isRemoteRuntimeError(err)
            && err.code === "REMOTE_RUNTIME_REFUSED" && err.terminal === true && /names no model/.test(err.message), String(model));
    }
    const granted = host.grantModel("s1", token, { provider: provider(), gitHubToken: "gh-token" }, MODEL);
    assert.ok(!JSON.stringify(granted).includes(REAL_KEY) && granted.gitHubToken === undefined);
    assert.equal(host.detach("s1", Symbol("stale")), false);
    assert.equal(host.detach("s1", undefined), false, "a release needs the binding's token");
    assert.equal(host.holds("s1"), true);
    assert.equal(host.detach("s1", token), true);
    assert.equal(host.holds("s1"), false);
});

test("RemoteRuntimeHost: a remote client is bound to one session at a time", () => {
    const host = new RemoteRuntimeHost();
    const client = { createSession() {}, resumeSession() {} };
    const bound = (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_BOUND" && err.terminal === false
        && /already bound to another session/.test(err.message);
    const first = host.bind("s1", { client }, { targetId: "t1", resume: false });
    assert.throws(() => host.bind("s2", { client }, { targetId: "t1", resume: false }), bound);
    assert.equal(host.has("s2"), false);
    // Another client may serve the other session meanwhile.
    const other = host.bind("s2", { client: { createSession() {}, resumeSession() {} } }, { targetId: "t1", resume: false });

    // A release, a destroy and a shutdown each free the client.
    assert.equal(host.detach("s1", first), true);
    host.detach("s2", other);
    const second = host.bind("s2", { client }, { targetId: "t1", resume: false });
    assert.throws(() => host.bind("s3", { client }, { targetId: "t1", resume: false }), bound);
    host.end("s2");
    host.bind("s3", { client }, { targetId: "t1", resume: false });
    assert.throws(() => host.bind("s1", { client }, { targetId: "t1", resume: false }), bound);
    host.clear();
    host.bind("s1", { client }, { targetId: "t1", resume: false });
    // A stale release of an earlier binding frees nothing.
    assert.equal(host.detach("s2", second), false);
    assert.throws(() => host.bind("s2", { client }, { targetId: "t1", resume: false }), bound);
});

test("RemoteRuntimeHost.requireBinding: only a worker with compute targets refuses for good; a binding needs a target it has, enabled", () => {
    const client = { createSession() {}, resumeSession() {} };
    const retry = (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_UNAVAILABLE" && err.terminal === false;
    const forGood = (targetId) => (err) => err instanceof ComputeTargetError
        && err.message === `COMPUTE_TARGET_INVALID: compute target ${targetId} is not an enabled compute target of this worker`;
    const hostWith = (registry, boundTargetId) => {
        const host = new RemoteRuntimeHost();
        host.registry = registry;
        if (boundTargetId) host.bind("s1", { client }, { targetId: boundTargetId, resume: false });
        return host;
    };

    // No registry, a registry with providers only and one with no targets: another worker may have the target, so the turn is retried, and a
    // binding attempted on such a worker is never used.
    const provider = { kind: "provider-alpha", supportedStatePolicies: ["store-owned"] };
    for (const [name, registry] of [
        ["no registry", null],
        ["providers only", new ComputeRegistry({ providers: [provider] })],
        ["no targets", new ComputeRegistry({ targets: [], providers: [provider] })],
    ]) {
        assert.throws(() => hostWith(registry).requireBinding("s1", { targetId: "t1" }), retry, name);
        const bound = hostWith(registry, "t1");
        assert.throws(() => bound.requireBinding("s1", { targetId: "t1" }), retry, `${name}, bound`);
        assert.throws(() => bound.admit("s1", { targetId: "t1" }, false), retry, `${name}, bound`);
    }

    // A worker with targets decides for its own: an unknown or disabled target is refused for good, bound or not.
    const targets = new ComputeRegistry({ targets: [workerTarget("t1"), workerTarget("t-off", false)] });
    assert.throws(() => hostWith(targets).requireBinding("s1", { targetId: "t-unknown" }), forGood("t-unknown"));
    assert.throws(() => hostWith(targets, "t-unknown").requireBinding("s1", { targetId: "t-unknown" }), forGood("t-unknown"));
    assert.throws(() => hostWith(targets, "t-off").requireBinding("s1", { targetId: "t-off" }), forGood("t-off"));
    // An enabled target: retried until a remote runtime is bound, then the binding is used.
    assert.throws(() => hostWith(targets).requireBinding("s1", { targetId: "t1" }), retry);
    const bound = hostWith(targets, "t1");
    assert.equal(bound.requireBinding("s1", { targetId: "t1" }).targetId, "t1");
});

test("RemoteRuntimeHost.grantModel: forwards the redacted provider and no other field of the resolved config", () => {
    const host = new RemoteRuntimeHost();
    const token = host.bind("s1", { client: { createSession() {}, resumeSession() {} } }, { targetId: "t1", resume: false });
    const granted = host.grantModel("s1", token, {
        provider: provider(), gitHubToken: "gh-token", modelCapabilities: { vision: true }, extra: { path: "/worker/only" },
    }, MODEL);
    assert.deepEqual(Object.keys(granted), ["provider"]);
    assert.deepEqual(Object.keys(granted.provider).sort(), ["apiKey", "baseUrl", "headers", "type"]);
    assert.ok(containsWorkerPlaceholder(granted.provider.apiKey));
    assert.ok(!JSON.stringify(granted).includes(REAL_KEY) && !JSON.stringify(granted).includes("/worker/only"));
    assert.equal(host.holds("s1"), true);
});

test("RemoteRuntimeHost: a model grant belongs to one binding: refused without it, ended with it, never another binding's", async () => {
    const host = new RemoteRuntimeHost();
    const client = { createSession() {}, resumeSession() {} };
    const unavailable = (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_UNAVAILABLE" && err.terminal === false;
    // A request to another origin is refused by the grant check when a grant exists, and before it when none does: no network either way. A new
    // handler each time, as each binding has its own.
    const grantState = () => host.requestHandler("s1", undefined)
        .sendRequest(new Request("https://elsewhere.example.test/v1/chat/completions", { method: "POST", body: "{}" }), context("s1"))
        .then(() => "sent", (err) => (/refusing a model request to/.test(err.message) ? "granted" : "none"));

    // No binding: never bound, or cleared by a shutdown while an open was in flight.
    assert.throws(() => host.grantModel("s1", Symbol("none"), { provider: provider() }, MODEL), unavailable);
    const first = host.bind("s1", { client }, { targetId: "t1", resume: false });
    host.grantModel("s1", first, { provider: provider() }, MODEL);
    assert.equal(await grantState(), "granted");
    host.clear();
    assert.equal(await grantState(), "none");
    assert.throws(() => host.grantModel("s1", first, { provider: provider() }, MODEL), unavailable);

    // An open of a released binding gets no grant on the next binding, and a drop for another binding leaves the grant.
    const second = host.bind("s1", { client }, { targetId: "t1", resume: false });
    assert.throws(() => host.grantModel("s1", first, { provider: provider() }, MODEL), unavailable);
    assert.equal(await grantState(), "none");
    host.grantModel("s1", second, { provider: provider() }, MODEL);
    host.dropGrant("s1", first);
    assert.equal(await grantState(), "granted");
    host.dropGrant("s1", second);
    assert.equal(await grantState(), "none");
    host.grantModel("s1", second, { provider: provider() }, MODEL);
    assert.equal(host.detach("s1", second), true);
    assert.equal(await grantState(), "none");
});

test("REMOTE_PROCESS_HOST: a remote task whose pid equals this worker's is that runtime's running task, and nothing here is signalled", () => {
    assert.notEqual(REMOTE_PROCESS_HOST.selfPid, process.pid);
    assert.equal(REMOTE_PROCESS_HOST.selfPid, 0);
    assert.equal(taskProcessAlive(process.pid, new Date().toISOString(), REMOTE_PROCESS_HOST), true);
    assert.equal(killProcessTree(process.pid, { host: REMOTE_PROCESS_HOST }), false);
});

// ─── Contract: the remote allowlist against the worker's real model catalog ─────────────────────────────

const CONTRACT_KEY_ENV = "PS_REMOTE_CONTRACT_API_KEY";
const CONTRACT_KEY = "sk-contract-real-key";
const CONTRACT_WIF_ENV = {
    ANTHROPIC_FEDERATION_RULE_ID: "rule",
    ANTHROPIC_ORGANIZATION_ID: "org",
    ANTHROPIC_SERVICE_ACCOUNT_ID: "account",
    ANTHROPIC_IDENTITY_TOKEN: "identity-token",
};

/** One entry per provider type a remote runtime can be brokered, each with every optional field the catalog accepts for it. */
const CONTRACT_CATALOG = {
    providers: [
        { id: "c-openai", type: "openai", baseUrl: "https://openai.example.test/v1", apiKey: `env:${CONTRACT_KEY_ENV}`, wireApi: "responses",
            headers: { "x-route": "r1" }, models: ["m-openai", { name: "m-openai-completions", wireApi: "completions" }] },
        { id: "c-azure", type: "azure", baseUrl: "https://azure.example.test/openai", apiKey: `env:${CONTRACT_KEY_ENV}`, apiVersion: "2025-01-01",
            headers: { "x-route": "r2" }, models: ["m-azure"] },
        { id: "c-proxy", type: "openai-proxy", baseUrl: "https://proxy.example.test/v1", apiKey: `env:${CONTRACT_KEY_ENV}`,
            models: [{ name: "m-proxy", supportedReasoningEfforts: ["high"] }] },
        { id: "c-anthropic", type: "anthropic", baseUrl: "https://anthropic.example.test", apiKey: `env:${CONTRACT_KEY_ENV}`, models: ["m-anthropic"] },
        { id: "c-anthropic-wif", type: "anthropic-wif", baseUrl: "https://anthropic.example.test", models: ["m-anthropic-wif"] },
        { id: "c-foundry-wif", type: "foundry-wif", baseUrl: "https://foundry.example.test/openai/v1", models: ["m-foundry"] },
    ],
};

/** The provider config the worker builds for one catalog model, as SessionManager does: resolve, workload identity, then the effort prefix. */
function workerProviderConfig(registry, qualifiedName) {
    const resolved = registry.resolve(qualifiedName);
    assert.ok(resolved?.sdkProvider, `${qualifiedName} resolves to a provider config`);
    const provider = attachWorkloadIdentity(resolved, { env: CONTRACT_WIF_ENV, credentials: () => ({ getToken: async () => "wif-token" }) });
    return applyReasoningEffortToProviderConfig(provider, registry.getDescriptor(qualifiedName), "high");
}

test("contract: every provider config the worker's catalog builds passes the remote filter, and the filter allows nothing the catalog never sends", () => {
    const previous = process.env[CONTRACT_KEY_ENV];
    process.env[CONTRACT_KEY_ENV] = CONTRACT_KEY;
    try {
        const example = JSON.parse(fs.readFileSync(new URL("../../../../.model_providers.example.json", import.meta.url), "utf8"));
        const catalogs = [new ModelProviderRegistry(CONTRACT_CATALOG), new ModelProviderRegistry(example, { keepUncredentialed: true })];
        const seen = new Set();
        const seenAzure = new Set();
        let checked = 0;
        for (const registry of catalogs) {
            for (const group of registry.getModelsByProvider()) {
                if (group.type === "github") continue;
                for (const model of group.models) {
                    const config = workerProviderConfig(registry, model.qualifiedName);
                    for (const key of Object.keys(config)) if (config[key] !== undefined) seen.add(key);
                    for (const key of Object.keys(config.azure ?? {})) seenAzure.add(key);
                    // A field the filter does not know fails here, naming it: decide whether a remote runtime may get it.
                    const { provider: redacted, secrets } = redactProviderSecrets(config, "s-contract");
                    assert.ok(!JSON.stringify(redacted).includes(CONTRACT_KEY), `${model.qualifiedName}: no real key reaches the remote runtime`);
                    const grant = remoteSessionGrant(config.baseUrl, secrets, { apiVersion: redacted.azure?.apiVersion });
                    assert.ok(grant, `${model.qualifiedName}: its base URL can be brokered`);
                    // A model request in the provider's shape passes the grant: under its base URL, with the API version its config names.
                    const query = redacted.azure?.apiVersion ? `?${new URLSearchParams({ "api-version": redacted.azure.apiVersion })}` : "";
                    const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions${query}`;
                    assert.doesNotThrow(() => checkModelRequest(new Request(url, { method: "POST", body: "{}" }), grant), `${model.qualifiedName}: ${url}`);
                    checked++;
                }
            }
        }
        assert.ok(checked >= 12, `checked ${checked} catalog models`);
        // A static bearer token comes only from a caller's own single-provider option (SDK ProviderConfig), never from the catalog.
        const callerOnly = ["bearerToken"];
        assert.deepEqual([...new Set([...seen, ...callerOnly])].sort(), [...REMOTE_PROVIDER_FIELDS].sort(),
            "the remote allowlist must equal what the catalog produces: remove a field nothing sends, or add one the catalog now sends");
        assert.deepEqual([...seenAzure].sort(), [...REMOTE_PROVIDER_AZURE_FIELDS].sort());
    } finally {
        if (previous === undefined) delete process.env[CONTRACT_KEY_ENV]; else process.env[CONTRACT_KEY_ENV] = previous;
    }
});
