/**
 * TEST-ONLY identity token key provider.
 *
 * Production code has no fixture and no injection point: the only authentic
 * provider comes from keyProviderFromEnv (live switch on, configured key pins,
 * the dedicated vault identity). This module builds exactly that provider with
 * synthetic settings and answers its Entra and Key Vault calls in process: a
 * local RSA key does wrapkey/unwrapkey (RSA-OAEP-256) and the vault access
 * token is a fixed synthetic string. No real vault or Entra endpoint is
 * reached. Synthetic values and canaries only.
 *
 * Knobs (fixtureVault): wrongKid (answer with another key version), redirect
 * (answer 302), fail (answer 500), down (the vault host is unreachable: fetch
 * rejects), onDek (sees each plaintext data key the vault wraps, so a test can
 * scan sinks for it). Each key version has its own RSA key, as in a vault
 * (a key wrapped by one version cannot be unwrapped by another); vaultCalls
 * records each vault operation with the key version it named.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import * as cryptoModule from "../../dist/identity-token-crypto.js";
import { registerBuiltinDelegatedCredentialProviders } from "../../dist/identity-providers/index.js";
import { identityTokenTargetBinding, resolveIdentityTokenResources } from "../../dist/identity-token-resources.js";

// What a worker does at startup: the built-in providers are registered in the default registry.
registerBuiltinDelegatedCredentialProviders(undefined, {
    PILOTSWARM_IDENTITY_CREDENTIAL_PROVIDERS: "entra",
});

// Namespace import, so a build without these exports makes the tests fail by
// assertion (failing-first evidence) rather than at module link time.
const missing = (name) => () => assert.fail(`identity-token-crypto does not export ${name}`);
const keyProviderFromEnv = cryptoModule.keyProviderFromEnv ?? missing("keyProviderFromEnv");
export const identityTokenHandoffBinding = cryptoModule.identityTokenHandoffBinding ?? missing("identityTokenHandoffBinding");

/** Obviously fake deployment values. */
export const FIXTURE_TENANT_ID = "11111111-1111-1111-1111-111111111111";
export const FIXTURE_CLIENT_ID = "22222222-2222-2222-2222-222222222222";
export const FIXTURE_PORTAL_VAULT_CLIENT_ID = "33333333-3333-3333-3333-333333333333";
export const FIXTURE_WORKER_VAULT_CLIENT_ID = "44444444-4444-4444-4444-444444444444";
/** A fictional user-token resource: what a deployment names in PILOTSWARM_IDENTITY_TOKEN_RESOURCES. */
export const FIXTURE_RESOURCE_KEY = "example-api";
export const FIXTURE_RESOURCE = "api://example-api";
/** Credential metadata of an Entra bearer grant, as the portal seals it and the broker returns it. */
export const BEARER_CREDENTIAL = Object.freeze({ version: 1, provider: "entra", kind: "bearer" });
export const FIXTURE_RESOURCE_HOST = "api.example.test";
export const FIXTURE_RESOURCES_JSON = JSON.stringify({ [FIXTURE_RESOURCE_KEY]: { provider: "entra", displayName: "Example API", resource: FIXTURE_RESOURCE } });
/** Credential metadata of a stored Entra bearer grant: it also names the target it was approved for. */
export function storedBearerCredential(resourceKey = FIXTURE_RESOURCE_KEY, resourcesJson = FIXTURE_RESOURCES_JSON) {
    registerBuiltinDelegatedCredentialProviders();
    const resource = resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: resourcesJson })[resourceKey];
    return { ...BEARER_CREDENTIAL, target: identityTokenTargetBinding(resource) };
}
export const FIXTURE_VAULT_HOST = "test-vault.vault.azure.net";
export const FIXTURE_KEY_NAME = "test-token-kek";
export const FIXTURE_KEY_VERSION = "0123456789abcdef0123456789abcdef";
export const FIXTURE_KEY_ID = `https://${FIXTURE_VAULT_HOST}/keys/${FIXTURE_KEY_NAME}/${FIXTURE_KEY_VERSION}`;

/** The required profile and key settings (no secret), with fake values. */
export function fixtureProfileEnv() {
    return {
        PILOTSWARM_IDENTITY_CREDENTIAL_PROVIDERS: "entra",
        PILOTSWARM_IDENTITY_TOKEN_TENANT_ID: FIXTURE_TENANT_ID,
        PILOTSWARM_IDENTITY_TOKEN_CLIENT_ID: FIXTURE_CLIENT_ID,
        PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON,
        PILOTSWARM_IDENTITY_TOKEN_KEY_VAULT_HOST: FIXTURE_VAULT_HOST,
        PILOTSWARM_IDENTITY_TOKEN_KEY_NAME: FIXTURE_KEY_NAME,
        PILOTSWARM_IDENTITY_TOKEN_KEY_VERSIONS: FIXTURE_KEY_VERSION,
        PILOTSWARM_IDENTITY_PORTAL_VAULT_CLIENT_ID: FIXTURE_PORTAL_VAULT_CLIENT_ID,
        PILOTSWARM_IDENTITY_WORKER_VAULT_CLIENT_ID: FIXTURE_WORKER_VAULT_CLIENT_ID,
    };
}
export const FIXTURE_VAULT_ACCESS = "fixture-vault-access";

