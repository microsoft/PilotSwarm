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

/** A delegated credential. Phase 1 has one kind; the union grows per provider. */
export type DelegatedCredential = { kind: "bearer"; token: string };

/** A configured target as core sees it. `request` is opaque to core: the provider defines its fields. */
export interface CredentialTarget {
    provider: string;
    key: string;
    request: Record<string, string>;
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

/** What a provider derives from one configured target entry. */
export interface ResolvedCredentialTarget {
    /** The provider's canonical name for what the credential is for. Opaque to core. */
    resource: string;
    /** The request the browser makes for this target. Opaque to core; the bound value of a request. */
    scope: string;
    /** The names a tool may use to address this target. Opaque to core. */
    audiences: string[];
    /** Provider-defined request fields, passed back to the provider and the browser unchanged. */
    request: Record<string, string>;
}

type Env = Record<string, string | undefined>;

export interface DelegatedCredentialProvider {
    readonly id: string;
    readonly delegated: true;
    /** Validate one configured target entry; refuse with IDENTITY_TOKEN_RESOURCE_INVALID. */
    resolveTarget(key: string, value: Record<string, unknown>): ResolvedCredentialTarget;
    /** Check the provider's own deployment settings; refuse when they are missing or malformed. */
    checkConfig(env: Env): unknown;
    /** A browser value to a validated credential. */
    acceptHandoff(target: CredentialTarget, browserValue: string, owner: CredentialOwner, options?: Record<string, unknown>): Promise<ValidatedCredential>;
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

function assertProviderShape(provider: DelegatedCredentialProvider): void {
    const p = provider as any;
    if (!p || typeof p !== "object" || !ID_PATTERN.test(String(p.id ?? "")) || p.delegated !== true
        || typeof p.resolveTarget !== "function" || typeof p.checkConfig !== "function"
        || typeof p.acceptHandoff !== "function" || typeof p.recheck !== "function" || typeof p.apply !== "function"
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
            for (const [id, provider] of providers) out[id] = provider.checkConfig(env);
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

/** Refuse a credential kind a provider does not apply. */
export function credentialUnsupported(): IdentitySessionError {
    return new IdentitySessionError("This credential kind is not supported here.", IDENTITY_TOKEN_CREDENTIAL_UNSUPPORTED, 500);
}
