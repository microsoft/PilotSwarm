/**
 * Identity sessions: the delegated credential provider contract and its registry.
 *
 * Core code (resources, broker, store, userFetch) knows only this interface. A provider owns everything that
 * depends on who issued the user's credential: how a configured target is validated, how a browser value is
 * accepted, how a stored credential is re-checked and how a credential is attached to one outgoing request.
 * Every target names its provider; there is no default and no fallback. A missing or unregistered provider
 * refuses.
 */
import { IdentitySessionError } from "./identity-sessions.js";
import { registerIdentityRedactionPatterns } from "./identity-secret-redaction.js";

export const IDENTITY_TOKEN_PROVIDER_UNKNOWN = "IDENTITY_TOKEN_PROVIDER_UNKNOWN";
export const IDENTITY_TOKEN_CREDENTIAL_UNSUPPORTED = "IDENTITY_TOKEN_CREDENTIAL_UNSUPPORTED";
/** A provider's own settings are missing or malformed. */
export const IDENTITY_TOKEN_PROFILE_UNCONFIGURED = "IDENTITY_TOKEN_PROFILE_UNCONFIGURED";
/** A provider's settings disagree with the host's (for example the portal's sign-in settings). */
export const IDENTITY_TOKEN_PROFILE_MISMATCH = "IDENTITY_TOKEN_PROFILE_MISMATCH";
/** A credential the provider's recheck refuses (it is not a delegated user credential). */
export const IDENTITY_TOKEN_CLAIMS_REFUSED = "IDENTITY_TOKEN_CLAIMS_REFUSED";

/** A delegated credential. The core treats every provider-defined field as opaque. */
export type DelegatedCredential = { kind: string; [field: string]: unknown };

/** A configured target as core sees it. `request` is opaque to core: the provider defines its fields. */
export interface CredentialTarget {
    provider: string;
    key: string;
    request: Record<string, unknown>;
    hosts: string[];
}

export interface ValidatedCredential {
    issuer: string;
    subject: string;
    expiresAt: number;
    credential: DelegatedCredential;
}

export interface CredentialOwner {
    provider: string;
    subject: string;
}

/** The configured target a metadata-free legacy value is checked against before it is used. */
export interface LegacyCredentialTarget extends CredentialTarget {
    resource: string;
    audiences: string[];
}

/** What a provider derives from one configured target entry. */
export interface ResolvedCredentialTarget {
    /** The provider's canonical name for what the credential is for. Opaque to core. */
    resource: string;
    /** The request the browser makes for this target. Opaque to core; the bound value of a request. */
    scope: string;
    /** The names a tool may use to address this target. Opaque to core. */
    audiences: string[];
    /** Provider-defined request fields, passed back to the provider and the browser unchanged. */
    request: Record<string, unknown>;
}

type Env = Record<string, string | undefined>;

export interface DelegatedCredentialProvider {
    readonly id: string;
    readonly delegated: true;
    /** Validate one configured target entry; refuse with IDENTITY_TOKEN_RESOURCE_INVALID. */
    resolveTarget(key: string, value: Record<string, unknown>): ResolvedCredentialTarget;
    /** Check the provider's own deployment settings; refuse when they are missing or malformed. */
    checkConfig(env: Env): unknown;
    /** Credential kinds this provider accepts. Absent means bearer only. */
    readonly credentialKinds?: readonly string[];
    /**
     * Metadata-free rows from before providers existed are bearer values with no recorded provider or target. A
     * provider that may own such rows supplies this synchronous check: it throws unless the value was issued for this
     * exact target. Without it, legacy rows are refused.
     */
    admitLegacyBearer?(credential: DelegatedCredential, target: LegacyCredentialTarget): void;
    /** The portal-owned half. A registered portal provider must supply this, including an explicit no-op settings check. */
    readonly portal?: {
        checkSettings(profile: unknown, env: Env): void;
        acceptHandoff(
            target: CredentialTarget,
            browserValue: string,
            owner: CredentialOwner,
            options?: Record<string, unknown>,
        ): Promise<ValidatedCredential>;
    };
    /** Provider-owned browser labels and optional recovery link. */
    readonly browser?: Readonly<{ displayName: string; revokeUrl?: string; passRequest?: boolean }>;
    /** Re-check a credential read back from the store or the cache; throws to refuse. */
    recheck(stored: ValidatedCredential): void;
    /** Attach the credential to one outgoing request. */
    apply(req: Request, cred: DelegatedCredential, target: CredentialTarget): Promise<Request>;
    readonly redactionPatterns: readonly RegExp[];
    readonly renewWindowSeconds: number;
}

