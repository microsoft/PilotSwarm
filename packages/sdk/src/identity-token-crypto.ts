/**
 * Identity sessions: envelope encryption for user access tokens.
 *
 * A stamp key held by a KeyProvider wraps a fresh 256-bit data key per value;
 * the data key encrypts the token with AES-256-GCM. The binding (purpose,
 * tree, resource, owner) is the GCM associated data, so a row copied to a
 * different tree, resource, owner or purpose fails to decrypt.
 *
 * Key providers:
 * - "key-vault" (production): the data key is wrapped and unwrapped by the
 *   vault key (RSA-OAEP-256); the stamp key never leaves the vault.
 * There is no other provider. Only keyProviderFromEnv builds an authentic
 * provider, and seal/open refuse any other object: test suites
 * reach the real provider through a stubbed vault endpoint in test support.
 *
 * Hard rule: no data key, wrapped key or key material reaches a log,
 * error or cause chain. Data keys are registered for redaction while live and
 * zeroed after use; provider failures become fixed messages with no cause.
 */
import crypto from "node:crypto";
import { IdentitySessionError } from "./identity-sessions.js";
import { registerSensitiveKey } from "./identity-secret-redaction.js";
import { delegatedCredentialProviders, type DelegatedCredentialRegistry } from "./identity-credential-provider.js";

export const IDENTITY_TOKEN_DECRYPT_FAILED = "IDENTITY_TOKEN_DECRYPT_FAILED";
export const IDENTITY_TOKEN_KEY_PROVIDER_REFUSED = "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED";
export const IDENTITY_TOKEN_KEY_PROVIDER_MISSING = "IDENTITY_TOKEN_KEY_PROVIDER_MISSING";
export const IDENTITY_TOKEN_BINDING_INVALID = "IDENTITY_TOKEN_BINDING_INVALID";
export const IDENTITY_TOKEN_KEY_PROVIDER_UNAVAILABLE = "IDENTITY_TOKEN_KEY_PROVIDER_UNAVAILABLE";

export const IDENTITY_TOKEN_KEY_PROVIDER_ENV = "PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER";
export const IDENTITY_TOKEN_KEY_ENV = "PILOTSWARM_IDENTITY_TOKEN_KEY";
export const IDENTITY_TOKEN_KEY_ID_ENV = "PILOTSWARM_IDENTITY_TOKEN_KEY_ID";

const KEY_VAULT_API_VERSION = "7.4";
const KEY_VAULT_WRAP_ALG = "RSA-OAEP-256";
const ENVELOPE_ALG = "A256GCM";
const AAD_VERSION = "pilotswarm-identity-token/v1";
const HANDOFF_AAD_VERSION = "pilotswarm-identity-token/v2";

export type IdentityTokenPurpose = "cache" | "handoff";

export interface IdentityTokenBinding {
    purpose: IdentityTokenPurpose | string;
    rootSessionId: string;
    resource: string;
    ownerProvider: string;
    ownerSubject: string;
    /** Handoffs only (v2 associated data). */
    requestId?: string;
    actionHash?: string;
    notAfter?: number;
    tokenExpiresAt?: number;
    generation?: number;
}

export interface IdentityTokenEnvelope {
    alg: "A256GCM";
    kid: string;
    wk: string;
    iv: string;
    ct: string;
    tag: string;
    /** Optional versioned provider metadata. Absent on legacy bearer envelopes. */
    credentialVersion?: number;
    credentialProvider?: string;
    credentialKind?: string;
    /** The target (provider, request, audiences, hosts) a stored grant was approved for. Absent on older rows. */
    credentialTarget?: string;
}

/** Credential metadata sealed with a value; `target` is set on stored grants only. */
export type IdentityTokenCredentialMetadata = { version: number; provider: string; kind: string; target?: string };

export interface IdentityTokenKeyProvider {
    readonly kind: "key-vault" | "fixture";
    readonly kid: string;
    wrapKey(dataKey: Buffer): Promise<{ kid: string; wrapped: string }>;
    unwrapKey(wrapped: string, kid: string): Promise<Buffer>;
}

function refused(message: string): IdentitySessionError {
    return own(new IdentitySessionError(message, IDENTITY_TOKEN_KEY_PROVIDER_REFUSED, 500));
}

function unavailable(message = "The identity token key provider is unavailable."): IdentitySessionError {
    return new IdentitySessionError(message, IDENTITY_TOKEN_KEY_PROVIDER_UNAVAILABLE, 503);
}

