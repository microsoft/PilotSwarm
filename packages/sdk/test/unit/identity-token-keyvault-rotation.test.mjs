/**
 * Row 5 proof: envelope encryption with a Key Vault key, through the real Key Vault provider (keyProviderFromEnv)
 * and an offline vault double (test/support/identity-token-fixture.mjs: fetch-level, one RSA key per key version, no
 * real vault or Entra endpoint). Covers wrap and unwrap in the vault with the versioned key id, key rotation (new seals
 * use the active version, older envelopes open with the version that wrapped them), a version removed from the pins,
 * and fail-closed behaviour when the vault cannot be reached. No local key provider exists or is used.
 *
 * Run: node --test test/unit/identity-token-keyvault-rotation.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    fixtureKeyProviderEnv, fixtureVault, resetFixtureVault, FIXTURE_VAULT_HOST, FIXTURE_KEY_NAME, FIXTURE_RESOURCE_KEY,
} from "../support/identity-token-fixture.mjs";

const load = () => import("../../dist/identity-token-crypto.js");
const V1 = "1111aaaa1111aaaa1111aaaa1111aaaa";
const V2 = "2222bbbb2222bbbb2222bbbb2222bbbb";
const kidOf = (version) => `https://${FIXTURE_VAULT_HOST}/keys/${FIXTURE_KEY_NAME}/${version}`;
const CANARY_1 = "CANARY-row5-v1.synthetic-token.sig";
const CANARY_2 = "CANARY-row5-v2.synthetic-token.sig";
const BINDING = Object.freeze({
    purpose: "cache", rootSessionId: "root-row5", resource: FIXTURE_RESOURCE_KEY, ownerProvider: "entra", ownerSubject: "oid-row5",
});

/** The real provider for these pins and this active key version (what a worker builds at startup). */
async function providerFor({ versions, active }) {
    const { keyProviderFromEnv } = await load();
    return keyProviderFromEnv({
        ...fixtureKeyProviderEnv(),
        PILOTSWARM_IDENTITY_TOKEN_KEY_VERSIONS: versions.join(","),
        PILOTSWARM_IDENTITY_TOKEN_KEY_ID: kidOf(active),
    });
}

async function refusal(call) {
    try { await call(); } catch (error) { return error; }
    return null;
}

const vaultOps = () => fixtureVault.vaultCalls.map(({ op, version }) => `${op}:${version}`);

test("KV-R1 seal wraps the data key in the vault with the active versioned key; open unwraps with the envelope's key", async () => {
    const { sealIdentityToken, openIdentityToken } = await load();
    resetFixtureVault();
    const kp = await providerFor({ versions: [V1], active: V1 });
    const envelope = await sealIdentityToken(kp, BINDING, CANARY_1);
    assert.equal(envelope.kid, kidOf(V1), "the envelope records the versioned key id");
    assert.equal(JSON.stringify(envelope).includes(CANARY_1), false, "ciphertext only");
    assert.equal(await openIdentityToken(kp, BINDING, envelope), CANARY_1);
    assert.deepEqual(vaultOps(), [`wrapkey:${V1}`, `unwrapkey:${V1}`], "both operations ran in the vault, on v1");
});

test("KV-R2 rotation: after the active key moves to v2, a v1 envelope still opens with v1 and new seals carry v2", async () => {
    const { sealIdentityToken, openIdentityToken } = await load();
    resetFixtureVault();
    const before = await providerFor({ versions: [V1], active: V1 });
    const old = await sealIdentityToken(before, BINDING, CANARY_1);
    // Rotation: the new version is added to the pins and becomes active; the old one stays pinned.
    const after = await providerFor({ versions: [V1, V2], active: V2 });
    fixtureVault.vaultCalls.length = 0;
    assert.equal(await openIdentityToken(after, BINDING, old), CANARY_1, "the old envelope opens after rotation");
    const fresh = await sealIdentityToken(after, BINDING, CANARY_2);
    assert.equal(fresh.kid, kidOf(V2), "a new seal uses the active version");
    assert.equal(await openIdentityToken(after, BINDING, fresh), CANARY_2);
    assert.deepEqual(vaultOps(), [`unwrapkey:${V1}`, `wrapkey:${V2}`, `unwrapkey:${V2}`],
        "each envelope is unwrapped by the version that wrapped it");
    // The versions are distinct keys: an envelope relabelled to the other version does not open.
    const relabelled = { ...fresh, kid: kidOf(V1) };
    const err = await refusal(() => openIdentityToken(after, BINDING, relabelled));
    assert.equal(err?.code, "IDENTITY_TOKEN_DECRYPT_FAILED");
    assert.equal(err.status, 403);
});

