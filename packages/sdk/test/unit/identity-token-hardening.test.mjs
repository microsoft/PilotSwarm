/**
 * Identity token hardening.
 *
 * No access token, Authorization header, data key (DEK), wrapped DEK or key
 * material may reach a log, trace, event, error or result, on success or on
 * any failure path. A canary token and a canary DEK are driven through every
 * path and every sink is checked.
 *
 * Run: node --test test/unit/identity-token-hardening.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import util from "node:util";
import fs from "node:fs";

const redaction = () => import("../../dist/identity-secret-redaction.js");
const cryptoMod = () => import("../../dist/identity-token-crypto.js");
const brokerMod = () => import("../../dist/identity-token-broker.js");
const userFetchMod = () => import("../../dist/identity-user-fetch.js");
const resourcesMod = () => import("../../dist/identity-token-resources.js");
import { createFixtureKeyProvider, fixtureKeyProviderEnv, fixtureVault, resetFixtureVault, FIXTURE_VAULT_ACCESS, FIXTURE_VAULT_HOST, FIXTURE_RESOURCE, FIXTURE_RESOURCE_HOST, FIXTURE_RESOURCE_KEY, FIXTURE_RESOURCES_JSON, identityTokenHandoffBinding, BEARER_CREDENTIAL } from "../support/identity-token-fixture.mjs";
import { useRunAsMeRegistry, withIdentityRegistry } from "../helpers/identity-registry.mjs";

useRunAsMeRegistry();

const TOKEN_ENV = Object.freeze({ ...fixtureKeyProviderEnv() });

const CANARY = "eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.eyJjYW5hcnkiOiJoYXJkZW5pbmciLCJzY3AiOiJ2c28uY29kZSB2c28ud29yayJ9.c2lnLWNhbmFyeS1oYXJkZW5pbmc";
const BEARER = `Bearer ${CANARY}`;
const DEK = Buffer.from("0f1e2d3c4b5a69788796a5b4c3d2e1f00112233445566778899aabbccddeeff", "hex");
const DEK_FORMS = () => [DEK.toString("base64"), DEK.toString("base64url"), DEK.toString("hex")];
const BINDING = Object.freeze({ purpose: "cache", rootSessionId: "root-1", resource: FIXTURE_RESOURCE_KEY, ownerProvider: "entra", ownerSubject: "oid-alice" });
const OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });

function assertClean(label, text, extra = []) {
    const s = typeof text === "string" ? text : util.inspect(text, { depth: 8 }) + JSON.stringify(text ?? null);
    for (const needle of [CANARY, "c2lnLWNhbmFyeS1oYXJkZW5pbmc", ...DEK_FORMS(), ...extra]) {
        assert.ok(!s.includes(needle), `${label}: leaked ${needle.slice(0, 12)}…`);
    }
}

function captureConsole() {
    const lines = [];
    const saved = {};
    for (const m of ["log", "info", "warn", "error", "debug"]) {
        saved[m] = console[m];
        console[m] = (...args) => lines.push(util.format(...args));
    }
    return { lines, restore: () => Object.assign(console, saved) };
}

// ── H-01 redaction function ─────────────────────────────────────────────

test("H-01 redactIdentitySecrets removes JWTs, Bearer values, Authorization headers and registered DEK encodings", async () => {
    const { redactIdentitySecrets, registerSensitiveKey, REDACTED } = await redaction();
    assert.equal(REDACTED, "[REDACTED]");
    const forget = registerSensitiveKey(DEK);
    try {
        const input = [
            `token=${CANARY}`,
            `authorization: ${BEARER}`,
            `{"Authorization":"${BEARER}"}`,
            `Authorization: Basic dXNlcjpwYXNz`,
            ...DEK_FORMS().map((f) => `dek ${f}`),
        ].join("\n");
        const out = redactIdentitySecrets(input);
        assertClean("redacted", out, ["dXNlcjpwYXNz"]);
        assert.ok(out.includes(REDACTED));
        assert.ok(out.includes("token="), "context around a secret is kept");
        assert.equal(redactIdentitySecrets("plain text 123"), "plain text 123");
    } finally {
        forget();
    }
    // After forget, the DEK is no longer matched (it was zeroed by its owner).
    assert.ok(redactIdentitySecrets(`x ${DEK.toString("hex")}`).includes(DEK.toString("hex")));
});

// ── H-02 secret type ────────────────────────────────────────────────────

test("H-02 IdentitySecret never renders its value: toString, toJSON, template, inspect, util.format, JSON", async () => {
    const { identitySecret, IdentitySecret, REDACTED } = await redaction();
    const s = identitySecret(CANARY);
    assert.ok(s instanceof IdentitySecret);
    assert.equal(String(s), REDACTED);
    assert.equal(`${s}`, REDACTED);
    assert.equal(s + "", REDACTED);
    assert.equal(JSON.stringify({ s }), `{"s":"${REDACTED}"}`);
    assertClean("inspect", util.inspect(s));
    assertClean("inspect-nested", util.inspect({ a: { b: s } }, { depth: 5 }));
    assertClean("format", util.format("%s %o %O %j", s, s, s, s));
    assertClean("keys", Object.keys(s).join(",") + Object.getOwnPropertyNames(s).join(","));
    assert.equal(s.reveal(), CANARY);
});

// ── H-03 process-level redaction ────────────────────────────────────────

test("H-03 installIdentityRedaction scrubs stdout, stderr and Error stacks; it is idempotent and uninstallable", async () => {
    const { installIdentityRedaction } = await redaction();
    const written = [];
    const savedOut = process.stdout.write;
    const savedErr = process.stderr.write;
    // A capture sink beneath the redaction layer, standing in for the real file descriptor.
    process.stdout.write = function (chunk, ...rest) { written.push(String(chunk)); return true; };
    process.stderr.write = function (chunk, ...rest) { written.push(String(chunk)); return true; };
    let uninstall, uninstall2;
    try {
        uninstall = installIdentityRedaction();
        uninstall2 = installIdentityRedaction();
        console.log("log", CANARY);
        console.error(`auth ${BEARER}`);
        process.stdout.write(Buffer.from(`raw ${CANARY}\n`));
        const err = new Error(`upstream said ${BEARER}`);
        assertClean("stack", err.stack);
        console.error(err);
    } finally {
        uninstall2?.();
        uninstall?.();
        process.stdout.write = savedOut;
        process.stderr.write = savedErr;
    }
    assert.ok(written.length >= 4, "the capture saw the writes");
    assertClean("stdout/stderr", written.join(""));
    assert.equal(typeof uninstall, "function");
});

test("H-03b maybeInstallIdentityRedaction installs only when identity sessions are on", async () => {
    const { maybeInstallIdentityRedaction } = await redaction();
    assert.equal(withIdentityRegistry(false, () => maybeInstallIdentityRedaction({})), null);
    assert.equal(withIdentityRegistry(false, () => maybeInstallIdentityRedaction({ PILOTSWARM_IDENTITY_SESSIONS: "0" })), null);
    const un = maybeInstallIdentityRedaction({ PILOTSWARM_IDENTITY_SESSIONS: "1" });
    try {
        assert.equal(typeof un, "function");
    } finally {
        un?.();
    }
});

// ── H-04 data key lifecycle ─────────────────────────────────────────────

/** Capture the 32-byte data keys the crypto module draws, so the test can check they were zeroed. */
function captureDataKeys() {
    const keys = [];
    const saved = crypto.randomBytes;
    crypto.randomBytes = (n, ...rest) => {
        const out = saved.call(crypto, n, ...rest);
        if (n === 32 && Buffer.isBuffer(out)) keys.push(out);
        return out;
    };
    return { keys, restore: () => { crypto.randomBytes = saved; } };
}

