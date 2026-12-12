/**
 * All-or-nothing identity rule: a tool call made in a Run-as-me tree never acquires a stamp (cluster) credential.
 *
 * Tool handlers of an identity tree run inside runInIdentityTree(). Every stamp credential source in the SDK
 * (DefaultAzureCredential for Foundry, the Anthropic workload-identity token, any provider bearer-token reader)
 * calls assertNoStampCredentialInIdentityTree() before it reads a credential, so such a read throws instead of
 * silently mixing identities. The broker's user token is the only credential a tool call in the tree may use.
 *
 * Out of scope by design (platform, not tool calls): model inference for the turn itself, the session store
 * (PostgreSQL pool) and the artifact blob store. They run outside the tool-handler async context.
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

export function isInIdentityTree(): boolean {
    return storage().getStore() !== undefined;
}

export class IdentityStampCredentialError extends Error {
    readonly code = IDENTITY_STAMP_CREDENTIAL_REFUSED;
    constructor(source: string) {
        super(`${IDENTITY_STAMP_CREDENTIAL_REFUSED}: a Run-as-me session cannot use the cluster identity (${source}). `
            + "Only the user's own token may be used in this session.");
        this.name = "IdentityStampCredentialError";
    }
}

/** Throws when called from a tool call in a Run-as-me tree. `source` names the credential, never a value. */
export function assertNoStampCredentialInIdentityTree(source: string): void {
    if (isInIdentityTree()) throw new IdentityStampCredentialError(source);
}
