/**
 * Identity token regressions: consent profile, vault wiring, approvals and error handling.
 *
 * consent-profile, vault-wiring-and-fixture, approval-lifecycle and
 * error-and-observability, each with a positive control. Synthetic canaries
 * only; the vault is the test-only in-process fixture.
 *
 * Run (after npm run build): node --test test/unit/identity-token-regressions.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    createFixtureKeyProvider,
    fixtureKeyProviderEnv,
    fixtureVault,
    resetFixtureVault,
    FIXTURE_VAULT_ACCESS,
    FIXTURE_KEY_ID,
    FIXTURE_KEY_NAME,
    FIXTURE_KEY_VERSION,
    FIXTURE_VAULT_HOST,
    FIXTURE_TENANT_ID,
    FIXTURE_CLIENT_ID,
    FIXTURE_PORTAL_VAULT_CLIENT_ID,
    fixtureProfileEnv,
    FIXTURE_RESOURCE,
    FIXTURE_RESOURCE_KEY,
    FIXTURE_RESOURCES_JSON, BEARER_CREDENTIAL, storedBearerCredential } from "../support/identity-token-fixture.mjs";

// A module absent from the pre-fix build fails the test by assertion, not at link time.
const load = async (m) => {
    try { return await import(`../../dist/${m}.js`); }
    catch (e) { if (e?.code === "ERR_MODULE_NOT_FOUND") assert.fail(`dist/${m}.js is missing`); throw e; }
};
const CANARY = "eyJ0eXAiOiJKV1QifQ.eyJ0MjEiOiJjYW5hcnkiLCJzY3AiOiJ2c28uY29kZSB2c28ud29yayJ9.t21-canary-signature";
const OWNER = { provider: "entra", subject: "oid-owner" };
const CODE = (code) => (err) => err?.code === code;

async function refusal(fn) {
    try { await fn(); } catch (e) { return e; }
    return null;
}

const dekForms = (dek) => [dek.toString("base64"), dek.toString("base64url"), dek.toString("hex")];

// ── consent-profile ─────────────────────────────────────────────────────

test("REG-01 the consent profile comes from required settings: tenant, full client id; no audience, origin or scope list", async () => {
    const { identityTokenProfile } = await load("identity-token-profile");
    assert.equal(typeof identityTokenProfile, "function", "the profile module exports identityTokenProfile");
    const P = identityTokenProfile(fixtureProfileEnv());
    assert.ok(Object.isFrozen(P));
    assert.equal(P.tenantId, FIXTURE_TENANT_ID);
    assert.equal(P.clientId, FIXTURE_CLIENT_ID);
    assert.deepEqual([...P.issuers], [`https://sts.windows.net/${FIXTURE_TENANT_ID}/`, `https://login.microsoftonline.com/${FIXTURE_TENANT_ID}/v2.0`]);
    assert.deepEqual(Object.keys(P).sort(), ["clientId", "clockSkewSeconds", "issuers", "tenantId"],
        "the profile names no resource, audience, origin or scope list: those come only from the configured token resources");
    assert.equal(P.clockSkewSeconds, 0); // no early tolerance on nbf/iat
});

test("REG-01b the profile fails closed when the tenant or client is missing or malformed", async () => {
    const { identityTokenProfile } = await load("identity-token-profile");
    const good = fixtureProfileEnv();
    for (const env of [
        {},
        { ...good, PILOTSWARM_IDENTITY_TOKEN_TENANT_ID: undefined },
        { ...good, PILOTSWARM_IDENTITY_TOKEN_CLIENT_ID: "" },
        { ...good, PILOTSWARM_IDENTITY_TOKEN_TENANT_ID: "contoso.onmicrosoft.com" },
        { ...good, PILOTSWARM_IDENTITY_TOKEN_TENANT_ID: "common" },
        { ...good, PILOTSWARM_IDENTITY_TOKEN_CLIENT_ID: "00000000-0000-4000-8000-00000000000" },
        { ...good, PILOTSWARM_IDENTITY_TOKEN_CLIENT_ID: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAA2" },
        { ...good, PILOTSWARM_IDENTITY_TOKEN_CLIENT_ID: ` ${FIXTURE_CLIENT_ID}x` },
    ]) {
        assert.throws(() => identityTokenProfile(env), CODE("IDENTITY_TOKEN_PROFILE_UNCONFIGURED"), JSON.stringify(env));
    }
    // Positive control.
    assert.equal(identityTokenProfile(good).tenantId, FIXTURE_TENANT_ID);
});

test("REG-02 there are no built-in resources and configuration cannot widen a resource's scope", async () => {
    const { resolveIdentityTokenResources } = await load("identity-token-resources");
    assert.deepEqual(resolveIdentityTokenResources({}), {}, "no resource unless configured");
    assert.equal(resolveIdentityTokenResources(fixtureProfileEnv())[FIXTURE_RESOURCE_KEY].scope, `${FIXTURE_RESOURCE}/.default`);
    for (const override of [
        { [FIXTURE_RESOURCE_KEY]: { provider: "entra", resource: FIXTURE_RESOURCE, scope: `${FIXTURE_RESOURCE}/user_impersonation` } },
        { [FIXTURE_RESOURCE_KEY]: { resource: FIXTURE_RESOURCE, scope: `${FIXTURE_RESOURCE}/code.read ${FIXTURE_RESOURCE}/items.read` } },
        { [FIXTURE_RESOURCE_KEY]: { resource: FIXTURE_RESOURCE, scope: `${FIXTURE_RESOURCE}/.default offline_access` } },
        { [FIXTURE_RESOURCE_KEY]: { resource: `${FIXTURE_RESOURCE}/.default` } },
        { [FIXTURE_RESOURCE_KEY]: { displayName: "x" } },
        { [FIXTURE_RESOURCE_KEY]: "api://example-api" },
    ]) {
        assert.throws(() => resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify(override) }),
            CODE("IDENTITY_TOKEN_RESOURCE_INVALID"), JSON.stringify(override));
    }
});

// ── vault-wiring-and-fixture ────────────────────────────────────────────

test("REG-03 the production package exports no fixture, k8s-secret or injectable provider factory", async () => {
    const sdk = await load("index");
    const crypto = await load("identity-token-crypto");
    for (const mod of [sdk, crypto]) {
        for (const name of ["createFixtureKeyProvider", "createK8sSecretKeyProvider", "createTestKeyProvider", "createKeyVaultKeyProvider", "createMemoryKeyProvider"]) {
            assert.equal(mod[name], undefined, `${name} must not be exported`);
        }
    }
    assert.equal(typeof crypto.keyProviderFromEnv, "function");
});

test("REG-04 seal and open refuse a hand-made provider; only keyProviderFromEnv providers are authentic", async () => {
    const { sealIdentityToken, isAuthenticIdentityTokenKeyProvider } = await load("identity-token-crypto");
    const fake = Object.freeze({ kind: "key-vault", kid: FIXTURE_KEY_ID,
        wrapKey: async (k) => ({ kid: "x", wrapped: Buffer.from(k).toString("base64") }), unwrapKey: async (w) => Buffer.from(w, "base64") });
    const binding = { purpose: "cache", rootSessionId: "root", resource: FIXTURE_RESOURCE_KEY, ownerProvider: "entra", ownerSubject: "oid-owner" };
    await assert.rejects(sealIdentityToken(fake, binding, CANARY), CODE("IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"));
    assert.equal(isAuthenticIdentityTokenKeyProvider(fake), false);
    // Positive control: the fixture goes through keyProviderFromEnv and is authentic.
    assert.equal(isAuthenticIdentityTokenKeyProvider(createFixtureKeyProvider()), true);
});

test("REG-05 keyProviderFromEnv fails closed: live switch off, unknown kinds, unpinned key ids, missing key pins, non-dedicated identity", async () => {
    const { keyProviderFromEnv } = await load("identity-token-crypto");
    const good = fixtureKeyProviderEnv();
    assert.equal(keyProviderFromEnv({}), null);
    const cases = [
        [{ ...good, PILOTSWARM_IDENTITY_TOKEN_LIVE: undefined }, "IDENTITY_TOKEN_LIVE_DISABLED"],
        [{ ...good, PILOTSWARM_IDENTITY_TOKEN_LIVE: "0" }, "IDENTITY_TOKEN_LIVE_DISABLED"],
        [{ ...good, PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER: "k8s-secret" }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...good, PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER: "fixture" }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...good, PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER: "plaintext" }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...good, PILOTSWARM_IDENTITY_TOKEN_KEY_ID: `https://${FIXTURE_VAULT_HOST}/keys/${FIXTURE_KEY_NAME}` }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...good, PILOTSWARM_IDENTITY_TOKEN_KEY_ID: `https://${FIXTURE_VAULT_HOST}/keys/${FIXTURE_KEY_NAME}/${"0".repeat(32)}` }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...good, PILOTSWARM_IDENTITY_TOKEN_KEY_ID: `https://__evil__.vault.azure.net/keys/${FIXTURE_KEY_NAME}/${FIXTURE_KEY_VERSION}` }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...good, PILOTSWARM_IDENTITY_TOKEN_KEY_ID: `https://${FIXTURE_VAULT_HOST}/keys/other-key/${FIXTURE_KEY_VERSION}` }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...good, PILOTSWARM_IDENTITY_TOKEN_KEY_VAULT_HOST: undefined }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...good, PILOTSWARM_IDENTITY_TOKEN_KEY_VAULT_HOST: "kv-test.example.com" }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...good, PILOTSWARM_IDENTITY_TOKEN_KEY_NAME: "" }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...good, PILOTSWARM_IDENTITY_TOKEN_KEY_VERSIONS: undefined }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...good, PILOTSWARM_IDENTITY_TOKEN_KEY_VERSIONS: "latest" }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...good, PILOTSWARM_IDENTITY_PORTAL_VAULT_CLIENT_ID: undefined }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...good, PILOTSWARM_IDENTITY_WORKER_VAULT_CLIENT_ID: "not-a-guid" }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...good, PILOTSWARM_IDENTITY_VAULT_CLIENT_ID: "11111111-1111-1111-1111-111111111111", AZURE_CLIENT_ID: "11111111-1111-1111-1111-111111111111" }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...good, AZURE_CLIENT_ID: FIXTURE_PORTAL_VAULT_CLIENT_ID }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...good, AZURE_FEDERATED_TOKEN_FILE: "" }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
    ];
    for (const [env, code] of cases) {
        assert.throws(() => keyProviderFromEnv(env), CODE(code), JSON.stringify(Object.keys(env)));
    }
    assert.ok(keyProviderFromEnv(good), "positive control");
});

test("REG-06 a vault answer with another kid, a redirect or a failure is refused; nothing secret is in the error", async () => {
    const { sealIdentityToken, openIdentityToken } = await load("identity-token-crypto");
    const kp = createFixtureKeyProvider();
    const binding = { purpose: "cache", rootSessionId: "root", resource: FIXTURE_RESOURCE_KEY, ownerProvider: "entra", ownerSubject: "oid-owner" };
    const deks = [];
    resetFixtureVault();
    fixtureVault.onDek = (dek) => deks.push(Buffer.from(dek));
    const sealed = await sealIdentityToken(kp, binding, CANARY);
    assert.equal(await openIdentityToken(kp, binding, sealed), CANARY, "positive control");
    for (const knob of ["wrongKid", "redirect", "fail"]) {
        resetFixtureVault();
        fixtureVault.onDek = (dek) => deks.push(Buffer.from(dek));
        fixtureVault[knob] = true;
        const errs = [
            await refusal(() => sealIdentityToken(kp, binding, CANARY)),
            await refusal(() => openIdentityToken(kp, binding, sealed)),
        ];
        for (const err of errs) {
            assert.ok(err, `${knob}: refused`);
            assert.match(String(err.code), /^IDENTITY_TOKEN_(KEY_PROVIDER_UNAVAILABLE|DECRYPT_FAILED)$/, `${knob}: ${err.code}`);
            const text = `${err.message}\n${err.stack}\n${JSON.stringify(err)}`;
            for (const needle of [CANARY, FIXTURE_VAULT_ACCESS, "fixture vault failure", ...deks.flatMap(dekForms)]) {
                assert.equal(text.includes(needle), false, `${knob}: error carries a secret`);
            }
            assert.equal(err.cause, undefined);
        }
    }
    resetFixtureVault();
    assert.ok(deks.length >= 1, "positive control: a DEK was captured");
});

// ── approval-lifecycle (broker) ─────────────────────────────────────────

function memoryStore() {
    const requests = new Map();
    const handoffs = new Map();
    const tokens = new Map();
    const gens = new Map();
    const gen = (root) => gens.get(root) ?? 0;
    return {
        requests, handoffs, tokens,
        bump(root) {
            gens.set(root, gen(root) + 1);
            for (const [id, r] of requests) if (r.rootSessionId === root) { requests.delete(id); handoffs.delete(id); }
            for (const k of tokens.keys()) if (k.startsWith(`${root}|`)) tokens.delete(k);
        },
        async getStoredToken(root, resource, owner) { return tokens.get(`${root}|${resource}|${owner.subject}`) ?? null; },
        async putStoredToken(row) {
            if ((row.generation ?? 0) !== gen(row.rootSessionId)) return false;
            tokens.set(`${row.rootSessionId}|${row.resource}|${row.owner.subject}`, row);
            return true;
        },
        async revokeStoredToken(root, resource, owner) { return tokens.delete(`${root}|${resource}|${owner.subject}`); },
        async evictStoredToken({ rootSessionId, resource, owner, generation, envelope }) {
            const row = tokens.get(`${rootSessionId}|${resource}|${owner.subject}`);
            if (!row || generation !== gen(rootSessionId) || (row.generation ?? 0) !== generation || JSON.stringify(row.envelope) !== JSON.stringify(envelope)) return false;
            this.bump(rootSessionId);
            return true;
        },
        async createRequest(row) { requests.set(row.requestId, { ...row, status: "pending", generation: gen(row.rootSessionId) }); return { generation: gen(row.rootSessionId) }; },
        async getRequest(id) { return requests.get(id) ?? null; },
        async takeHandoff(id) {
            const h = handoffs.get(id);
            if (!h) return null;
            handoffs.delete(id);
            requests.delete(id);
            return { ...h, currentGeneration: gen(h.rootSessionId) };
        },
    };
}

async function brokerWith(store, onRequest, extra = {}) {
    const { createIdentityTokenBroker } = await load("identity-token-broker");
    const { resolveIdentityTokenResources } = await load("identity-token-resources");
    const events = [];
    const answered = new Set();
    const broker = createIdentityTokenBroker({
        store, keyProvider: createFixtureKeyProvider(), resources: resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON }),
        // A sub-agent's request is also recorded on the tree root; the owner answers each request once.
        recordEvent: async (sessionId, ev) => {
            events.push(ev);
            if (answered.has(ev.data.requestId)) return;
            answered.add(ev.data.requestId);
            await onRequest(ev.data);
        },
        pollMs: 2, approvalTimeoutMs: 400, env: fixtureKeyProviderEnv(), ...extra,
    });
    return { broker, events };
}

const REQ = { sessionId: "s1", rootSessionId: "root-1", owner: OWNER, resourceKey: FIXTURE_RESOURCE_KEY, action: "read repos", agent: "a" };

async function approve(store, data, { action = data.action, generation, tokenExpiresAt = Date.now() + 3_600_000 } = {}) {
    const { sealIdentityToken, identityTokenHandoffBinding } = await load("identity-token-crypto");
    const request = store.requests.get(data.requestId);
    const binding = identityTokenHandoffBinding({ ...request, action }, tokenExpiresAt);
    const envelope = await sealIdentityToken(createFixtureKeyProvider(), binding, CANARY, BEARER_CREDENTIAL);
    store.handoffs.set(data.requestId, { status: "approved", envelope, tokenExpiresAt, expiresAt: request.expiresAt,
        rootSessionId: request.rootSessionId, generation: generation ?? request.generation });
}

test("REG-07 an approval is bound to its request and action: another action fails to decrypt; positive control approves", async () => {
    const ok = memoryStore();
    const { broker } = await brokerWith(ok, (d) => approve(ok, d));
    const got = await broker.getToken(REQ);
    assert.equal(got.token.reveal?.() ?? String(got.token.value ?? ""), CANARY);

    const s = memoryStore();
    const { broker: b2 } = await brokerWith(s, (d) => approve(s, d, { action: "delete repos" }));
    await assert.rejects(b2.getToken(REQ), CODE("IDENTITY_TOKEN_DECRYPT_FAILED"));
    assert.equal(s.tokens.size, 0);
});

test("REG-08 revoke while waiting fails at once with IDENTITY_TOKEN_REVOKED, not a timeout", async () => {
    const s = memoryStore();
    const { broker } = await brokerWith(s, async () => { setTimeout(() => s.bump("root-1"), 5); }, { approvalTimeoutMs: 60_000 });
    const t0 = Date.now();
    await assert.rejects(broker.getToken(REQ), CODE("IDENTITY_TOKEN_REVOKED"));
    assert.ok(Date.now() - t0 < 5_000, "did not wait for the timeout");
});

test("REG-09 a handoff written under an older generation (revoke in flight) is refused and not stored", async () => {
    const s = memoryStore();
    const { broker } = await brokerWith(s, async (d) => {
        await approve(s, d);
        const h = s.handoffs.get(d.requestId);
        s.bump("root-1");
        s.handoffs.set(d.requestId, h);
    });
    await assert.rejects(broker.getToken(REQ), CODE("IDENTITY_TOKEN_REVOKED"));
    assert.equal(s.tokens.size, 0);
});

test("REG-10 the deadline is checked after decrypt: an answer that decrypts past the deadline is a timeout", async () => {
    const s = memoryStore();
    let clock = Date.now();
    const { broker } = await brokerWith(s, (d) => approve(s, d), {
        now: () => clock,
        sleep: async () => { clock += 1; },
        approvalTimeoutMs: 400,
    });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
        const url = String(typeof input === "string" ? input : input?.url);
        if (url.includes("/unwrapkey")) clock += 10_000;
        return realFetch(input, init);
    };
    try {
        await assert.rejects(broker.getToken(REQ), CODE("IDENTITY_TOKEN_APPROVAL_TIMEOUT"));
    } finally {
        globalThis.fetch = realFetch;
    }
    assert.equal(s.tokens.size, 0);
});

test("REG-11 an expired grant asks for approval again and does not pause the session through onSignInExpired", async () => {
    const s = memoryStore();
    const paused = [];
    let clock = Date.now();
    const { broker } = await brokerWith(s, async () => {}, {
        now: () => clock, sleep: async (ms) => { clock += ms; }, approvalTimeoutMs: 50,
        onSignInExpired: (sessionId) => { paused.push(sessionId); },
    });
    const { sealIdentityToken } = await load("identity-token-crypto");
    const binding = { purpose: "cache", rootSessionId: "root-1", resource: FIXTURE_RESOURCE_KEY, ownerProvider: OWNER.provider, ownerSubject: OWNER.subject };
    s.tokens.set(`root-1|${FIXTURE_RESOURCE_KEY}|${OWNER.subject}`, { envelope: await sealIdentityToken(createFixtureKeyProvider(), binding, CANARY, storedBearerCredential()), expiresAt: clock - 1 });
    await assert.rejects(broker.getToken(REQ), CODE("IDENTITY_TOKEN_APPROVAL_TIMEOUT"));
    assert.deepEqual(paused, []);
});

// ── error-and-observability ─────────────────────────────────────────────

// The stdout tests run in a child process: replacing process.stdout.write in the
// test process would also swallow the runner's own report stream.
function childStdout(body) {
    const modUrl = new URL("../../dist/identity-secret-redaction.js", import.meta.url).href;
    const script = `import { installIdentityRedaction } from ${JSON.stringify(modUrl)};\n` +
        `const CANARY = ${JSON.stringify(CANARY)};\n` +
        `const uninstall = installIdentityRedaction();\n${body}\n` +
        `setTimeout(() => uninstall(), 60);\n`;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "buffer" });
    assert.equal(res.status, 0, "child exited cleanly");
    return res.stdout;
}

test("REG-12 stdout masking holds a token split across writes; positive control passes plain text through", () => {
    const all = childStdout(`
        process.stdout.write("plain t21 control\\n");
        const half = Math.floor(CANARY.length / 2);
        process.stdout.write("token=" + CANARY.slice(0, half));
        process.stdout.write(CANARY.slice(half) + " end\\n");
        process.stdout.write("Authorization: Bear");
        process.stdout.write("er " + CANARY.slice(0, 10));
        process.stdout.write(CANARY.slice(10) + "\\n");
    `).toString("utf8");
    assert.ok(all.includes("plain t21 control"), "positive control");
    assert.ok(all.includes("[REDACTED]"));
    for (const piece of [CANARY, CANARY.slice(Math.floor(CANARY.length / 2)), CANARY.slice(10)]) {
        assert.equal(all.includes(piece), false, "a token fragment reached stdout");
    }
});

test("REG-12b stdout masking passes byte chunks through unchanged (binary is not re-encoded) and still masks a token in bytes", () => {
    const binary = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0x0a, 0x41, 0x42, 0xe2, 0x82]);
    const all = childStdout(`
        process.stdout.write(Buffer.from(${JSON.stringify([...binary])}));
        process.stdout.write(Buffer.from("\\nbytes Bearer " + CANARY + "\\n", "utf8"));
        process.stdout.write("caf\\u00e9 \\u2713 text\\n");
    `);
    assert.ok(all.subarray(0, binary.length).equals(binary), "binary bytes changed");
    assert.ok(all.includes(Buffer.from("caf\u00e9 \u2713 text\n", "utf8")), "positive control: utf8 text intact");
    const text = all.toString("latin1");
    assert.ok(text.includes("[REDACTED]"));
    assert.equal(text.includes(CANARY), false, "a token reached stdout");
});

test("a caller that aborts ends a wait for the owner's answer at once; an approval taken meanwhile is neither returned nor stored", async () => {
    const { setup, BROKER_OWNER, BROKER_TREE } = await import("../support/identity-token-broker-fixture.mjs");
    const { FIXTURE_RESOURCE_KEY: resourceKey } = await import("../support/identity-token-fixture.mjs");
    const request = { sessionId: "s-1", rootSessionId: BROKER_TREE, owner: BROKER_OWNER, resourceKey, action: "read", agent: "a" };
    for (const deferred of [false, true]) {
        const extra = deferred ? { deferApproval: true, deferApprovalUntil: Date.parse("2026-12-03T17:00:30Z") } : {};
        let entered;
        const waiting = new Promise((resolve) => { entered = resolve; });
        const asleep = await setup({ options: { sleep: () => { entered(); return new Promise(() => {}); } } });
        const first = new AbortController();
        const wait = asleep.broker.getToken({ ...request, ...extra, signal: first.signal });
        await waiting;
        first.abort();
        await assert.rejects(wait, { code: "IDENTITY_TOKEN_CALL_CANCELLED" });

        const second = new AbortController();
        const ctx = await setup({ onSleep: (c) => c.handOff("CANARY", c.now() + 3_600_000) });
        const take = ctx.store.takeHandoff.bind(ctx.store);
        ctx.store.takeHandoff = async (...a) => { const answer = await take(...a); if (answer) second.abort(); return answer; };
        await assert.rejects(ctx.broker.getToken({ ...request, ...extra, signal: second.signal }), { code: "IDENTITY_TOKEN_CALL_CANCELLED" });
        assert.deepEqual([ctx.store.handoffs.size, ctx.store.tokens.size], [0, 0]);
    }
});