const OWN_ERROR = new WeakSet<object>();
function own<T extends object>(error: T): T {
    OWN_ERROR.add(error);
    return error;
}

function decryptFailed(): IdentitySessionError {
    return new IdentitySessionError(
        `${IDENTITY_TOKEN_DECRYPT_FAILED}: The stored user token cannot be decrypted for this session tree, resource and owner.`,
        IDENTITY_TOKEN_DECRYPT_FAILED,
        403,
    );
}

function associatedData(
    binding: IdentityTokenBinding,
    kid: string,
    credential?: IdentityTokenCredentialMetadata,
): Buffer {
    // The target, when present, is authenticated with the value: a row relabelled for another target does not open.
    const credentialFields = credential
        ? [credential.version, credential.provider, credential.kind, ...(credential.target !== undefined ? [credential.target] : [])]
        : [];
    const fields = [binding?.purpose, binding?.rootSessionId, binding?.resource, binding?.ownerProvider, binding?.ownerSubject];
    if (!fields.every((value) => typeof value === "string" && value.length > 0)) {
        throw new IdentitySessionError("A user token binding needs purpose, tree, resource and owner.", IDENTITY_TOKEN_BINDING_INVALID, 400);
    }
    if (binding.purpose !== "handoff") {
        return Buffer.from(JSON.stringify([AAD_VERSION, ENVELOPE_ALG, kid, ...fields,
            ...credentialFields]), "utf8");
    }
    // A handoff is bound to one request: its id, action, deadline, the token expiry and the tree generation.
    const request = [binding.requestId, binding.actionHash];
    const numbers = [binding.notAfter, binding.tokenExpiresAt, binding.generation];
    if (!request.every((value) => typeof value === "string" && value.length > 0)
        || !numbers.every((value) => Number.isSafeInteger(value) && (value as number) >= 0)) {
        throw new IdentitySessionError("A user token handoff binding needs the request, action, deadline, token expiry and generation.", IDENTITY_TOKEN_BINDING_INVALID, 400);
    }
    return Buffer.from(JSON.stringify([HANDOFF_AAD_VERSION, ENVELOPE_ALG, kid, ...fields, ...request, ...numbers,
        ...credentialFields]), "utf8");
}

/** The handoff binding for one request: tree, resource, owner, request id, action, deadline, token expiry, generation. */
export function identityTokenHandoffBinding(
    request: { requestId: string; rootSessionId: string; resource: string; owner: { provider: string; subject: string }; action?: string; expiresAt: number; generation?: number },
    tokenExpiresAt: number,
): IdentityTokenBinding {
    return {
        purpose: "handoff",
        rootSessionId: request?.rootSessionId,
        resource: request?.resource,
        ownerProvider: request?.owner?.provider,
        ownerSubject: request?.owner?.subject,
        requestId: request?.requestId,
        actionHash: crypto.createHash("sha256").update(String(request?.action ?? ""), "utf8").digest("base64url"),
        notAfter: Math.trunc(Number(request?.expiresAt)),
        tokenExpiresAt: Math.trunc(Number(tokenExpiresAt)),
        generation: Math.trunc(Number(request?.generation ?? 0)),
    };
}

function requireAuthentic(keyProvider: IdentityTokenKeyProvider): void {
    if (!keyProvider) throw new IdentitySessionError("No identity token key provider is configured.", IDENTITY_TOKEN_KEY_PROVIDER_MISSING, 503);
    if (!isAuthenticIdentityTokenKeyProvider(keyProvider)) {
        throw own(new IdentitySessionError("The identity token key provider was not built from the approved settings.", IDENTITY_TOKEN_KEY_PROVIDER_REFUSED, 500));
    }
}