export const fixtureVault = { wrongKid: false, redirect: false, fail: false, down: false, onDek: null, calls: [], vaultCalls: [] };

export function resetFixtureVault() {
    fixtureVault.wrongKid = false;
    fixtureVault.redirect = false;
    fixtureVault.fail = false;
    fixtureVault.down = false;
    fixtureVault.onDek = null;
    fixtureVault.calls.length = 0;
    fixtureVault.vaultCalls.length = 0;
}

/** One RSA key pair per key version (by the version segment of the key id), made on first use. */
const versionKeys = new Map();
function keyForVersion(version) {
    let pair = versionKeys.get(version);
    if (!pair) versionKeys.set(version, pair = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }));
    return pair;
}
let installed = false;
let tokenFile = null;

function json(status, body) {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function install() {
    if (installed) return;
    installed = true;
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
        const url = String(typeof input === "string" ? input : input?.url ?? input);
        let parsed;
        try { parsed = new URL(url); } catch { return original(input, init); }
        if (parsed.hostname === "login.microsoftonline.com" && parsed.pathname.endsWith("/oauth2/v2.0/token")) {
            fixtureVault.calls.push("token");
            if (fixtureVault.redirect) return new Response(null, { status: 302, headers: { location: "https://example.invalid/" } });
            return json(200, { access_token: FIXTURE_VAULT_ACCESS, expires_in: 3600, token_type: "Bearer" });
        }
        if (parsed.hostname === FIXTURE_VAULT_HOST) {
            const op = parsed.pathname.split("/").pop();
            fixtureVault.calls.push(op);
            const version = parsed.pathname.split("/").at(-2);
            fixtureVault.vaultCalls.push({ op, version });
            if (fixtureVault.down) throw new TypeError("fetch failed");
            if (fixtureVault.redirect) return new Response(null, { status: 302, headers: { location: "https://example.invalid/" } });
            if (fixtureVault.fail) return json(500, { error: { code: "Fixture", message: "fixture vault failure" } });
            const kid = `${parsed.origin}${parsed.pathname.slice(0, parsed.pathname.lastIndexOf("/"))}`;
            const answerKid = fixtureVault.wrongKid ? kid.replace(/[0-9a-f]{32}$/, "0".repeat(32)) : kid;
            const value = Buffer.from(JSON.parse(String(init.body ?? "{}")).value ?? "", "base64url");
            const oaep = { padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" };
            const rsa = keyForVersion(version);
            if (op === "wrapkey") {
                if (typeof fixtureVault.onDek === "function") fixtureVault.onDek(Buffer.from(value));
                return json(200, { kid: answerKid, value: crypto.publicEncrypt({ key: rsa.publicKey, ...oaep }, value).toString("base64url") });
            }
            if (op === "unwrapkey") {
                let out;
                try { out = crypto.privateDecrypt({ key: rsa.privateKey, ...oaep }, value); } catch { return json(400, { error: { code: "BadParameter" } }); }
                return json(200, { kid: answerKid, value: out.toString("base64url") });
            }
            return json(404, {});
        }
        return original(input, init);
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idtok-fixture-"));
    tokenFile = path.join(dir, "federated-token");
    fs.writeFileSync(tokenFile, "synthetic-federated-assertion", { mode: 0o600 });
}

/** The settings a trusted worker would set, with synthetic values. */
export function fixtureKeyProviderEnv() {
    install();
    return {
        ...fixtureProfileEnv(),
        PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER: "key-vault",
        PILOTSWARM_IDENTITY_TOKEN_LIVE: "1",
        PILOTSWARM_IDENTITY_TOKEN_KEY_ID: FIXTURE_KEY_ID,
        PILOTSWARM_IDENTITY_VAULT_CLIENT_ID: FIXTURE_WORKER_VAULT_CLIENT_ID,
        AZURE_CLIENT_ID: FIXTURE_WORKER_VAULT_CLIENT_ID,
        AZURE_TENANT_ID: FIXTURE_TENANT_ID,
        AZURE_FEDERATED_TOKEN_FILE: tokenFile,
    };
}

/** The settings a trusted portal would set: its own vault identity and the Entra sign-in tenant (synthetic). */
export function fixturePortalEnv() {
    return {
        ...fixtureKeyProviderEnv(),
        PILOTSWARM_IDENTITY_VAULT_CLIENT_ID: FIXTURE_PORTAL_VAULT_CLIENT_ID,
        AZURE_CLIENT_ID: FIXTURE_PORTAL_VAULT_CLIENT_ID,
        PORTAL_AUTH_ENTRA_TENANT_ID: FIXTURE_TENANT_ID,
    };
}

/** An authentic provider (built by keyProviderFromEnv) whose vault is the in-process fake. */
export function createFixtureKeyProvider() {
    return keyProviderFromEnv(fixtureKeyProviderEnv());
}

/** Release the fixture's process-wide fetch and temporary assertion if this case installed them. */
export function scopedFixtureKeyProviderEnv(resources) {
    if (installed) return fixtureKeyProviderEnv();
    const previous = globalThis.fetch;
    resources.defer(() => {
        globalThis.fetch = previous;
        installed = false;
        if (tokenFile) {
            fs.unlinkSync(tokenFile);
            fs.rmdirSync(path.dirname(tokenFile));
            tokenFile = null;
        }
    });
    return fixtureKeyProviderEnv();
}
