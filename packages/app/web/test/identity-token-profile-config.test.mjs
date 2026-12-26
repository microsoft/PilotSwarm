/**
 * Identity sessions — the portal checks the complete token profile before it seals.
 *
 * Submit needs every token setting where the portal seals: the live switch, the key provider, the tenant and
 * client, the token resources, the vault key pins and the portal's vault identity. The portal's
 * Entra sign-in tenant must be the token profile's tenant. A missing or invalid setting refuses with a fixed
 * code before any vault call or handoff write, also when the key provider was built earlier with good settings.
 *
 * Run: node --test web/test/identity-token-profile-config.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { useRunAsMeRegistry } from "../../../sdk/test/helpers/identity-registry.mjs";
import * as jose from "jose";
import { PortalRuntime } from "../runtime.js";
import { identityTokenTargetBinding } from "pilotswarm-sdk";
import {
    createFixtureKeyProvider,
    fixtureVault,
    resetFixtureVault,
    FIXTURE_TENANT_ID,
    FIXTURE_CLIENT_ID,
    FIXTURE_RESOURCE_KEY,
    FIXTURE_RESOURCE,
    fixtureProfileEnv,
    fixturePortalEnv,
} from "../../../sdk/test/support/identity-token-fixture.mjs";

Object.assign(process.env, fixtureProfileEnv());
// The deployment registers user (Run-as-me).
useRunAsMeRegistry();

const TENANT = FIXTURE_TENANT_ID;
const KEY = FIXTURE_RESOURCE_KEY;
const API = FIXTURE_RESOURCE;
const RESOURCES = { [KEY]: { provider: "entra", key: KEY, resource: API, audiences: [API, "https://api.example.test"], scope: `${API}/.default` } };
const ALICE = { provider: "entra", subject: "oid-alice" };
const as = (p) => ({ principal: { ...p, tenantId: TENANT, oid: p.subject, tid: TENANT }, authorization: { role: "user" } });
const NOW = Date.UTC(2026, 11, 3, 17, 0, 0);
const OTHER_TENANT = "ffffffff-ffff-ffff-ffff-ffffffffff00";

const { publicKey, privateKey } = await jose.generateKeyPair("RS256");
const kp = createFixtureKeyProvider();

async function mint() {
    const iat = Math.floor(NOW / 1000);
    return new jose.SignJWT({
        aud: API, tid: TENANT, oid: ALICE.subject, scp: "items.read items.write", ver: "1.0",
        iss: `https://sts.windows.net/${TENANT}/`, iat, nbf: iat, exp: iat + 3600, appid: FIXTURE_CLIENT_ID,
    }).setProtectedHeader({ alg: "RS256", kid: "k1" }).sign(privateKey);
}

const REQUEST = { sessionId: "ida", rootSessionId: "ida", resource: KEY, owner: ALICE, status: "pending", requestedScope: RESOURCES[KEY].scope,
    targetBinding: identityTokenTargetBinding(RESOURCES[KEY]), action: "read repos", expiresAt: Date.now() + 600_000, generation: 0 };

function fixture(env) {
    const handoffs = [];
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime.authz = { ...runtime.authz, enforce: false, adminScope: "unrestricted", systemVisibility: "read", defaultVisibility: "private" };
    runtime.identityTokens = { diagnosticsFetchJwks: async () => ({ keys: [] }), keyResolver: async () => publicKey, now: () => NOW, resources: RESOURCES, keyProvider: kp,
        authProviderId: "entra", env };
    runtime.transport = {
        getSessionAccess: async (id) => (id === "ida" ? {
            rootSessionId: "ida", isSystem: false, systemVisibility: null, visibility: "private", viewerIsOwner: true,
            owner: { ...ALICE }, viewerShareAccess: null, identityMode: "user", identityOwner: { ...ALICE }, viewerIsIdentityOwner: true,
        } : null),
        getSessionIdentity: async () => ({ mode: "user", ...ALICE, rootSessionId: "ida" }),
        getSessionIdentities: async (ids) => new Map(ids.map((id) => [id, { mode: "user", ...ALICE, rootSessionId: "ida" }])),
        recordAuthzAudit: async () => {},
        getIdentityTokenRequest: async (requestId) => (requestId === "r-1" ? { ...REQUEST, requestId } : null),
        writeIdentityTokenHandoff: async (row) => { handoffs.push(row); return { ok: true }; },
        getIdentityTokenStopState: async () => ({ stopped: false, generation: 0 }),
        revokeIdentityTokens: async () => ({ marked: true, rootSessionIds: [] }),
        mgmt: { getSessionIdentity: async () => ({ mode: "user", ...ALICE, rootSessionId: "ida" }) },
    };
    return { runtime, handoffs };
}

async function submit(env, requestId = "r-1") {
    resetFixtureVault();
    const { runtime, handoffs } = fixture(env);
    let res; let err;
    try { res = await runtime.call("submitIdentityToken", { sessionId: "ida", requestId, action: "read repos", token: await mint() }, as(ALICE)); }
    catch (e) { err = e; }
    return { res, err, handoffs, vault: [...fixtureVault.calls] };
}

const PARTIAL = [
    ["tenant missing", { PILOTSWARM_IDENTITY_TOKEN_TENANT_ID: undefined }, "IDENTITY_TOKEN_PROFILE_UNCONFIGURED", 503],
    ["client missing", { PILOTSWARM_IDENTITY_TOKEN_CLIENT_ID: undefined }, "IDENTITY_TOKEN_PROFILE_UNCONFIGURED", 503],
    ["live off", { PILOTSWARM_IDENTITY_TOKEN_LIVE: "0" }, "IDENTITY_TOKEN_LIVE_DISABLED", 503],
    ["key provider missing", { PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER: undefined }, "IDENTITY_TOKEN_KEY_PROVIDER_MISSING", 503],
    ["vault host missing", { PILOTSWARM_IDENTITY_TOKEN_KEY_VAULT_HOST: undefined }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED", 500],
    ["key name missing", { PILOTSWARM_IDENTITY_TOKEN_KEY_NAME: undefined }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED", 500],
    ["key versions empty entry", { PILOTSWARM_IDENTITY_TOKEN_KEY_VERSIONS: "0123456789abcdef0123456789abcdef," }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED", 500],
    ["key id missing", { PILOTSWARM_IDENTITY_TOKEN_KEY_ID: undefined }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED", 500],
    ["portal vault identity missing", { PILOTSWARM_IDENTITY_PORTAL_VAULT_CLIENT_ID: undefined }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED", 500],
    ["worker vault identity missing", { PILOTSWARM_IDENTITY_WORKER_VAULT_CLIENT_ID: undefined }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED", 500],
    ["vault tenant not a GUID", { AZURE_TENANT_ID: "-".repeat(36) }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED", 500],
    ["portal Entra tenant differs", { PORTAL_AUTH_ENTRA_TENANT_ID: OTHER_TENANT }, "IDENTITY_TOKEN_PORTAL_TENANT_MISMATCH", 503],
    ["portal Entra tenant missing", { PORTAL_AUTH_ENTRA_TENANT_ID: undefined }, "IDENTITY_TOKEN_PORTAL_TENANT_MISMATCH", 503],
];

function partialEnv(change) {
    const env = fixturePortalEnv();
    for (const [k, v] of Object.entries(change)) { if (v === undefined) delete env[k]; else env[k] = v; }
    return env;
}

test("PP-01 the positive control: the complete portal settings seal and store the handoff", async () => {
    const { res, err, handoffs, vault } = await submit(fixturePortalEnv());
    assert.equal(err, undefined, err?.code);
    assert.equal(res.status, "approved");
    assert.equal(handoffs.length, 1);
    assert.ok(vault.includes("wrapkey"));
});

test("PP-02 a partial or invalid portal setting refuses submit with a fixed code; no wrap and no handoff", async () => {
    const wrong = [];
    for (const [name, change, code, status] of PARTIAL) {
        const { err, handoffs, vault } = await submit(partialEnv(change));
        if (err?.code !== code || err?.status !== status || handoffs.length !== 0 || vault.includes("wrapkey")) {
            wrong.push(`${name}: ${err?.code ?? "approved"} ${err?.status ?? ""} handoffs=${handoffs.length} wrap=${vault.includes("wrapkey")}`);
        }
    }
    assert.deepEqual(wrong, []);
});

test("PP-03 with the live switch off, submit fails closed with IDENTITY_TOKEN_LIVE_DISABLED before any request lookup", async () => {
    const { err, handoffs, vault } = await submit(partialEnv({ PILOTSWARM_IDENTITY_TOKEN_LIVE: "0" }), "r-unknown");
    assert.equal(err?.code, "IDENTITY_TOKEN_LIVE_DISABLED");
    assert.equal(err?.status, 503);
    assert.equal(handoffs.length, 0);
    assert.deepEqual(vault, []);
});

test("PP-04 the portal tenant check is exact: case and surrounding space do not matter, any other GUID refuses", async () => {
    const ok = await submit(partialEnv({ PORTAL_AUTH_ENTRA_TENANT_ID: ` ${TENANT.toUpperCase()} ` }));
    assert.equal(ok.err, undefined, ok.err?.code);
    for (const tenant of ["common", "organizations", `${TENANT}x`, "22222222-2222-2222-2222-222222222222"]) {
        const { err, handoffs } = await submit(partialEnv({ PORTAL_AUTH_ENTRA_TENANT_ID: tenant }));
        assert.equal(err?.code, "IDENTITY_TOKEN_PORTAL_TENANT_MISMATCH", tenant);
        assert.equal(handoffs.length, 0, tenant);
    }
});