export async function sealIdentityToken(
    keyProvider: IdentityTokenKeyProvider,
    binding: IdentityTokenBinding,
    token: string,
    credential?: IdentityTokenCredentialMetadata,
): Promise<IdentityTokenEnvelope> {
    requireAuthentic(keyProvider);
    if (typeof token !== "string" || !token) throw new IdentitySessionError("A user token is required.", IDENTITY_TOKEN_BINDING_INVALID, 400);
    if (credential?.target !== undefined && (typeof credential.target !== "string" || !credential.target || binding?.purpose === "handoff")) {
        throw new IdentitySessionError("A credential target is a non-empty string, on a stored grant only.", IDENTITY_TOKEN_BINDING_INVALID, 400);
    }
    const dataKey = crypto.randomBytes(32);
    const forget = registerSensitiveKey(dataKey);
    try {
        let kid: string;
        let wrapped: string;
        try {
            ({ kid, wrapped } = await keyProvider.wrapKey(dataKey));
        } catch (error: any) {
            if (error instanceof IdentitySessionError && OWN_ERROR.has(error)
                && [IDENTITY_TOKEN_KEY_PROVIDER_UNAVAILABLE, IDENTITY_TOKEN_KEY_PROVIDER_REFUSED, IDENTITY_TOKEN_KEY_PROVIDER_MISSING].includes((error as any).code)) {
                throw error;
            }
            throw unavailable();
        }
        if (typeof kid !== "string" || !kid || typeof wrapped !== "string" || !wrapped) throw unavailable();
        const aad = associatedData(binding, kid, credential);
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv("aes-256-gcm", dataKey, iv);
        cipher.setAAD(aad);
        const ct = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
        return {
            alg: ENVELOPE_ALG,
            kid,
            wk: wrapped,
            iv: iv.toString("base64"),
            ct: ct.toString("base64"),
            tag: cipher.getAuthTag().toString("base64"),
            ...(credential ? {
                credentialVersion: credential.version,
                credentialProvider: credential.provider,
                credentialKind: credential.kind,
                ...(credential.target !== undefined ? { credentialTarget: credential.target } : {}),
            } : {}),
        };
    } finally {
        // Hash the retired key forms while the bytes are still present, then zero them whatever happens.
        try { forget(); } finally { dataKey.fill(0); }
    }
}

export async function openIdentityToken(
    keyProvider: IdentityTokenKeyProvider,
    binding: IdentityTokenBinding,
    envelope: IdentityTokenEnvelope,
): Promise<string> {
    requireAuthentic(keyProvider);
    let dataKey: Buffer | null = null;
    let forget = () => {};
    try {
        if (!envelope || envelope.alg !== ENVELOPE_ALG) throw decryptFailed();
        const credential = envelope.credentialVersion != null || envelope.credentialProvider != null || envelope.credentialKind != null
            ? {
                version: Number(envelope.credentialVersion),
                provider: String(envelope.credentialProvider ?? ""),
                kind: String(envelope.credentialKind ?? "bearer"),
                ...(envelope.credentialTarget != null ? { target: envelope.credentialTarget } : {}),
            }
            : undefined;
        if (credential && (!Number.isSafeInteger(credential.version) || !credential.provider || !credential.kind)) throw decryptFailed();
        if (!credential && envelope.credentialTarget != null) throw decryptFailed();
        if (credential?.target !== undefined && (typeof credential.target !== "string" || !credential.target)) throw decryptFailed();
        const aad = associatedData(binding, envelope.kid, credential);
        const unwrapped = await keyProvider.unwrapKey(envelope.wk, envelope.kid);
        if (!Buffer.isBuffer(unwrapped)) throw decryptFailed();
        dataKey = unwrapped;
        forget = registerSensitiveKey(dataKey);
        if (dataKey.length !== 32) throw decryptFailed();
        const iv = Buffer.from(envelope.iv, "base64");
        const tag = Buffer.from(envelope.tag, "base64");
        if (iv.length !== 12 || tag.length !== 16) throw decryptFailed();
        const decipher = crypto.createDecipheriv("aes-256-gcm", dataKey, iv, { authTagLength: 16 });
        decipher.setAAD(aad);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(Buffer.from(envelope.ct, "base64")), decipher.final()]).toString("utf8");
    } catch (error: any) {
        throw decryptFailed();
    } finally {
        try { forget(); } finally { dataKey?.fill(0); }
    }
}

/**
 * The approved key is deployment configuration with no defaults: the vault host, the key name and the allowlist
 * of key versions. A rotation adds its version to the allowlist setting. A missing or malformed setting refuses.
 */