export interface DelegatedCredentialRegistry {
    register(provider: DelegatedCredentialProvider): DelegatedCredentialProvider;
    has(id: string): boolean;
    get(id: unknown): DelegatedCredentialProvider;
    ids(): string[];
    /** Every registered provider's config check, by id. Refuses when none is registered. */
    checkConfig(env: Env): Readonly<Record<string, unknown>>;
}

const ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export function unknownProvider(): IdentitySessionError {
    return new IdentitySessionError("No registered delegated credential provider matches.", IDENTITY_TOKEN_PROVIDER_UNKNOWN, 500);
}

export const IDENTITY_TOKEN_POLICY_ASYNC = "IDENTITY_TOKEN_POLICY_ASYNC";

/**
 * Provider policy checks (checkConfig, recheck, portal.checkSettings) are synchronous: they return or throw. A
 * thenable result is refused before it is used, and its later rejection is swallowed, so a delayed denial can never
 * arrive after the platform has continued.
 */
export function requireSynchronousPolicyResult<T>(result: T): T {
    if (result && (typeof result === "object" || typeof result === "function")
        && typeof (result as { then?: unknown }).then === "function") {
        Promise.resolve(result as unknown as PromiseLike<unknown>).then(undefined, () => {});
        throw new IdentitySessionError("A delegated credential policy check must be synchronous.", IDENTITY_TOKEN_POLICY_ASYNC, 503);
    }
    return result;
}

function assertProviderShape(provider: DelegatedCredentialProvider): void {
    const p = provider as any;
    const kinds = p?.credentialKinds ?? ["bearer"];
    if (!p || typeof p !== "object" || !ID_PATTERN.test(String(p.id ?? "")) || p.delegated !== true
        || typeof p.resolveTarget !== "function" || typeof p.checkConfig !== "function"
        || (p.portal != null && (typeof p.portal !== "object"
            || typeof p.portal.checkSettings !== "function" || typeof p.portal.acceptHandoff !== "function"))
        || (p.browser != null && (typeof p.browser !== "object" || typeof p.browser.displayName !== "string"
            || (p.browser.revokeUrl != null && typeof p.browser.revokeUrl !== "string")
            || (p.browser.passRequest != null && typeof p.browser.passRequest !== "boolean")))
        || (p.admitLegacyBearer != null && typeof p.admitLegacyBearer !== "function")
        || !Array.isArray(kinds) || kinds.length === 0 || kinds.some((kind: unknown) => typeof kind !== "string" || !kind)
        || typeof p.recheck !== "function" || typeof p.apply !== "function"
        || !Array.isArray(p.redactionPatterns) || !Number.isFinite(p.renewWindowSeconds) || p.renewWindowSeconds < 0) {
        throw new IdentitySessionError("A delegated credential provider is not valid.", IDENTITY_TOKEN_PROVIDER_UNKNOWN, 500);
    }
}

export function createDelegatedCredentialRegistry(): DelegatedCredentialRegistry {
    const providers = new Map<string, DelegatedCredentialProvider>();
    return Object.freeze({
        register(provider: DelegatedCredentialProvider) {
            assertProviderShape(provider);
            const existing = providers.get(provider.id);
            if (existing && existing !== provider) {
                throw new IdentitySessionError(`A delegated credential provider "${provider.id}" is already registered.`, IDENTITY_TOKEN_PROVIDER_UNKNOWN, 500);
            }
            providers.set(provider.id, provider);
            registerIdentityRedactionPatterns(provider.redactionPatterns);
            return provider;
        },
        has(id: string) {
            return providers.has(String(id));
        },
        get(id: unknown) {
            const found = typeof id === "string" ? providers.get(id) : undefined;
            if (!found) throw unknownProvider();
            return found;
        },
        ids() {
            return [...providers.keys()];
        },
        checkConfig(env: Env) {
            if (providers.size === 0) throw unknownProvider();
            const out: Record<string, unknown> = {};
            for (const [id, provider] of providers) out[id] = requireSynchronousPolicyResult(provider.checkConfig(env));
            return Object.freeze(out);
        },
    });
}