test("KV-R3 a version removed from the pins: its envelopes are refused before any vault call", async () => {
    const { sealIdentityToken, openIdentityToken } = await load();
    resetFixtureVault();
    const old = await sealIdentityToken(await providerFor({ versions: [V1], active: V1 }), BINDING, CANARY_1);
    const retired = await providerFor({ versions: [V2], active: V2 });
    fixtureVault.vaultCalls.length = 0;
    const err = await refusal(() => openIdentityToken(retired, BINDING, old));
    assert.equal(err?.code, "IDENTITY_TOKEN_DECRYPT_FAILED");
    assert.equal(err.status, 403);
    assert.equal(String(err.message).includes(CANARY_1), false);
    assert.deepEqual(vaultOps(), [], "no unwrapkey for a version that is no longer pinned");
});

test("KV-R4 the vault is unreachable: seal fails 503 with no envelope, open fails 403 with no token; nothing falls back", async () => {
    const { sealIdentityToken, openIdentityToken } = await load();
    resetFixtureVault();
    const kp = await providerFor({ versions: [V1, V2], active: V2 });
    const stored = await sealIdentityToken(kp, BINDING, CANARY_2);
    for (const knob of ["down", "fail"]) {
        resetFixtureVault();
        fixtureVault[knob] = true;
        let sealed;
        const sealErr = await refusal(async () => { sealed = await sealIdentityToken(kp, BINDING, CANARY_1); });
        assert.equal(sealed, undefined, `${knob}: no envelope`);
        assert.equal(sealErr?.code, "IDENTITY_TOKEN_KEY_PROVIDER_UNAVAILABLE", `${knob}: seal ${sealErr?.code}`);
        assert.equal(sealErr.status, 503);
        let opened;
        const openErr = await refusal(async () => { opened = await openIdentityToken(kp, BINDING, stored); });
        assert.equal(opened, undefined, `${knob}: no token`);
        assert.equal(openErr?.code, "IDENTITY_TOKEN_DECRYPT_FAILED", `${knob}: open ${openErr?.code}`);
        assert.equal(openErr.status, 403);
        for (const err of [sealErr, openErr]) {
            const text = `${err.message}\n${err.stack}\n${JSON.stringify(err)}`;
            assert.equal(text.includes(CANARY_1) || text.includes(CANARY_2), false, `${knob}: no token in the error`);
            assert.equal(err.cause, undefined);
        }
        assert.deepEqual(vaultOps(), [`wrapkey:${V2}`, `unwrapkey:${V2}`], `${knob}: only the vault was tried, once each`);
    }
    resetFixtureVault();
    assert.equal(await openIdentityToken(kp, BINDING, stored), CANARY_2, "recovers once the vault answers again");
});

test("KV-R5 after rotation, a vault answer naming another key version is refused", async () => {
    const { sealIdentityToken, openIdentityToken } = await load();
    resetFixtureVault();
    const kp = await providerFor({ versions: [V1, V2], active: V2 });
    const old = await sealIdentityToken(await providerFor({ versions: [V1], active: V1 }), BINDING, CANARY_1);
    fixtureVault.wrongKid = true;
    const openErr = await refusal(() => openIdentityToken(kp, BINDING, old));
    assert.equal(openErr?.code, "IDENTITY_TOKEN_DECRYPT_FAILED");
    const sealErr = await refusal(() => sealIdentityToken(kp, BINDING, CANARY_2));
    assert.equal(sealErr?.code, "IDENTITY_TOKEN_KEY_PROVIDER_UNAVAILABLE");
    resetFixtureVault();
});