export const IDENTITY_TOKEN_KEY_VAULT_HOST_ENV = "PILOTSWARM_IDENTITY_TOKEN_KEY_VAULT_HOST";
export const IDENTITY_TOKEN_KEY_NAME_ENV = "PILOTSWARM_IDENTITY_TOKEN_KEY_NAME";
export const IDENTITY_TOKEN_KEY_VERSIONS_ENV = "PILOTSWARM_IDENTITY_TOKEN_KEY_VERSIONS";
/** The live switch: off unless exactly "1". Without it no token can be sealed or opened. */
export const IDENTITY_TOKEN_LIVE_ENV = "PILOTSWARM_IDENTITY_TOKEN_LIVE";
export const IDENTITY_TOKEN_LIVE_DISABLED = "IDENTITY_TOKEN_LIVE_DISABLED";
/** The dedicated vault identity of this process; it must be an approved one and equal the projected identity. */
export const IDENTITY_TOKEN_VAULT_CLIENT_ID_ENV = "PILOTSWARM_IDENTITY_VAULT_CLIENT_ID";
/** The approved dedicated vault identities: the portal's and the worker's. */
export const IDENTITY_TOKEN_PORTAL_VAULT_CLIENT_ID_ENV = "PILOTSWARM_IDENTITY_PORTAL_VAULT_CLIENT_ID";
export const IDENTITY_TOKEN_WORKER_VAULT_CLIENT_ID_ENV = "PILOTSWARM_IDENTITY_WORKER_VAULT_CLIENT_ID";

const VAULT_HOST = /^[a-z0-9](?:[a-z0-9-]{1,22}[a-z0-9])?\.vault\.azure\.net$/;
const KEY_NAME = /^[A-Za-z0-9-]{1,127}$/;
const KEY_VERSION = /^[0-9a-f]{32}$/;
const CLIENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A canonical 8-4-4-4-12 GUID in either case; it is used in lowercase. */
const CANONICAL_GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface IdentityTokenKeyPins { host: string; name: string; versions: readonly string[] }
type KeyPins = IdentityTokenKeyPins;

/** The configured key pins, or a refusal when any is missing or malformed. Nothing is defaulted. */
function keyPinsFromEnv(env: Record<string, string | undefined>): KeyPins {
    const host = String(env?.[IDENTITY_TOKEN_KEY_VAULT_HOST_ENV] ?? "").trim();
    const name = String(env?.[IDENTITY_TOKEN_KEY_NAME_ENV] ?? "").trim();
    // Every comma-separated entry must be a key version: an empty or malformed entry refuses the whole setting.
    const versions = String(env?.[IDENTITY_TOKEN_KEY_VERSIONS_ENV] ?? "").split(",").map((v) => v.trim());
    if (!VAULT_HOST.test(host) || !KEY_NAME.test(name) || !versions.every((v) => KEY_VERSION.test(v))) {
        throw refused("The identity token key vault host, key name and key versions must all be configured.");
    }
    return Object.freeze({ host, name, versions: Object.freeze([...new Set(versions)]) });
}

/** The approved vault identities, or a refusal when either is missing or malformed. */
function vaultClientIdsFromEnv(env: Record<string, string | undefined>): readonly string[] {
    const ids = [IDENTITY_TOKEN_PORTAL_VAULT_CLIENT_ID_ENV, IDENTITY_TOKEN_WORKER_VAULT_CLIENT_ID_ENV]
        .map((name) => String(env?.[name] ?? "").trim());
    if (!ids.every((id) => CLIENT_ID.test(id))) {
        throw refused("The identity token portal and worker vault identities must both be configured.");
    }
    return Object.freeze(ids);
}

/** Only providers built by keyProviderFromEnv (live switch on, pinned key, dedicated identity) are authentic. */
const AUTHENTIC = new WeakSet<object>();
export function isAuthenticIdentityTokenKeyProvider(keyProvider: unknown): boolean {
    return !!keyProvider && typeof keyProvider === "object" && AUTHENTIC.has(keyProvider as object);
}

function pinnedKeyId(keyId: string, pins: KeyPins): boolean {
    try {
        const url = new URL(keyId);
        const parts = url.pathname.split("/");
        return url.protocol === "https:" && url.hostname === pins.host && !url.port
            && !url.search && !url.hash && !url.username && !url.password
            && parts.length === 4 && parts[1] === "keys" && parts[2] === pins.name
            && pins.versions.includes(parts[3]);
    } catch {
        return false;
    }
}

type FetchLike = (url: string, init: Record<string, unknown>) => Promise<Response>;

function refuseRedirect(response: Response | undefined): void {
    const status = Number(response?.status) || 0;
    if ((status >= 300 && status < 400) || (response as any)?.redirected === true || (response as any)?.type === "opaqueredirect") {
        try { void response?.body?.cancel(); } catch { /* the body is never read */ }
        throw own(unavailable("The identity token key provider refused a redirect."));
    }
}

/**
 * The Key Vault provider. The data key is wrapped and unwrapped by the pinned vault key; the response key id
 * must be the request key id, and redirects are refused.
 */
