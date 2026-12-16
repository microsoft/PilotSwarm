/**
 * Identity token hardening, portal side.
 *
 * - The validator requires the full configured client id, refuses app-only
 *   tokens, and requires the token tid+oid to equal the signed-in session user's
 *   (no oid allowlist, owner decision 18:49 UTC).
 * - With the token path on, the portal must run Entra sign-in: dev auth or a
 *   proxy refuses with IDENTITY_TOKEN_ENTRA_REQUIRED. No fallback.
 * - Error bodies never carry a token, Bearer value or data key.
 * - Every submit failure path leaves no canary in responses, audits, logs or
 *   handoff rows.
 * - Only a Key Vault key provider is selectable; the portal installs process
 *   redaction when identity sessions are on.
 *
 * Run: node --test web/test/identity-token-hardening.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { useRunAsMeRegistry } from "../../../sdk/test/helpers/identity-registry.mjs";
import util from "node:util";
import fs from "node:fs";
import * as jose from "jose";
import { PortalRuntime } from "../runtime.js";
import { identityTokenTargetBinding } from "pilotswarm-sdk";
import {
    createFixtureKeyProvider,
    FIXTURE_TENANT_ID,
    FIXTURE_CLIENT_ID,
    FIXTURE_RESOURCE_KEY,
    FIXTURE_RESOURCE,
    fixtureProfileEnv,
    fixturePortalEnv,
} from "../../../sdk/test/support/identity-token-fixture.mjs";

// The required profile settings (fake values); the validator reads them from the process environment.
Object.assign(process.env, fixtureProfileEnv());
import { validateIdentityToken } from "../identity-providers/entra-portal.js";
import { errorDetail } from "../api/error-detail.js";
import { createJsonRpcError } from "../server.js";

// The deployment registers user (Run-as-me).
useRunAsMeRegistry();

const TENANT = FIXTURE_TENANT_ID;
const KEY = FIXTURE_RESOURCE_KEY;
const API = FIXTURE_RESOURCE;
const RESOURCES = { [KEY]: { provider: "entra", key: KEY, resource: API, audiences: [API], scope: `${API}/.default` } };
const CLIENT = FIXTURE_CLIENT_ID;
const ALICE = { provider: "entra", subject: "oid-alice" };
const CAROL = { provider: "entra", subject: "oid-carol" };
const NOW = Date.UTC(2026, 11, 3, 17, 0, 0);
const DEK_HEX = "0f1e2d3c4b5a69788796a5b4c3d2e1f00112233445566778899aabbccddeeff";
const signedIn = (o, tenantId = TENANT) => ({ ...o, tenantId, oid: o.subject, tid: tenantId });
const as = (principal, role = "user") => ({ principal: signedIn(principal), authorization: { role } });

const { publicKey, privateKey } = await jose.generateKeyPair("RS256");
const keyResolver = async () => publicKey;

async function mint(claims = {}, { key = privateKey, expSeconds = 3600 } = {}) {
    const iat = Math.floor(NOW / 1000);
    const body = {
        aud: API, tid: TENANT, oid: ALICE.subject, scp: "items.read items.write", ver: "1.0", appid: CLIENT,
        iss: `https://sts.windows.net/${TENANT}/`, iat, nbf: iat, exp: iat + expSeconds, ...claims,
    };
    for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
    return new jose.SignJWT(body).setProtectedHeader({ alg: "RS256", kid: "k1" }).sign(key);
}

const vopts = (over = {}) => ({ resource: RESOURCES[KEY], owner: ALICE, principal: signedIn(ALICE), keyResolver, now: () => NOW, ...over });

async function refusal(promise) {
    try { await promise; } catch (e) { return e; }
    return null;
}

function assertClean(label, text, needles) {
    for (const n of needles) assert.ok(!String(text).includes(n), `${label}: leaked ${String(n).slice(0, 12)}…`);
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

// ── PH-01 validator ─────────────────────────────────────────────────────

test("PH-01 the validator pins the client, refuses app-only tokens and requires tid+oid of the signed-in principal and the session owner", async () => {
    assert.deepEqual(Object.keys(await validateIdentityToken(await mint(), vopts())), ["expiresAt"]);
    // No oid allowlist: whoever owns the session may hand over their own token (owner = principal = token oid).
    assert.deepEqual(Object.keys(await validateIdentityToken(await mint({ oid: CAROL.subject }), vopts({ owner: CAROL, principal: signedIn(CAROL) }))), ["expiresAt"]);
    const cases = [
        ["client", await mint({ appid: "11111111-1111-1111-1111-111111111111" }), vopts()],
        ["client", await mint({ appid: undefined, azp: "11111111-1111-1111-1111-111111111111" }), vopts()],
        ["client", await mint({ appid: CLIENT.slice(0, 8) }), vopts()],
        ["app-only", await mint({ idtyp: "app", scp: undefined, roles: ["vso.code"] }), vopts()],
        // A roles claim is refused whatever its value, null included.
        ["app-only", await mint({ roles: null }), vopts()],
        ["app-only", await mint({ roles: [] }), vopts()],
        // A valid token for another oid than the session user (ALICE signed in, ALICE owns the session).
        ["owner", await mint({ oid: CAROL.subject }), vopts()],
        ["owner", await mint({ oid: CAROL.subject }), vopts({ principal: signedIn(CAROL) })],
        ["owner", await mint({ oid: CAROL.subject }), vopts({ owner: CAROL })],
        ["owner", await mint(), vopts({ principal: signedIn(CAROL) })],
        ["owner", await mint(), vopts({ principal: signedIn(ALICE, "00000000-0000-0000-0000-000000000000") })],
        ["owner", await mint(), vopts({ principal: null })],
    ];
    for (const [reason, token, opts] of cases) {
        const err = await refusal(validateIdentityToken(token, opts));
        assert.equal(err?.code, "IDENTITY_TOKEN_INVALID", `${reason}: ${err?.message}`);
        assert.equal(err?.reason, reason, `${reason}: got ${err?.reason}`);
        assertClean(reason, `${err.message}\n${err.stack}`, [token]);
    }
    // Client, tenant and owner are pinned: no setting or option widens them.
    const mod = await import("../identity-providers/entra-portal.js");
    assert.equal(mod.parseIdentityTokenAllowedOwners, undefined);
    const err = await refusal(validateIdentityToken(await mint({ appid: "11111111-1111-1111-1111-111111111111" }), vopts({ clientId: "11111111-1111-1111-1111-111111111111" })));
    assert.equal(err?.reason, "client");
});

test("PH-01b without the tenant or client setting the validator refuses before reading the token; the route answers a fixed 503", async () => {
    const { identityTokenRouteError } = await import("../identity-token-route-errors.js");
    const token = await mint();
    for (const env of [{}, { ...fixtureProfileEnv(), PILOTSWARM_IDENTITY_TOKEN_TENANT_ID: "" },
        { ...fixtureProfileEnv(), PILOTSWARM_IDENTITY_TOKEN_CLIENT_ID: "not-a-guid" }]) {
        const err = await refusal(validateIdentityToken(token, vopts({ env })));
        assert.equal(err?.code, "IDENTITY_TOKEN_PROFILE_UNCONFIGURED");
        assertClean("unconfigured", `${err.message}\n${err.stack}`, [token]);
        const routed = identityTokenRouteError(err);
        assert.equal(routed.code, "IDENTITY_TOKEN_PROFILE_UNCONFIGURED");
        assert.equal(routed.status, 503);
        assert.equal(routed.message, "User tokens are not configured.");
    }
    // Positive control: the same token passes with the settings present.
    assert.deepEqual(Object.keys(await validateIdentityToken(token, vopts({ env: fixtureProfileEnv() }))), ["expiresAt"]);
});

// ── fixture for runtime calls ───────────────────────────────────────────

const REQ = { "r-1": { sessionId: "ida", rootSessionId: "ida", resource: KEY, owner: ALICE, status: "pending", action: "read repos", requestedScope: RESOURCES[KEY].scope, expiresAt: NOW + 3_600_000 * 24 * 365, generation: 0 } };

function fixture({ settings = {}, writeFails = null } = {}) {
    const handoffs = [];
    const audits = [];
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime.authz = { ...runtime.authz, enforce: false, adminScope: "unrestricted", systemVisibility: "read", defaultVisibility: "private" };
    runtime.identityTokens = { diagnosticsFetchJwks: async () => ({ keys: [] }), keyResolver, tenantId: TENANT, now: () => NOW, resources: RESOURCES, keyProvider: createFixtureKeyProvider(),
        authProviderId: "entra", env: fixturePortalEnv(), ...settings };
    const origAudit = runtime._recordAudit?.bind(runtime);
    runtime._recordAudit = (entry) => { audits.push(entry); return origAudit?.(entry); };
    runtime.transport = {
        getSessionAccess: async (id, viewer) => (id === "ida" ? {
            rootSessionId: "ida", isSystem: false, systemVisibility: null, visibility: "private",
            viewerIsOwner: viewer?.subject === ALICE.subject, owner: { ...ALICE }, viewerShareAccess: null,
            identityMode: "user", identityOwner: { ...ALICE }, viewerIsIdentityOwner: viewer?.subject === ALICE.subject && viewer?.provider === "entra",
        } : null),
        getSessionIdentity: async (id) => (id === "ida" ? { mode: "user", provider: "entra", subject: ALICE.subject, rootSessionId: "ida" } : null),
        getSessionIdentities: async (ids) => new Map(ids.filter((i) => i === "ida").map((i) => [i, { mode: "user", provider: "entra", subject: ALICE.subject, rootSessionId: "ida" }])),
        recordAuthzAudit: async () => {},
        // As the broker would: the request is bound to the target configured when it was asked.
        getIdentityTokenRequest: async (requestId) => (REQ[requestId] ? {
            targetBinding: identityTokenTargetBinding((settings.resources ?? RESOURCES)[REQ[requestId].resource]),
            ...REQ[requestId], requestId,
        } : null),
        writeIdentityTokenHandoff: async (row) => {
            if (writeFails) throw writeFails(row);
            handoffs.push(row);
            return { ok: true };
        },
        getIdentityTokenStopState: async () => ({ stopped: false, generation: 0 }),
        revokeIdentityTokens: async () => ({ marked: true, rootSessionIds: [] }),
        mgmt: { getSessionIdentity: async (id) => (id === "ida" ? { mode: "user", provider: "entra", subject: ALICE.subject, rootSessionId: "ida" } : null) },
    };
    return { runtime, handoffs, audits };
}

// ── PH-02 provider-owned portal gate ─────────────────────────────────────

test("PH-02 token admission comes from the target provider, not the portal auth provider name", async () => {
    const token = await mint();
    for (const authProviderId of ["none", "proxy", "dev", "", undefined]) {
        const { runtime, handoffs } = fixture({ settings: { authProviderId } });
        const result = await runtime.call(
            "submitIdentityToken",
            { sessionId: "ida", requestId: "r-1", action: "read repos", token },
            as(ALICE),
        );
        assert.equal(result.ok, true, `${String(authProviderId)}: provider accepted the handoff`);
        assert.equal(handoffs.length, 1);
    }
    const { runtime } = fixture();
    assert.equal(runtime._identityTokenSettings().authProviderId, "entra");
});

test("PH-02b settings from env: the provider comes from portal auth config; there is no client or owner allowlist setting", async () => {
    const saved = { ...process.env };
    try {
        process.env.PORTAL_AUTH_PROVIDER = "none";
        process.env.PILOTSWARM_IDENTITY_TOKEN_ALLOWED_OWNERS = `${TENANT}:oid-carol`;
        process.env.PILOTSWARM_IDENTITY_CLIENT_ID = "11111111-1111-1111-1111-111111111111";
        delete process.env.PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER;
        const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
        const s = runtime._identityTokenSettings();
        assert.equal(s.authProviderId, "none");
        assert.equal(s.allowedOwners, undefined);
        assert.equal(s.clientId, undefined);
        assert.equal(s.keyProvider, null);
    } finally {
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
    }
});

// ── PH-03 error bodies ──────────────────────────────────────────────────

test("PH-03 error bodies redact tokens, Bearer values and DEK hex in messages and exposed details, 4xx and 5xx", async () => {
    const token = await mint();
    const err = Object.assign(new Error(`upstream echoed ${token} and Bearer ${token} key ${DEK_HEX}`), {
        status: 400, code: "IDENTITY_TOKEN_INVALID", exposeDetails: true, details: { header: `Bearer ${token}`, nested: [token] },
    });
    const body = JSON.stringify(errorDetail(err, 400, err.code));
    assertClean("4xx", body, [token]);
    assert.ok(body.includes("[REDACTED]"));
    const exposed = Object.assign(new Error(`vault said ${token}`), { status: 503, expose: true, code: "IDENTITY_TOKEN_KEY_PROVIDER_UNAVAILABLE" });
    assertClean("5xx", JSON.stringify(errorDetail(exposed, 503, exposed.code)), [token]);
    assertClean("rpc", JSON.stringify(createJsonRpcError(err)), [token]);
});

// ── PH-04 submit failure paths ──────────────────────────────────────────

test("PH-04 every submit failure path leaves no canary token in errors, responses, audits, logs or rows", async () => {
    const good = await mint();
    const paths = {
        badAlgorithm: { token: await new jose.SignJWT({ aud: API, tid: TENANT, oid: ALICE.subject, canary: "x" }).setProtectedHeader({ alg: "HS256" }).sign(new Uint8Array(32)) },
        wrongAudience: { token: await mint({ aud: "api://other" }) },
        wrongClient: { token: await mint({ appid: "11111111-1111-1111-1111-111111111111" }) },
        otherPrincipalToken: { token: await mint({ oid: CAROL.subject }) },
        expired: { token: await mint({}, { expSeconds: -60 }) },
        keyProviderMissing: { token: good, settings: { keyProvider: null } },
        wrapCrash: { token: good, settings: { keyProvider: Object.freeze({ kind: "key-vault", kid: "k", wrapKey: async (dek) => { throw new Error(`vault down ${dek.toString("hex")} Bearer ${good}`); }, unwrapKey: async () => { throw new Error("x"); } }) } },
        storeCrash: { token: good, writeFails: (row) => new Error(`pg: insert failed for ${JSON.stringify(row)} ${good}`) },
    };
    for (const [name, { token, settings, writeFails }] of Object.entries(paths)) {
        const { runtime, handoffs, audits } = fixture({ settings, writeFails });
        const con = captureConsole();
        let err;
        try { err = await refusal(runtime.call("submitIdentityToken", { sessionId: "ida", requestId: "r-1", action: "read repos", token }, as(ALICE))); }
        finally { con.restore(); }
        assert.ok(err, `${name}: refused`);
        const rpc = createJsonRpcError(err);
        const sinks = [err.message, err.stack, util.inspect(err, { depth: 6 }), JSON.stringify(rpc), JSON.stringify(audits), con.lines.join("\n"), JSON.stringify(handoffs)].join("\n");
        assertClean(name, sinks, [token, `Bearer ${token}`]);
        assert.equal(err.cause, undefined, `${name}: no cause chain`);
        assert.match(String(rpc.body.error.code), /^IDENTITY_|^INTERNAL_ERROR$/, `${name}: ${rpc.body.error.code}`);
    }
});

test("PH-04b custom provider rejection and diagnostic values never reach response, log or audit telemetry", async () => {
    const marker = "SYNTHETIC-PROVIDER-CREDENTIAL-MARKER";
    const { createDelegatedCredentialRegistry } = await import("pilotswarm-sdk");
    const registry = createDelegatedCredentialRegistry();
    registry.register({
        id: "custom",
        delegated: true,
        resolveTarget() { return { resource: "custom", scope: API_SCOPE, audiences: [API], request: { opaque: "custom" } }; },
        checkConfig() { return { ok: true }; },
        portal: {
            checkSettings() {},
            async acceptHandoff() {
                throw Object.assign(new Error(`provider rejected ${marker}`), {
                    code: "IDENTITY_TOKEN_INVALID", status: 400, reason: marker,
                });
            },
        },
        recheck() {},
        async apply(req) { return req; },
        redactionPatterns: [],
        renewWindowSeconds: 30,
    });
    const token = await mint({ diagnosticMarker: marker });
    const resource = { ...RESOURCES[KEY], provider: "custom", request: { opaque: "custom" } };
    for (const accept of [false, true]) {
        if (accept) {
            registry.get("custom").portal.acceptHandoff = async () => ({
                issuer: "custom", subject: ALICE.subject, expiresAt: NOW + 60_000,
                credential: { kind: "custom-header", value: marker },
            });
            registry.get("custom").credentialKinds = ["custom-header"];
        }
        const { runtime, handoffs, audits } = fixture({
            settings: { providers: registry, resources: { [KEY]: resource } },
        });
        runtime._assertIdentityTokenPortalConfig = () => {};
        const con = captureConsole();
        let result;
        try {
            result = await runtime.call(
                "submitIdentityToken",
                { sessionId: "ida", requestId: "r-1", action: "read repos", token },
                as(ALICE),
            );
        } catch (error) {
            result = error;
        } finally {
            con.restore();
        }
        const sinks = [
            result?.message, result?.stack, JSON.stringify(audits), con.lines.join("\n"), JSON.stringify(handoffs),
        ].join("\n");
        assert.equal(sinks.includes(marker), false, `${accept ? "accepted" : "refused"}: credential-derived marker leaked`);
        assert.equal(
            accept ? result.ok : result.code === "IDENTITY_TOKEN_INVALID",
            true,
            `${accept ? "accepted" : "refused"} control`,
        );
    }
});

// ── PH-05 key provider selection ────────────────────────────────────────

test("PH-05 the portal refuses any key provider but key-vault, even on a test stamp", async () => {
    const saved = { ...process.env };
    try {
        for (const kind of ["k8s-secret", "fixture", "memory"]) {
            process.env.PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER = kind;
            process.env.PILOTSWARM_IDENTITY_TEST_STAMP = "1";
            process.env.PILOTSWARM_IDENTITY_TOKEN_KEY = Buffer.alloc(32, 7).toString("base64");
            const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
            let err;
            try { runtime._identityTokenSettings(); } catch (e) { err = e; }
            assert.equal(err?.code, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED", `${kind}: ${err?.code}`);
            assertClean(kind, `${err.message}\n${err.stack}`, [Buffer.alloc(32, 7).toString("base64")]);
        }
    } finally {
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
    }
});

// ── PH-06 process redaction ─────────────────────────────────────────────

test("PH-06 the portal server installs process redaction when identity sessions are on", () => {
    const server = fs.readFileSync(new URL("../server.js", import.meta.url), "utf8");
    assert.match(server, /maybeInstallIdentityRedaction\(/);
});

test("PH-30 no scope list: any delegated scp passes for the configured resource; the audience, roles and idtyp decide", async () => {
    // Made-up resources: nothing in the check is specific to one resource.
    const WIDGETS = { key: "widgets", resource: "api://contoso-widgets", audiences: ["api://contoso-widgets"], scope: "api://contoso-widgets/.default" };
    const GADGETS = { key: "gadgets", resource: "0e5c1a2b-3d4f-4a6b-8c9d-0123456789ab", audiences: ["0e5c1a2b-3d4f-4a6b-8c9d-0123456789ab"],
        scope: "0e5c1a2b-3d4f-4a6b-8c9d-0123456789ab/.default" };
    for (const resource of [WIDGETS, GADGETS]) {
        for (const scp of ["Widgets.Read Widgets.ReadWrite", "vso.code vso.work vso.work_write vso.code_write", "user_impersonation", "", "   ", undefined]) {
            const token = await mint({ aud: resource.audiences[0], scp });
            assert.deepEqual(Object.keys(await validateIdentityToken(token, vopts({ resource }))), ["expiresAt"], `${resource.key} ${JSON.stringify(scp)}`);
        }
    }
    const refused = [
        ["audience", await mint({ aud: GADGETS.resource }), WIDGETS],
        ["audience", await mint({ aud: WIDGETS.resource }), GADGETS],
        ["audience", await mint({ aud: [WIDGETS.resource, GADGETS.resource] }), WIDGETS],
        ["app-only", await mint({ aud: WIDGETS.resource, scp: "user_impersonation", roles: ["Widgets.Read"] }), WIDGETS],
        ["app-only", await mint({ aud: WIDGETS.resource, scp: undefined, roles: [] }), WIDGETS],
        ["app-only", await mint({ aud: WIDGETS.resource, scp: "Widgets.Read", idtyp: "app" }), WIDGETS],
        // The request must ask for `<resource>/.default` and name the audiences it accepts.
        ["profile", await mint({ aud: WIDGETS.resource }), { ...WIDGETS, scope: "api://contoso-widgets/Widgets.Read" }],
        ["profile", await mint({ aud: WIDGETS.resource }), { ...WIDGETS, audiences: [] }],
        ["profile", await mint({ aud: WIDGETS.resource }), null],
    ];
    for (const [reason, token, resource] of refused) {
        const err = await refusal(validateIdentityToken(token, vopts({ resource })));
        assert.equal(err?.code, "IDENTITY_TOKEN_INVALID", `${reason}: ${err?.message}`);
        assert.equal(err?.reason, reason, `${reason}: got ${err?.reason}`);
        assertClean(reason, `${err.message}\n${err.stack}`, [token]);
    }
});

test("PROVIDER-SELECT the portal loads only the providers PILOTSWARM_IDENTITY_CREDENTIAL_PROVIDERS names; an unknown one refuses", async () => {
    const { createPortalDelegatedCredentialProviders } = await import("../identity-credential-providers.js");
    assert.deepEqual(createPortalDelegatedCredentialProviders({ PILOTSWARM_IDENTITY_CREDENTIAL_PROVIDERS: "entra" }).ids(), ["entra"]);
    assert.deepEqual(createPortalDelegatedCredentialProviders({}).ids(), [], "unset selection registers no provider");
    for (const value of ["nope", "entra,nope", ""]) {
        assert.throws(() => createPortalDelegatedCredentialProviders({ PILOTSWARM_IDENTITY_CREDENTIAL_PROVIDERS: value }),
            { code: "IDENTITY_TOKEN_PROVIDER_UNKNOWN" }, value);
    }
});

test("PROVIDER-PORTAL a registered portal provider must own an explicit portal half and settings check", async () => {
    const { createDelegatedCredentialRegistry } = await import("pilotswarm-sdk");
    const { assertPortalCredentialSettings } = await import("../identity-credential-providers.js");
    const registry = createDelegatedCredentialRegistry();
    registry.register({
        id: "custom",
        delegated: true,
        resolveTarget() { return { resource: "custom", scope: "custom", audiences: ["custom"], request: { opaque: 1 } }; },
        checkConfig() { return { configured: true }; },
        credentialKinds: ["custom-header"],
        recheck() {},
        async apply(req) { return req; },
        redactionPatterns: [],
        renewWindowSeconds: 30,
    });
    assert.throws(
        () => assertPortalCredentialSettings({ providers: { custom: { configured: true } } }, {}, registry),
        { code: "IDENTITY_TOKEN_PORTAL_PROVIDER_NOT_CONFIGURED" },
    );
    const { runtime, handoffs } = fixture({
        settings: {
            providers: registry,
            resources: {
                ...RESOURCES,
                [KEY]: { ...RESOURCES[KEY], provider: "custom", resource: "custom", scope: "custom:svc", request: { service: "svc" } },
            },
            env: { ...fixturePortalEnv(), PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify({
                [KEY]: { provider: "custom", resource: "custom", scope: "custom:svc", service: "svc" },
            }) },
        },
    });
    await assert.rejects(
        runtime.call("submitIdentityToken", { sessionId: "ida", requestId: "r-1", action: "read repos", token: await mint() }, as(ALICE)),
        (err) => err?.code === "IDENTITY_TOKEN_PORTAL_PROVIDER_NOT_CONFIGURED" && err?.status === 503,
    );
    assert.equal(handoffs.length, 0);
    const explicitNoop = createDelegatedCredentialRegistry();
    explicitNoop.register({
        ...registry.get("custom"),
        portal: {
            checkSettings() {},
            async acceptHandoff(_target, value) {
                return { issuer: "custom", subject: "owner", expiresAt: Date.now() + 1000, credential: { kind: "custom-header", value } };
            },
        },
    });
    assert.doesNotThrow(() => assertPortalCredentialSettings(
        { providers: { custom: { configured: true } } }, {}, explicitNoop,
    ));
});

test("PRV-05 an async portal settings check is refused before use: a delayed denial cannot follow a handoff", async () => {
    const { createDelegatedCredentialRegistry } = await import("pilotswarm-sdk");
    const { assertPortalCredentialSettings } = await import("../identity-credential-providers.js");
    let denied = 0;
    const registry = createDelegatedCredentialRegistry();
    registry.register({
        id: "custom",
        delegated: true,
        resolveTarget() { return { resource: "custom", scope: "custom", audiences: ["custom"], request: { opaque: 1 } }; },
        checkConfig() { return { configured: true }; },
        credentialKinds: ["custom-header"],
        recheck() {},
        async apply(req) { return req; },
        redactionPatterns: [],
        renewWindowSeconds: 30,
        portal: {
            async checkSettings() {
                await new Promise((resolve) => setTimeout(resolve, 20));
                denied += 1;
                throw new Error("settings denied");
            },
            async acceptHandoff(_target, value) {
                return { issuer: "custom", subject: "owner", expiresAt: Date.now() + 1000, credential: { kind: "custom-header", value } };
            },
        },
    });
    assert.throws(
        () => assertPortalCredentialSettings({ providers: { custom: { configured: true } } }, {}, registry),
        { code: "IDENTITY_TOKEN_POLICY_ASYNC" },
    );
    const { runtime, handoffs } = fixture({
        settings: {
            providers: registry,
            resources: {
                ...RESOURCES,
                [KEY]: { ...RESOURCES[KEY], provider: "custom", resource: "custom", scope: "custom:svc", request: { service: "svc" } },
            },
            env: { ...fixturePortalEnv(), PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify({
                [KEY]: { provider: "custom", resource: "custom", scope: "custom:svc", service: "svc" },
            }) },
        },
    });
    await assert.rejects(
        runtime.call("submitIdentityToken", { sessionId: "ida", requestId: "r-1", action: "read repos", token: "opaque-value" }, as(ALICE)),
        (err) => err?.code === "IDENTITY_TOKEN_POLICY_ASYNC" && err?.status === 503,
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(handoffs.length, 0);
    assert.ok(denied >= 1, "the delayed denial settled after the refusal, unobserved");
});