test("H-04 seal and open zero every DEK; the DEK is redacted while live; wrap and unwrap failures carry no key or token", async () => {
    const { sealIdentityToken, openIdentityToken } = await cryptoMod();
    const { redactIdentitySecrets } = await redaction();
    resetFixtureVault();
    const kp = createFixtureKeyProvider();
    let during = null;
    let dekCopy = null;
    fixtureVault.onDek = (dek) => {
        dekCopy = Buffer.from(dek);
        during = redactIdentitySecrets(`live ${dek.toString("base64")} ${dek.toString("hex")}`);
    };
    const cap = captureDataKeys();
    let env;
    try {
        env = await sealIdentityToken(kp, BINDING, CANARY);
    } finally {
        cap.restore();
    }
    assert.equal(await openIdentityToken(kp, BINDING, env), CANARY);
    assert.ok(dekCopy && cap.keys.length >= 1, "the DEK was drawn and wrapped");
    for (const key of cap.keys) assert.ok(key.every((b) => b === 0), "DEK zeroed after use");
    assert.ok(during && during.includes("[REDACTED]") && !during.includes(dekCopy.toString("hex")), "a live DEK is redacted");

    resetFixtureVault();
    fixtureVault.fail = true;
    const capFail = captureDataKeys();
    let err;
    try { await sealIdentityToken(kp, BINDING, CANARY); } catch (e) { err = e; } finally { capFail.restore(); }
    assert.equal(err?.code, "IDENTITY_TOKEN_KEY_PROVIDER_UNAVAILABLE");
    assertClean("wrap error", `${err?.message}\n${err?.stack}\n${util.inspect(err)}`, ["fixture vault failure", FIXTURE_VAULT_ACCESS]);
    for (const key of capFail.keys) assert.ok(key.every((b) => b === 0), "DEK zeroed on wrap failure");

    err = null;
    try { await openIdentityToken(kp, BINDING, env); } catch (e) { err = e; }
    resetFixtureVault();
    assert.equal(err?.code, "IDENTITY_TOKEN_DECRYPT_FAILED");
    assertClean("unwrap error", `${err?.message}\n${err?.stack}\n${util.inspect(err)}`, [env.wk, env.ct, "fixture vault failure"]);
    assert.equal(err?.cause, undefined, "no cause chain to the provider error");
});

