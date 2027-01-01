/**
 * The service credential: the TokenCredential PilotSwarm's own service sites use for Azure resources. A deployment's
 * trusted startup code may hand PilotSwarm the credential it built and checked (for example a WorkloadIdentityCredential
 * from configured values) with configureServiceCredential(); otherwise each site keeps DefaultAzureCredential.
 *
 * The three sites:
 *  - the managed-identity artifact blob store (createSessionBlobStore, PILOTSWARM_BLOB_USE_MANAGED_IDENTITY),
 *  - the PostgreSQL pools' AAD password callback (buildPgPoolConfig, PILOTSWARM_USE_MANAGED_IDENTITY),
 *  - Azure AI Foundry's bearer token provider (foundry-wif model providers).
 *
 * Startup only: once any of the three sites has obtained its credential, configureServiceCredential() throws
 * SERVICE_CREDENTIAL_SEALED, so no site can run on a credential other than the one the others use. It may be called once.
 *
 * Every read goes through serviceCredential(), which runs the user-tree guard first: a read from a tool call in an
 * owner-bound tree throws IDENTITY_STAMP_CREDENTIAL_REFUSED. The pg pool and Foundry also run the guard before each token
 * request.
 */
import { DefaultAzureCredential, type TokenCredential } from "@azure/identity";
import { assertNoStampCredentialInIdentityTree } from "./identity-stamp-guard.js";

export const SERVICE_CREDENTIAL_INVALID = "SERVICE_CREDENTIAL_INVALID";
export const SERVICE_CREDENTIAL_SEALED = "SERVICE_CREDENTIAL_SEALED";

export class ServiceCredentialError extends Error {
    readonly code: typeof SERVICE_CREDENTIAL_INVALID | typeof SERVICE_CREDENTIAL_SEALED;
    constructor(code: typeof SERVICE_CREDENTIAL_INVALID | typeof SERVICE_CREDENTIAL_SEALED, message: string) {
        super(`${code}: ${message}`);
        this.name = "ServiceCredentialError";
        this.code = code;
    }
}

const defaultFactory = (): TokenCredential => new DefaultAzureCredential();

let configured: TokenCredential | null = null;
/** The first site that obtained its credential; configuring is refused from then on. */
let firstUse: string | null = null;
let factory: () => TokenCredential = defaultFactory;

/**
 * Hand PilotSwarm the credential its service sites use (blob store, PostgreSQL AAD auth, Foundry) instead of
 * DefaultAzureCredential. Trusted startup code only, once, before the worker, portal or any client builds a pool, a blob
 * store or a Foundry provider. The credential must be an object with a getToken function; it is never logged.
 */
export function configureServiceCredential(credential: TokenCredential): void {
    if (firstUse !== null) {
        throw new ServiceCredentialError(SERVICE_CREDENTIAL_SEALED,
            `the service credential is fixed once a service site has obtained its credential (${firstUse} already did); `
            + "call configureServiceCredential() in startup code before the worker, portal or client is created.");
    }
    if (configured !== null) throw new ServiceCredentialError(SERVICE_CREDENTIAL_INVALID, "the service credential is configured twice.");
    const candidate = credential as unknown;
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate) || typeof (candidate as TokenCredential).getToken !== "function") {
        throw new ServiceCredentialError(SERVICE_CREDENTIAL_INVALID,
            "configureServiceCredential() needs a TokenCredential: an object with a getToken(scopes, options) function.");
    }
    configured = candidate as TokenCredential;
}

/**
 * @internal The credential a service site uses: the configured one, else a new DefaultAzureCredential (each site caches
 * its own, as before). Runs the user-tree guard first, then fixes the configuration. `source` names the site, never a value.
 */
export function serviceCredential(source: string): TokenCredential {
    assertNoStampCredentialInIdentityTree(source);
    firstUse ??= source;
    return configured ?? factory();
}

/** @internal Tests only: replace the default (unconfigured) credential factory; null restores DefaultAzureCredential. */
export function _setDefaultServiceCredentialFactoryForTests(make: (() => TokenCredential) | null): void {
    factory = make ?? defaultFactory;
}

/** @internal Tests only. */
export function _resetServiceCredentialForTests(): void {
    configured = null;
    firstUse = null;
    factory = defaultFactory;
}