/** The process-wide registry. It starts empty; the host registers its providers at startup. */
export const delegatedCredentialProviders: DelegatedCredentialRegistry = createDelegatedCredentialRegistry();

/** A bearer credential from a raw value. */
export function bearerCredential(token: string): DelegatedCredential {
    return { kind: "bearer", token: String(token ?? "") };
}

/** Portal host only: credential-envelope storage format, not a browser-adapter or tool-author API. */
export const DELEGATED_CREDENTIAL_ENVELOPE_VERSION = 1;

export interface DelegatedCredentialEnvelopeValue {
    version: number;
    provider: string;
    credentialKind?: string;
    credential: DelegatedCredential;
}

/**
 * Portal host only: encode the credential-envelope storage format. Not a browser-adapter or tool-author API.
 */
export function encodeDelegatedCredential(provider: string, credential: DelegatedCredential): {
    payload: string;
    metadata: { version: number; provider: string; kind: string };
} {
    if (!provider || !credential || typeof credential.kind !== "string" || !credential.kind) {
        throw credentialUnsupported();
    }
    return {
        payload: credential.kind === "bearer" && typeof credential.token === "string"
            ? credential.token
            : JSON.stringify(credential),
        metadata: {
            version: DELEGATED_CREDENTIAL_ENVELOPE_VERSION,
            provider,
            kind: credential.kind,
        },
    };
}

/**
 * Portal host only: decode the credential-envelope storage format. Not a browser-adapter or tool-author API.
 * A metadata-free legacy value is bearer only when the provider accepts bearer and `admitLegacy` admits it for the
 * target. With metadata, the expected provider and declared kind must agree.
 */
export function decodeDelegatedCredential(
    payload: string,
    expectedProvider: string,
    allowedKinds?: readonly string[],
    metadata?: Pick<IdentityCredentialEnvelopeMetadata, "version" | "provider" | "kind">,
    admitLegacy?: (credential: DelegatedCredential) => void,
): {
    version: number;
    provider: string;
    credential: DelegatedCredential;
} {
    if (!metadata) {
        // A legacy value is a bearer value with no recorded owner: only a provider that accepts bearer values and
        // admits this value for this target may use it.
        if (typeof admitLegacy !== "function" || !(allowedKinds ?? ["bearer"]).includes("bearer")) throw credentialUnsupported();
        const credential = bearerCredential(payload);
        requireSynchronousPolicyResult(admitLegacy(credential));
        return { version: 0, provider: expectedProvider, credential };
    }
    if (metadata.version !== DELEGATED_CREDENTIAL_ENVELOPE_VERSION || metadata.provider !== expectedProvider) {
        throw credentialUnsupported();
    }
    const supported = allowedKinds ?? ["bearer"];
    if (!supported.includes(metadata.kind)) throw credentialUnsupported();
    let providerCredential: Record<string, unknown>;
    if (metadata.kind === "bearer") {
        providerCredential = { kind: "bearer", token: payload };
    } else {
        try {
            const decoded = JSON.parse(payload);
            if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) throw credentialUnsupported();
            providerCredential = decoded as Record<string, unknown>;
        } catch {
            throw credentialUnsupported();
        }
        if (providerCredential.kind !== metadata.kind) throw credentialUnsupported();
    }
    return {
        version: metadata.version,
        provider: expectedProvider,
        credential: providerCredential as DelegatedCredential,
    };
}

type IdentityCredentialEnvelopeMetadata = { version: number; provider: string; kind: string };

/** Refuse a credential kind a provider does not apply. */
export function credentialUnsupported(): IdentitySessionError {
    return new IdentitySessionError("This credential kind is not supported here.", IDENTITY_TOKEN_CREDENTIAL_UNSUPPORTED, 500);
}