// ── H-05 provider selection ─────────────────────────────────────────────

test("H-05 the provider is a frozen key-vault provider; no key is reachable from the object", async () => {
    const kp = createFixtureKeyProvider();
    assert.equal(kp.kind, "key-vault");
    assert.ok(Object.isFrozen(kp));
    const dump = util.inspect(kp, { showHidden: true, depth: 8 }) + JSON.stringify(kp);
    assert.ok(!/[A-Za-z0-9+/]{43}=/.test(dump), "no 32-byte key in the provider dump");
    assert.ok(!dump.includes(FIXTURE_VAULT_ACCESS), "no vault token in the provider dump");
});

// ── H-06 Key Vault failure paths ────────────────────────────────────────

test("H-06 Key Vault errors (HTTP 500, fetch throw, bad JSON, redirect, wrong kid) carry no vault token, DEK or body", async () => {
    const { sealIdentityToken } = await cryptoMod();
    const kp = createFixtureKeyProvider();
    const vault = (url) => { try { return new URL(String(url)).hostname === FIXTURE_VAULT_HOST; } catch { return false; } };
    const overrides = {
        http500: () => { fixtureVault.fail = true; },
        redirect: () => { fixtureVault.redirect = true; },
        wrongKid: () => { fixtureVault.wrongKid = true; },
        throws: (inner) => async (url, init) => {
            if (vault(url)) throw new Error(`socket hang up ${init.headers.authorization} body=${init.body}`);
            return inner(url, init);
        },
        badJson: (inner) => async (url, init) => (vault(url) ? new Response(`not json ${init.headers.authorization}`, { status: 200 }) : inner(url, init)),
    };
    for (const [name, arrange] of Object.entries(overrides)) {
        resetFixtureVault();
        const savedFetch = globalThis.fetch;
        const replaced = arrange(savedFetch);
        if (typeof replaced === "function") globalThis.fetch = replaced;
        const con = captureConsole();
        let err;
        try { await sealIdentityToken(kp, BINDING, CANARY); } catch (e) { err = e; } finally { con.restore(); globalThis.fetch = savedFetch; resetFixtureVault(); }
        assert.equal(err?.code, "IDENTITY_TOKEN_KEY_PROVIDER_UNAVAILABLE", name);
        assert.equal(err?.cause, undefined, `${name}: no cause chain`);
        assertClean(name, `${err?.message}\n${err?.stack}\n${util.inspect(err)}\n${con.lines.join("\n")}`,
            [FIXTURE_VAULT_ACCESS, "socket hang up", "not json", "fixture vault failure"]);
    }
});

// ── H-07 / H-08 traces ──────────────────────────────────────────────────

test("H-07 the redacting span exporter scrubs names, attributes, events and status before export", async () => {
    const { createRedactingSpanExporter } = await redaction();
    const exported = [];
    const inner = {
        export(spans, cb) { exported.push(...spans); cb({ code: 0 }); },
        shutdown: async () => {},
        forceFlush: async () => {},
    };
    const ex = createRedactingSpanExporter(inner);
    const span = {
        name: `GET with ${BEARER}`,
        attributes: { "http.request.header.authorization": BEARER, "db.statement": `select '${CANARY}'`, n: 3 },
        events: [{ name: "exception", attributes: { "exception.message": `failed ${CANARY}`, "exception.stacktrace": `Error: ${BEARER}\n at x` } }],
        status: { code: 2, message: `boom ${CANARY}` },
        spanContext: () => ({ traceId: "t", spanId: "s" }),
    };
    let result;
    ex.export([span], (r) => { result = r; });
    assert.equal(result?.code, 0);
    assert.equal(exported.length, 1);
    const out = exported[0];
    assertClean("span", JSON.stringify({ name: out.name, attributes: out.attributes, events: out.events, status: out.status }));
    assert.equal(out.attributes.n, 3);
    assert.equal(out.spanContext().spanId, "s");
    assert.equal(typeof ex.shutdown, "function");
});