function createKeyVaultKeyProvider(options: { keyId: string; pins: KeyPins; getAccessToken: () => Promise<string> }): IdentityTokenKeyProvider {
    const keyId = String(options.keyId ?? "");
    const pins = options.pins;
    if (!pinnedKeyId(keyId, pins)) {
        throw refused(`${IDENTITY_TOKEN_KEY_ID_ENV} must be the approved Key Vault key and version.`);
    }
    const getAccessToken = options.getAccessToken;
    async function call(op: "wrapkey" | "unwrapkey", kid: string, value: Buffer): Promise<Buffer> {
        let response: Response;
        try {
            const accessToken = await getAccessToken();
            const doFetch = globalThis.fetch as unknown as FetchLike;
            response = await doFetch(`${kid}/${op}?api-version=${KEY_VAULT_API_VERSION}`, {
                method: "POST",
                redirect: "error",
                headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
                body: JSON.stringify({ alg: KEY_VAULT_WRAP_ALG, value: value.toString("base64url") }),
            });
        } catch {
            throw own(unavailable(`Key Vault ${op} failed.`));
        }
        refuseRedirect(response);
        if (!response?.ok) {
            try { await response?.body?.cancel(); } catch { /* the body is never read */ }
            throw own(unavailable(`Key Vault ${op} failed.`));
        }
        let body: any;
        try {
            body = await response.json();
        } catch {
            throw own(unavailable(`Key Vault ${op} returned an unreadable answer.`));
        }
        const out = body && typeof body.value === "string" && body.value ? Buffer.from(body.value, "base64url") : null;
        if (body) body.value = undefined;
        if (!out) throw own(unavailable(`Key Vault ${op} returned an unreadable answer.`));
        if (body.kid !== kid) {
            out.fill(0);
            throw own(unavailable(`Key Vault ${op} answered with an unexpected key.`));
        }
        return out;
    }
    const provider = Object.freeze({
        kind: "key-vault" as const,
        kid: keyId,
        async wrapKey(dataKey: Buffer) {
            const wrapped = await call("wrapkey", keyId, dataKey);
            try {
                return { kid: keyId, wrapped: wrapped.toString("base64") };
            } finally {
                wrapped.fill(0);
            }
        },
        async unwrapKey(wrapped: string, wrappedKid: string) {
            if (!pinnedKeyId(wrappedKid, pins)) throw decryptFailed();
            return call("unwrapkey", wrappedKid, Buffer.from(String(wrapped ?? ""), "base64"));
        },
    });
    AUTHENTIC.add(provider);
    return provider;
}

/**
 * This process's dedicated vault workload identity. The client id must be one of the approved portal/worker
 * identities and equal the projected identity; the federated token file must be set; the projected tenant must
 * be a canonical GUID (used in lowercase). Anything else refuses.
 */
function vaultIdentityFromEnv(env: Record<string, string | undefined>): { clientId: string; tenantId: string } {
    const tokenFile = String(env?.[`AZURE_FEDERATED_TOKEN_FILE`] ?? "").trim();
    const clientId = String(env?.[`AZURE_CLIENT_ID`] ?? "").trim();
    const tenantId = String(env?.[`AZURE_TENANT_ID`] ?? "").trim();
    const vaultClientId = String(env?.[IDENTITY_TOKEN_VAULT_CLIENT_ID_ENV] ?? "").trim();
    const approved = vaultClientIdsFromEnv(env);
    if (!tokenFile || !clientId || !CANONICAL_GUID.test(tenantId)
        || !approved.includes(vaultClientId) || vaultClientId !== clientId) {
        throw refused("The identity token key provider needs this process's dedicated vault workload identity.");
    }
    return { clientId, tenantId: tenantId.toLowerCase() };
}

/** The complete token configuration: every setting a seal, an open or a call with a user token depends on. */
export interface IdentityTokenConfig {
    /** Each registered delegated credential provider's checked settings, by provider id. */
    readonly providers: Readonly<Record<string, unknown>>;
    readonly keyId: string;
    readonly pins: KeyPins;
}

/**
 * Validate the complete token configuration. The portal checks it before it seals, the worker before it
 * registers the tool and again before every token use (also a warm-cache hit). Checks, in order: a key
 * provider is configured (IDENTITY_TOKEN_KEY_PROVIDER_MISSING) and is key-vault, the live switch is exactly "1"
 * (IDENTITY_TOKEN_LIVE_DISABLED), every registered delegated credential provider's settings (none registered
 * refuses with IDENTITY_TOKEN_PROVIDER_UNKNOWN), then the key pins, the active key id and the dedicated vault
 * identity (IDENTITY_TOKEN_KEY_PROVIDER_REFUSED). Nothing is defaulted and nothing is called.
 */
