/**
 * Identity sessions — envelope encryption for user tokens.
 *
 * A stamp key (KeyProvider) wraps a per-value data key; the data key encrypts
 * with AES-256-GCM. The binding (purpose, tree, resource, owner) is the GCM
 * associated data, so a value copied to another tree, resource or owner fails
 * to decrypt. Only the Key Vault provider is selectable from settings; the
 * in-memory fixture provider exists for synthetic-canary tests only
 * (no live token on a Kubernetes Secret-backed key).
 *
 * Run: node --test test/unit/identity-token-crypto.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createFixtureKeyProvider, fixtureVault, resetFixtureVault, FIXTURE_VAULT_ACCESS, FIXTURE_KEY_ID } from "../support/identity-token-fixture.mjs";

const load = () => import("../../dist/identity-token-crypto.js");
const KEY = crypto.randomBytes(32).toString("base64");
const CANARY = "CANARY-eyJ0eXAiOiJKV1Qi.s2-canary-token.sig";
const BINDING = Object.freeze({
    purpose: "cache",
    rootSessionId: "root-1",
    resource: "example-api",
    ownerProvider: "entra",
    ownerSubject: "oid-alice",
});

async function testProvider() {
    resetFixtureVault();
    return createFixtureKeyProvider();
}

test("seal/open round-trips and the envelope never holds the plaintext", async () => {
    const { sealIdentityToken, openIdentityToken } = await load();
    const kp = await testProvider();
    const env = await sealIdentityToken(kp, BINDING, CANARY);
    const json = JSON.stringify(env);
    assert.equal(json.includes(CANARY), false, "ciphertext only");
    assert.equal(json.includes("s2-canary-token"), false);
    assert.equal(env.alg, "A256GCM");
    assert.equal(typeof env.kid, "string");
    assert.equal(await openIdentityToken(kp, BINDING, env), CANARY);
});

test("a value copied to another tree, resource, owner or purpose fails to decrypt", async () => {
    const { sealIdentityToken, openIdentityToken } = await load();
    const kp = await testProvider();
    const env = await sealIdentityToken(kp, BINDING, CANARY);
    for (const change of [
        { rootSessionId: "root-2" },
        { resource: "other-api" },
        { ownerSubject: "oid-bob" },
        { ownerProvider: "dev" },
        { purpose: "handoff" },
    ]) {
        await assert.rejects(
            () => openIdentityToken(kp, { ...BINDING, ...change }, env),
            // A cache envelope opened as a handoff lacks the request binding: refused before any decrypt.
            (err) => (err?.code === "IDENTITY_TOKEN_DECRYPT_FAILED" || (change.purpose === "handoff" && err?.code === "IDENTITY_TOKEN_BINDING_INVALID"))
                && !String(err.message).includes(CANARY),
            JSON.stringify(change),
        );
    }
});

test("a tampered ciphertext or wrapped key fails to decrypt", async () => {
    const { sealIdentityToken, openIdentityToken } = await load();
    const kp = await testProvider();
    const env = await sealIdentityToken(kp, BINDING, CANARY);
    const flip = (b64) => {
        const buf = Buffer.from(b64, "base64");
        buf[0] ^= 0x01;
        return buf.toString("base64");
    };
    for (const field of ["ct", "tag", "iv", "wk"]) {
        await assert.rejects(
            () => openIdentityToken(kp, BINDING, { ...env, [field]: flip(env[field]) }),
            (err) => err?.code === "IDENTITY_TOKEN_DECRYPT_FAILED",
            field,
        );
    }
});

test("each seal uses a fresh data key and IV", async () => {
    const { sealIdentityToken } = await load();
    const kp = await testProvider();
    const a = await sealIdentityToken(kp, BINDING, CANARY);
    const b = await sealIdentityToken(kp, BINDING, CANARY);
    assert.notEqual(a.iv, b.iv);
    assert.notEqual(a.wk, b.wk);
    assert.notEqual(a.ct, b.ct);
});

test("only key-vault is selectable from settings: k8s-secret and fixture are refused; there is no test-stamp switch", async () => {
    const mod = await load();
    assert.equal(mod.createK8sSecretKeyProvider, undefined, "the k8s-secret provider is removed");
    assert.equal(mod.IDENTITY_TEST_STAMP_ENV, undefined, "no test-stamp setting is exported");
    for (const kind of ["k8s-secret", "fixture", "memory", "Key-Vault"]) {
        assert.throws(
            () => mod.keyProviderFromEnv({
                PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER: kind,
                PILOTSWARM_IDENTITY_TOKEN_KEY: KEY,
            }),
            (err) => err?.code === "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED" && !String(err.message).includes(KEY),
            kind,
        );
    }
});

test("production exports no fixture or injectable provider; only keyProviderFromEnv builds an authentic one", async () => {
    const mod = await load();
    assert.equal(mod.createFixtureKeyProvider, undefined);
    assert.equal(mod.createKeyVaultKeyProvider, undefined);
    const fake = { kind: "key-vault", kid: FIXTURE_KEY_ID, wrapKey: async (k) => ({ kid: FIXTURE_KEY_ID, wrapped: k.toString("base64") }), unwrapKey: async (w) => Buffer.from(w, "base64") };
    assert.equal(mod.isAuthenticIdentityTokenKeyProvider(fake), false);
    await assert.rejects(() => mod.sealIdentityToken(fake, BINDING, CANARY), (err) => err?.code === "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED");
    assert.equal(mod.isAuthenticIdentityTokenKeyProvider(await testProvider()), true);
});

test("no key provider configured answers null; an unknown kind is refused", async () => {
    const { keyProviderFromEnv } = await load();
    assert.equal(keyProviderFromEnv({}), null);
    assert.throws(
        () => keyProviderFromEnv({ PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER: "plaintext" }),
        (err) => err?.code === "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED",
    );
    assert.throws(
        () => keyProviderFromEnv({ PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER: "key-vault" }),
        (err) => err?.code === "IDENTITY_TOKEN_LIVE_DISABLED",
        "key-vault fails closed while the live switch is off",
    );
});

test("the Key Vault key provider wraps and unwraps through the configured vault key, never locally", async () => {
    const { sealIdentityToken, openIdentityToken } = await load();
    const kp = await testProvider();
    assert.equal(kp.kind, "key-vault");
    assert.equal(kp.kid, FIXTURE_KEY_ID);
    const env = await sealIdentityToken(kp, BINDING, CANARY);
    assert.equal(env.kid, FIXTURE_KEY_ID);
    assert.equal(await openIdentityToken(kp, BINDING, env), CANARY);
    assert.ok(fixtureVault.calls.includes("wrapkey"), "wrapkey called");
    assert.ok(fixtureVault.calls.includes("unwrapkey"), "unwrapkey called");
    assert.equal(JSON.stringify(env).includes(FIXTURE_VAULT_ACCESS), false);
});
