/**
 * DEFAULT-ID gate 3 seams (plan revision 7): configureServiceCredential(credential) and the store migration entry points.
 *
 * - The configured TokenCredential is the one the three service sites use: the managed-identity blob store
 *   (createSessionBlobStore), the PostgreSQL pool's AAD password callback (buildPgPoolConfig) and Foundry's bearer
 *   token provider. Unset, they keep DefaultAzureCredential.
 * - Startup only: once any of the three sites has obtained its credential, configuring refuses (SERVICE_CREDENTIAL_SEALED).
 * - The user-tree guard runs before each use: inside runInIdentityTree the site refuses with
 *   IDENTITY_STAMP_CREDENTIAL_REFUSED and the credential's getToken is never called.
 * - The SDK exports the store lifecycle's operator entry points (initializeNewStore, migrateStore), not the internal
 *   migrator runCmsMigrations (commit 4, plan rev 7: only the explicit migration changes an existing store).
 *
 * No network: credentials are stubs; DefaultAzureCredential is only constructed, never asked for a token.
 *
 * Run: node --test test/unit/service-credential.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { DefaultAzureCredential } from "@azure/identity";
import * as sdk from "../../dist/index.js";
import * as cmsMigrator from "../../dist/cms-migrator.js";
import * as storeLifecycle from "../../dist/store-lifecycle.js";
import { _setPgAadCredentialForTests, buildPgPoolConfig, POSTGRES_AAD_SCOPE } from "../../dist/pg-pool-factory.js";
const PG_ENTRA_AUDIENCE = "https://ossrdbms-aad.database.windows.net/.default";
import { _setFoundryAadCredentialForTests, foundryBearerTokenProvider, FOUNDRY_AAD_SCOPE } from "../../dist/foundry-credentials.js";
import { createSessionBlobStore } from "../../dist/blob-store.js";
import { runInIdentityTree } from "../../dist/identity-stamp-guard.js";

// The module the change adds; absent before it (each test then fails on its own, not the whole file).
const internal = await import("../../dist/service-credential.js").catch(() => ({}));

const PG_URL = "postgresql://worker-role@pg.example.invalid:5432/pilotswarm?sslmode=require";
const BLOB_ENV = Object.freeze({ PILOTSWARM_BLOB_USE_MANAGED_IDENTITY: "1", AZURE_STORAGE_ACCOUNT_URL: "https://unittest.blob.core.windows.net" });

function fresh(t) {
    const reset = () => {
        internal._resetServiceCredentialForTests?.();
        _setPgAadCredentialForTests(null);
        _setFoundryAadCredentialForTests(null);
    };
    reset();
    t.after(reset);
}

function spyCredential(token = "stub-token") {
    const calls = [];
    return {
        calls,
        credential: { getToken: async (scope) => { calls.push(scope); return { token, expiresOnTimestamp: Date.now() + 3_600_000 }; } },
    };
}

function configure(credential) {
    assert.equal(typeof sdk.configureServiceCredential, "function", "configureServiceCredential is exported from the SDK");
    return sdk.configureServiceCredential(credential);
}

function code(fn) {
    try { fn(); } catch (error) { return error.code ?? String(error); }
    return null;
}

async function rejection(fn) {
    try { await fn(); } catch (error) { return error.code ?? String(error); }
    return null;
}

test("SC-01 the PostgreSQL pool's AAD password callback uses the configured service credential", async (t) => {
    fresh(t);
    const spy = spyCredential("pg-token");
    configure(spy.credential);
    const config = buildPgPoolConfig({ connectionString: PG_URL, useManagedIdentity: true });
    assert.equal(await config.password(), "pg-token");
    assert.ok(POSTGRES_AAD_SCOPE, "pg-pool-factory exports its Entra scope");
    assert.deepEqual(spy.calls, [POSTGRES_AAD_SCOPE]);
    // Pinned independently of the source constant: the public Azure Database for PostgreSQL Entra audience.
    assert.equal(spy.calls[0], PG_ENTRA_AUDIENCE);
});

test("SC-02 Foundry's bearer token provider uses the configured service credential", async (t) => {
    fresh(t);
    const spy = spyCredential("foundry-token");
    configure(spy.credential);
    assert.equal(await foundryBearerTokenProvider()(), "foundry-token");
    assert.deepEqual(spy.calls, [FOUNDRY_AAD_SCOPE]);
});

test("SC-03 the managed-identity blob store uses the configured service credential", (t) => {
    fresh(t);
    const spy = spyCredential("blob-token");
    configure(spy.credential);
    const store = createSessionBlobStore({ ...BLOB_ENV });
    assert.ok(store, "the blob store is built");
    assert.equal(store.containerClient.credential, spy.credential, "the container client authenticates with the configured credential");
    assert.deepEqual(spy.calls, [], "building the store asks for no token");
});

test("SC-04 unset, the service credential stays DefaultAzureCredential (constructed, never asked for a token)", (t) => {
    fresh(t);
    assert.equal(typeof internal.serviceCredential, "function", "the sites read the credential through serviceCredential()");
    assert.ok(internal.serviceCredential("test") instanceof DefaultAzureCredential, "default is DefaultAzureCredential");
    internal._resetServiceCredentialForTests();
    const store = createSessionBlobStore({ ...BLOB_ENV });
    assert.ok(store.containerClient.credential instanceof DefaultAzureCredential, "the blob store's default credential");
});

test("SC-05 configureServiceCredential validates its argument", (t) => {
    for (const bad of [undefined, null, "token", 7, {}, { getToken: "x" }, [], () => {}]) {
        fresh(t);
        assert.equal(code(() => configure(bad)), "SERVICE_CREDENTIAL_INVALID", String(bad));
    }
    fresh(t);
    configure(spyCredential().credential);
    assert.equal(code(() => configure(spyCredential().credential)), "SERVICE_CREDENTIAL_INVALID", "configured twice");
});

test("SC-06 configureServiceCredential after any site obtained its credential is SERVICE_CREDENTIAL_SEALED", async (t) => {
    fresh(t);
    buildPgPoolConfig({ connectionString: PG_URL, useManagedIdentity: true });
    assert.equal(code(() => configure(spyCredential().credential)), "SERVICE_CREDENTIAL_SEALED", "after the pg pool");

    fresh(t);
    createSessionBlobStore({ ...BLOB_ENV });
    assert.equal(code(() => configure(spyCredential().credential)), "SERVICE_CREDENTIAL_SEALED", "after the blob store");

    fresh(t);
    // The Foundry site obtains its credential at its first token request; stub the default so nothing reaches Azure.
    const fallback = spyCredential("default");
    assert.equal(typeof internal._setDefaultServiceCredentialFactoryForTests, "function");
    internal._setDefaultServiceCredentialFactoryForTests(() => fallback.credential);
    assert.equal(await foundryBearerTokenProvider()(), "default");
    assert.equal(code(() => configure(spyCredential().credential)), "SERVICE_CREDENTIAL_SEALED", "after Foundry");

    // A connection-string pool and a connection-string blob store obtain no credential: configuring still works.
    fresh(t);
    buildPgPoolConfig({ connectionString: "postgresql://u:p@pg.example.invalid:5432/db", useManagedIdentity: false });
    assert.equal(code(() => configure(spyCredential().credential)), null);
});

test("SC-07 the user-tree guard runs before each use: refused in a Run-as-me tree, getToken never called", async (t) => {
    fresh(t);
    const spy = spyCredential();
    configure(spy.credential);
    // Built at startup, outside any tree; the worker's own connections keep authenticating.
    const config = buildPgPoolConfig({ connectionString: PG_URL, useManagedIdentity: true });
    assert.equal(await rejection(() => runInIdentityTree("s-user", () => config.password())), "IDENTITY_STAMP_CREDENTIAL_REFUSED", "pg pool");
    assert.equal(await rejection(() => runInIdentityTree("s-user", () => foundryBearerTokenProvider()())), "IDENTITY_STAMP_CREDENTIAL_REFUSED", "foundry");
    assert.equal(code(() => runInIdentityTree("s-user", () => createSessionBlobStore({ ...BLOB_ENV }))), "IDENTITY_STAMP_CREDENTIAL_REFUSED", "blob store");
    assert.deepEqual(spy.calls, [], "no getToken call from inside the tree");
    assert.equal(await config.password(), "stub-token", "outside the tree the same pool callback works");
    assert.ok(POSTGRES_AAD_SCOPE, "pg-pool-factory exports its Entra scope");
    assert.deepEqual(spy.calls, [POSTGRES_AAD_SCOPE]);
    // Pinned independently of the source constant: the public Azure Database for PostgreSQL Entra audience.
    assert.equal(spy.calls[0], PG_ENTRA_AUDIENCE);
});

test("SC-08 the SDK exports the store lifecycle's entry points, not the internal migrator", () => {
    assert.equal(sdk.initializeNewStore, storeLifecycle.initializeNewStore);
    assert.equal(sdk.migrateStore, storeLifecycle.migrateStore);
    assert.equal(typeof cmsMigrator.runCmsMigrations, "function", "the internal migrator exists");
    assert.equal(sdk.runCmsMigrations, undefined, "the internal migrator is not exported");
});