export function identityTokenConfigFromEnv(
    env: Record<string, string | undefined> = process.env,
    options: { providers?: DelegatedCredentialRegistry } = {},
): IdentityTokenConfig {
    const kind = String(env?.[IDENTITY_TOKEN_KEY_PROVIDER_ENV] ?? "").trim();
    if (!kind) {
        throw own(new IdentitySessionError("No identity token key provider is configured.", IDENTITY_TOKEN_KEY_PROVIDER_MISSING, 503));
    }
    if (kind !== "key-vault") throw refused(`Unknown ${IDENTITY_TOKEN_KEY_PROVIDER_ENV} value; only key-vault is accepted.`);
    if (String(env?.[IDENTITY_TOKEN_LIVE_ENV] ?? "").trim() !== "1") {
        throw own(new IdentitySessionError(`${IDENTITY_TOKEN_LIVE_DISABLED}: live user tokens are switched off.`, IDENTITY_TOKEN_LIVE_DISABLED, 503));
    }
    const providers = (options.providers ?? delegatedCredentialProviders).checkConfig(env);
    const pins = keyPinsFromEnv(env);
    const keyId = String(env?.[IDENTITY_TOKEN_KEY_ID_ENV] ?? "").trim();
    if (!pinnedKeyId(keyId, pins)) throw refused(`${IDENTITY_TOKEN_KEY_ID_ENV} must be the approved Key Vault key and version.`);
    vaultIdentityFromEnv(env);
    return Object.freeze({ providers, keyId, pins });
}

/**
 * The vault access token of this process's dedicated workload identity (federated credential exchange). The
 * client id must be one of the approved portal/worker identities and equal the projected identity. Redirects are
 * refused; the token is cached until five minutes before it expires and never leaves this closure.
 */
function federatedVaultTokenSource(env: Record<string, string | undefined>): () => Promise<string> {
    const { clientId, tenantId } = vaultIdentityFromEnv(env);
    const tokenFile = String(env[`AZURE_FEDERATED_TOKEN_FILE`] ?? "").trim();
    let cached: { token: string; until: number } | null = null;
    return async () => {
        if (cached && cached.until > Date.now()) return cached.token;
        const fs = await import("node:fs/promises");
        const assertion = (await fs.readFile(tokenFile, "utf8")).trim();
        const form = new URLSearchParams({
            client_id: clientId,
            grant_type: "client_credentials",
            scope: "https://vault.azure.net/.default",
            client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
            client_assertion: assertion,
        });
        const doFetch = globalThis.fetch as unknown as FetchLike;
        const response = await doFetch(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
            method: "POST",
            redirect: "error",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: form.toString(),
        });
        refuseRedirect(response);
        if (!response?.ok) {
            try { await response?.body?.cancel(); } catch { /* the body is never read */ }
            throw own(unavailable());
        }
        const body: any = await response.json();
        const token = typeof body?.access_token === "string" ? body.access_token : "";
        const expiresIn = Number(body?.expires_in);
        if (!token || !Number.isFinite(expiresIn)) throw own(unavailable());
        cached = { token, until: Date.now() + Math.max(0, expiresIn - 300) * 1000 };
        return token;
    };
}

/**
 * Build the key provider from settings; this is the only way to get an authentic provider. No provider configured
 * answers null (callers refuse with IDENTITY_TOKEN_KEY_PROVIDER_MISSING). key-vault needs the complete token
 * configuration (identityTokenConfigFromEnv): the live switch, the provider settings, the key pins, an active key id inside them, and the dedicated vault identity; anything missing
 * or else is refused.
 * There is no injection point: no provider, token source or fetch can be passed in.
 */
export function keyProviderFromEnv(
    env: Record<string, string | undefined> = process.env,
    options: { providers?: DelegatedCredentialRegistry } = {},
): IdentityTokenKeyProvider | null {
    if (!String(env?.[IDENTITY_TOKEN_KEY_PROVIDER_ENV] ?? "").trim()) return null;
    const { keyId, pins } = identityTokenConfigFromEnv(env, options);
    return createKeyVaultKeyProvider({ keyId, pins, getAccessToken: federatedVaultTokenSource(env) });
}