test("H-08 worker telemetry wraps the OTLP trace exporter with the redacting exporter; worker and portal install redaction", async () => {
    const telemetry = fs.readFileSync(new URL("../../dist/telemetry.js", import.meta.url), "utf8");
    assert.match(telemetry, /createRedactingSpanExporter\(\s*new OTLPTraceExporter\(/);
    const worker = fs.readFileSync(new URL("../../dist/worker.js", import.meta.url), "utf8");
    assert.match(worker, /maybeInstallIdentityRedaction\(/);
});

// ── H-09 broker ─────────────────────────────────────────────────────────

/** A request-bound memory store; `respond(request)` produces the portal's handoff for a request, once. */
function memStore(respond = async () => null) {
    const rows = { tokens: new Map(), requests: [] };
    const key = (r, res, o) => JSON.stringify([r, res, o.provider, o.subject]);
    const answered = new Set();
    const store = {
        rows,
        getStoredToken: async (r, res, o) => rows.tokens.get(key(r, res, o)) ?? null,
        putStoredToken: async (row) => { rows.tokens.set(key(row.rootSessionId, row.resource, row.owner), { envelope: row.envelope, expiresAt: row.expiresAt }); return true; },
        revokeStoredToken: async (r, res, o) => rows.tokens.delete(key(r, res, o)),
        evictStoredToken: async ({ rootSessionId, resource, owner, generation, envelope }) => {
            const row = rows.tokens.get(key(rootSessionId, resource, owner));
            if (!row || generation !== (row.generation ?? 0) || JSON.stringify(row.envelope) !== JSON.stringify(envelope)) return false;
            return rows.tokens.delete(key(rootSessionId, resource, owner));
        },
        createRequest: async (row) => { rows.requests.push({ ...row, generation: 0 }); return { generation: 0 }; },
        takeHandoff: async (requestId) => {
            if (answered.has(requestId)) return null;
            answered.add(requestId);
            const request = rows.requests.find((r) => r.requestId === requestId);
            const h = await store.respond(request);
            return h ? { generation: 0, currentGeneration: 0, ...h } : null;
        },
        getStop: async () => ({ stopped: false, generation: 0 }),
        respond,
    };
    return store;
}

test("H-09 the broker returns the token as an IdentitySecret; every failure path is clean in errors, events and logs", async () => {
    const { createIdentityTokenBroker } = await brokerMod();
    const { sealIdentityToken } = await cryptoMod();
    const { IdentitySecret, REDACTED } = await redaction();
    const { resolveIdentityTokenResources } = await resourcesMod();
    const resources = resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON });
    const req = { sessionId: "root-1", rootSessionId: "root-1", owner: OWNER, resourceKey: FIXTURE_RESOURCE_KEY, action: "read", agent: "generic" };
    const exp = () => Date.now() + 3_600_000;
    const handoff = (kp, request, change = {}) => {
        const tokenExpiresAt = exp();
        return sealIdentityToken(kp, identityTokenHandoffBinding({ ...request, ...change }, tokenExpiresAt), CANARY, BEARER_CREDENTIAL)
            .then((envelope) => ({ status: "approved", envelope, tokenExpiresAt, expiresAt: request.expiresAt }));
    };
    resetFixtureVault();
    const kp = createFixtureKeyProvider();

    // Success: an IdentitySecret that renders as [REDACTED].
    {
        const store = memStore((request) => handoff(kp, request));
        const events = [];
        const broker = createIdentityTokenBroker({ store, keyProvider: kp, resources, recordEvent: async (s, e) => events.push(e), pollMs: 1, sleep: async () => {}, env: fixtureKeyProviderEnv() });
        const result = await broker.getToken(req);
        assert.ok(result.token instanceof IdentitySecret, "token is an IdentitySecret");
        assert.equal(result.token.reveal(), CANARY);
        assert.equal(JSON.stringify(result).includes(REDACTED), true);
        assertClean("result", JSON.stringify(result) + util.inspect(result));
        const cached = await broker.getToken(req);
        assert.ok(cached.token instanceof IdentitySecret);
        assertClean("cache result", JSON.stringify(cached) + util.inspect(cached));
    }

    // Failures: deny, timeout, transplanted handoff, another request's handoff, unwrap crash, store crash.
    const cases = {
        deny: (store) => { store.respond = async (request) => ({ status: "denied", expiresAt: request.expiresAt }); },
        timeout: () => {},
        transplanted: (store) => { store.respond = (request) => handoff(kp, request, { rootSessionId: "root-other" }); },
        otherRequest: (store) => { store.respond = (request) => handoff(kp, request, { requestId: "another-request" }); },
        otherAction: (store) => { store.respond = (request) => handoff(kp, request, { action: "delete everything" }); },
        unwrapCrash: (store) => { store.respond = async (request) => { const h = await handoff(kp, request); fixtureVault.fail = true; return h; }; },
        storeCrash: (store) => { store.takeHandoff = async () => { throw new Error(`pg said ${BEARER} ${CANARY}`); }; },
    };
    for (const [name, arrange] of Object.entries(cases)) {
        resetFixtureVault();
        const store = memStore();
        const events = [];
        arrange(store);
        const broker = createIdentityTokenBroker({ store, keyProvider: kp, resources, recordEvent: async (s, e) => events.push(e), env: fixtureKeyProviderEnv(),
            pollMs: 1, approvalTimeoutMs: 5, sleep: async () => {} });
        const con = captureConsole();
        let err;
        try { await broker.getToken(req); } catch (e) { err = e; } finally { con.restore(); resetFixtureVault(); }
        assert.ok(err, `${name}: refused`);
        assert.match(String(err.code), /^IDENTITY_/, `${name}: an identity code (${err.code})`);
        assertClean(name, `${err.message}\n${err.stack}\n${util.inspect(err)}\n${JSON.stringify(events)}\n${con.lines.join("\n")}`);
    }
});

// ── H-10 user-token fetch ───────────────────────────────────────────────

test("H-10 userFetch sends the revealed token only in the Authorization header; failures and logs are clean", async () => {
    const { createIdentityUserFetch } = await userFetchMod();
    const { identitySecret } = await redaction();
    const resolveIdentity = async () => ({ mode: "user", rootSessionId: "root-1", provider: OWNER.provider, subject: OWNER.subject, identity: "user", binding: "owner-token-broker" });
    const broker = { getToken: async () => ({ token: identitySecret(CANARY), credential: BEARER_CREDENTIAL, expiresAt: Date.now() + 3_600_000 }), assertCurrent: async () => {} };
    const url = `https://${FIXTURE_RESOURCE_HOST}/contoso/items`;
    const request = { audience: FIXTURE_RESOURCE, describe: { routeTemplate: "/{account}/items", target: "contoso", readOnly: true } };
    const auth = (init) => new Headers(init.headers).get("authorization");
    const sent = [];
    const logs = [];
    const ok = createIdentityUserFetch({ broker, resolveIdentity, env: TOKEN_ENV, log: (m) => logs.push(m),
        fetch: async (u, init) => { sent.push(auth(init)); return new Response(JSON.stringify({ authenticatedUser: { id: "a" } }), { status: 200 }); } });
    const res = await ok({ durableSessionId: "root-1", toolName: "example_rest" })(request, url);
    assert.equal(sent[0], `Bearer ${CANARY}`, "the real token is sent upstream");
    assertClean("ok response", await res.text());
    assertClean("ok logs", logs.join("\n"));

    for (const [name, fetchImpl] of Object.entries({
        throws: async (u, init) => { throw new Error(`connect failed ${auth(init)}`); },
        http401: async () => new Response("denied", { status: 401 }),
    })) {
        const lines = [];
        const fetchFor = createIdentityUserFetch({ broker, resolveIdentity, env: TOKEN_ENV, fetch: fetchImpl, log: (m) => lines.push(m) });
        const con = captureConsole();
        let out;
        try { out = await fetchFor({ durableSessionId: "root-1", toolName: "example_rest" })(request, url); } catch (e) { out = { message: e.message, stack: e.stack, code: e.code }; } finally { con.restore(); }
        if (name === "throws") assert.equal(out.code, "IDENTITY_DELEGATED_REQUEST_FAILED");
        else assert.equal(out.status, 401);
        assertClean(name, JSON.stringify(out) + lines.join("\n") + con.lines.join("\n"));
    }
});
