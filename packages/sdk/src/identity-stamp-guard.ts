/**
 * All-or-nothing identity rule: a tool call made in an owner-bound tree never acquires a stamp (cluster) credential.
 *
 * Tool handlers of an identity tree run inside runInIdentityTree(). Every stamp credential source in the SDK
 * (DefaultAzureCredential for Foundry, the Anthropic workload-identity token, any provider bearer-token reader)
 * calls assertNoStampCredentialInIdentityTree() before it reads a credential, so such a read throws instead of
 * silently mixing identities. The broker's user token is the only credential a tool call in the tree may use.
 *
 * The service credential (configureServiceCredential, else DefaultAzureCredential) is read through serviceCredential(),
 * which runs this guard first; the PostgreSQL pool's AAD password callback and Foundry's token provider also run it before
 * every token request.
 *
 * Out of scope by design (platform, not tool calls): model inference for the turn itself, and the token requests the
 * artifact blob store's storage pipeline makes after the store was built. They serve platform I/O, not the tool call.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export const IDENTITY_STAMP_CREDENTIAL_REFUSED = "IDENTITY_STAMP_CREDENTIAL_REFUSED";

const KEY = Symbol.for("pilotswarm.identityTree");

interface IdentityTreeScope { readonly sessionId: string }

function storage(): AsyncLocalStorage<IdentityTreeScope> {
    const g = globalThis as any;
    if (!(g[KEY] instanceof AsyncLocalStorage)) g[KEY] = new AsyncLocalStorage<IdentityTreeScope>();
    return g[KEY];
}

export function runInIdentityTree<T>(sessionId: string | undefined, fn: () => T): T {
    return storage().run({ sessionId: sessionId || "" }, fn);
}

/**
 * The provider-owned inference boundary: runs `fn` outside the identity-tree scope, so the provider adapter may read its
 * own credential (an instance key or its workload-identity token) to resolve and send one model call. Only the trusted
 * provider operations of decision-call.ts run here: provider resolution and the HTTP send. Admission, the ledger claim and
 * settlement, callbacks and the caller's continuation after the await stay in the tree (AsyncLocalStorage.exit changes
 * only the context of `fn`, never of its caller). Never pass a tool handler or any caller-supplied code.
 */
export function runAtInferenceBoundary<T>(fn: () => T): T {
    return storage().exit(fn);
}

export function isInIdentityTree(): boolean {
    return storage().getStore() !== undefined;
}

export class IdentityStampCredentialError extends Error {
    readonly code = IDENTITY_STAMP_CREDENTIAL_REFUSED;
    constructor(source: string) {
        super(`${IDENTITY_STAMP_CREDENTIAL_REFUSED}: an owner-bound session cannot use the deployment's own credentials (${source}). `
            + "Only the user's own token may be used in this session.");
        this.name = "IdentityStampCredentialError";
    }
}

/** Throws when called from a tool call in an owner-bound tree. `source` names the credential, never a value. */
export function assertNoStampCredentialInIdentityTree(source: string): void {
    if (isInIdentityTree()) throw new IdentityStampCredentialError(source);
}
