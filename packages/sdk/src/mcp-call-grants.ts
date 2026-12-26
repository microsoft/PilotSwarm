/**
 * IDENT-MANIFEST step 5 (Security F1): one grant per live credentialed MCP call.
 *
 * When the worker writes an authorized tools/call frame to a STDIO host whose server binding has a credential target,
 * it issues a grant for exactly that call: the session, the canonical server, the host generation, the policy
 * generation, the method, the executor Y, the session's verified owner and the credential target. The grant id reaches
 * the process only inside that frame (params._meta["pilotswarm/grant"]); a relay-aware server echoes it, with the
 * method, on each relay frame it sends for the call. The relay honors a frame only under a live grant of its session,
 * server, method and current policy generation, and sends with Y's credential itself.
 *
 * A grant ends when the call's response or error reaches the worker, when the call is cancelled, when its host is
 * rebound, torn down or revoked, and on every policy publication. An ended grant is never live again. A public server's
 * calls (no credential target) get no grant at all.
 */
import { randomBytes } from "node:crypto";
import { mcpToolPolicyGeneration, onMcpToolPolicyPublished } from "./identity-registry.js";

/** The relay frame's grant is missing, unknown, ended, or belongs to another session, server, method or generation. */
export const IDENTITY_RELAY_GRANT_INVALID = "IDENTITY_RELAY_GRANT_INVALID";
/** Where the grant id travels in the tools/call frame written to the process. */
export const MCP_CALL_GRANT_META_KEY = "pilotswarm/grant";

export interface McpCallGrant {
    readonly grantId: string;
    readonly sessionId: string;
    /** The canonical server id. */
    readonly server: string;
    readonly hostGeneration: number;
    readonly policyGeneration: number;
    /** The exact wire method of the call. */
    readonly method: string;
    /** Y. */
    readonly executor: string;
    /** The session's verified owner ("provider\u0001subject"), or null. */
    readonly owner: string | null;
    /** The binding's credential target. */
    readonly target: string;
    live: boolean;
    endedBy?: string;
}

const grants = new Map<string, McpCallGrant>();
const MAX_ENDED = 1_000;
const ended: string[] = [];

function end(grant: McpCallGrant, reason: string): void {
    if (!grant.live) return;
    grant.live = false;
    grant.endedBy = reason;
    ended.push(grant.grantId);
    // Ended grants are kept briefly (a late frame naming one is still recognized as ended), then forgotten.
    while (ended.length > MAX_ENDED) grants.delete(ended.shift()!);
}

/** Issue a live grant for one call; answers its id. */
export function issueMcpCallGrant(grant: Omit<McpCallGrant, "grantId" | "live" | "endedBy">): string {
    const grantId = randomBytes(24).toString("base64url");
    grants.set(grantId, { ...grant, grantId, live: true });
    return grantId;
}

/** End one grant (completion, error, cancellation). */
export function endMcpCallGrant(grantId: string | null | undefined, reason: string): void {
    const grant = typeof grantId === "string" ? grants.get(grantId) : undefined;
    if (grant) end(grant, reason);
}

/** End every live grant the predicate selects (host rebind, teardown, revocation). */
export function endMcpCallGrants(select: (grant: Readonly<McpCallGrant>) => boolean, reason: string): void {
    for (const grant of grants.values()) if (grant.live && select(grant)) end(grant, reason);
}

/** The live grant of this id, or null (unknown, ended, or issued under an earlier policy generation). */
export function liveMcpCallGrant(grantId: unknown): Readonly<McpCallGrant> | null {
    const grant = typeof grantId === "string" ? grants.get(grantId) : undefined;
    if (!grant?.live) return null;
    if (grant.policyGeneration !== mcpToolPolicyGeneration()) { end(grant, "policy-published"); return null; }
    return grant;
}

// Every policy publication ends every grant issued under an earlier generation.
onMcpToolPolicyPublished((generation) => endMcpCallGrants((grant) => grant.policyGeneration !== generation, "policy-published"));

/** @internal Tests: every grant still known (live and recently ended). */
export function mcpCallGrantsForTests(): Readonly<McpCallGrant>[] {
    return [...grants.values()].map((grant) => ({ ...grant }));
}

/** @internal Tests only. */
export function resetMcpCallGrantsForTests(): void {
    grants.clear();
    ended.length = 0;
}
