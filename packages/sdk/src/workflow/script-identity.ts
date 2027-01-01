/**
 * Workflow scripts and the identity of their session: a script runs on the worker like any other; only the tools it calls
 * depend on the identity.
 */
import { DEFAULT_IDENTITY_MODE } from "../identity-base.js";

/** Prefix of a tool call that a script in an owner-bound tree cannot make. */
export const IDENTITY_TOOL_DENIED = "IDENTITY_TOOL_DENIED";
/** Prefix of a run refused because the identity of its session was missing, unknown or could not be read. */
export const IDENTITY_LOOKUP_FAILED = "IDENTITY_LOOKUP_FAILED";

export function identityToolDeniedMessage(name: string): string {
    return `${IDENTITY_TOOL_DENIED}: tool ${name} is not available to scripts in identity sessions yet`;
}

/** An Error with a string code (the script sees both on its rejected callTool). */
export function scriptToolError(message: string): Error & { code: string } {
    const code = message.slice(0, message.indexOf(":") > 0 ? message.indexOf(":") : message.length);
    return Object.assign(new Error(message), { code });
}

/** The catalog read classification needs (optional: a catalog without it cannot classify, so the run is refused). */
export interface ScriptIdentityCatalog {
    getSessionIdentity?(sessionId: string): Promise<{ mode: string } | null>;
}

export type ScriptIdentityClass =
    | { kind: "default" }
    | { kind: "user" }
    | { kind: "refused"; message: string };

/** The refusal of a script run whose session identity could not be established. */
export function scriptIdentityLookupFailedMessage(workflowSessionId: string, why = "the identity lookup failed"): string {
    return `${IDENTITY_LOOKUP_FAILED}: the identity of session ${workflowSessionId} could not be `
        + `established (${why}), so this script run was refused; it never runs with the worker's credentials.`;
}

/**
 * Whose tools a script of `workflowSessionId` calls. The script itself runs the same way for every identity (runner.ts).
 * "default": the session's own tool grant. "user" (an owner-bound tree): tools that act as the owner. Anything else (no
 * lookup, a lookup that throws, no such session, an unknown mode) refuses this run: it never falls back to "default".
 */
export async function classifyScriptIdentity(catalog: ScriptIdentityCatalog | null | undefined, workflowSessionId: string): Promise<ScriptIdentityClass> {
    const refused = (why: string): ScriptIdentityClass => ({ kind: "refused", message: scriptIdentityLookupFailedMessage(workflowSessionId, why) });
    let lookup: ScriptIdentityCatalog["getSessionIdentity"];
    try { lookup = catalog?.getSessionIdentity; } catch { return refused("the catalog could not be read"); }
    // Neither this process's identity setting nor a store's schema proves what a persisted session is: only the lookup's
    // answer for this session does. The real catalog answers { mode: "default" } for every live session on a store
    // without the identity columns, so identity-off deployments run scripts as before.
    if (typeof lookup !== "function") return refused("this server cannot look up session identities");
    let identity: unknown;
    try { identity = await lookup.call(catalog, workflowSessionId); } catch { return refused("the identity lookup failed"); }
    if (identity === null || identity === undefined) return refused("the identity lookup returned no identity for the session");
    if (typeof identity !== "object") return refused("the identity lookup returned an unknown value");
    let mode: unknown;
    try { mode = (identity as { mode?: unknown }).mode; } catch { return refused("the identity lookup returned an unreadable value"); }
    if (mode === DEFAULT_IDENTITY_MODE) return { kind: DEFAULT_IDENTITY_MODE };
    if (mode === "user") return { kind: "user" };
    return refused(`unknown identity mode ${JSON.stringify(String(mode)).slice(0, 40)}`);
}
