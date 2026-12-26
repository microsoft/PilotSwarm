/**
 * The retired owner-bound settings, and the session-interaction helper an interaction rule may use.
 *
 * What a session may use (Workflows, canvases, canvas scripts, canvas KV, canvas apps, the fact store) is declared per
 * identity in its registration (`policy.features`, identity-registry.ts), never by a process-wide setting. The
 * PILOTSWARM_USER_SESSION_* variables and the `userSessionSettings` worker option are retired: any of them present (any
 * value, empty included) stops the worker, portal, MCP server or any other reader at startup with
 * USER_SESSION_SETTINGS_RETIRED, naming the keys and never their values.
 *
 * Always on: a session's binding is inherited from its root and cannot change, a tree never mixes bindings, and a user
 * token never leaves the user's tree.
 */

export const USER_SESSION_SETTINGS_RETIRED = "USER_SESSION_SETTINGS_RETIRED";
/** The refusal of a create that would run a Workflow as you when its identity does not declare Workflows. */
export const WORKFLOWS_NOT_AS_YOU = "This deployment does not run Workflows with this identity.";
export const USER_SESSION_SETTING_PREFIX = "PILOTSWARM_USER_SESSION_";

export type UserSessionInteraction = "isolated" | "open";

/** The interaction setting an interaction rule passes to sessionInteractionPermits. */
export interface UserSessionSettings {
    /** isolated: no interaction across a binding difference (default vs user, or one user tree vs another). open: allowed. */
    readonly interaction: UserSessionInteraction;
}

/** The interaction an implicit registry (nothing registered) uses; part of its configuration fingerprint. */
export const IMPLICIT_SESSION_INTERACTION: UserSessionInteraction = "open";

function retired(message: string): Error {
    const error = new Error(`${USER_SESSION_SETTINGS_RETIRED}: ${message}`);
    (error as Error & { code: string }).code = USER_SESSION_SETTINGS_RETIRED;
    return error;
}

/**
 * Throws USER_SESSION_SETTINGS_RETIRED when `env` holds any PILOTSWARM_USER_SESSION_* key (whatever its value, empty
 * included) or `options` gives the retired `userSessionSettings` option. The message names the keys and the fix; it never
 * holds a value. Every process that seals the identity registry calls it before registration or work.
 */
export function assertNoUserSessionSettings(
    env: Record<string, string | undefined> | null | undefined = process.env,
    options?: { userSessionSettings?: unknown } | null,
): void {
    const names = Object.keys(env ?? {}).filter((name) => name.startsWith(USER_SESSION_SETTING_PREFIX)).sort();
    const option = options != null && typeof options === "object" && Object.hasOwn(options, "userSessionSettings")
        && options.userSessionSettings !== undefined;
    if (names.length === 0 && !option) return;
    const what = [
        ...(names.length ? [`the environment sets ${names.join(", ")}`] : []),
        ...(option ? ["the userSessionSettings option is given"] : []),
    ].join(" and ");
    throw retired(`${what}. These settings are retired: declare what each identity may use in its registration `
        + "(registerIdentity policy.features: workflows, canvas, canvasScripts, canvasActions, canvasKv, canvasApps, facts), then remove them.");
}

/** One side of an interaction: its binding mode, the user it is bound to (user mode) and its tree root. */
export interface InteractionParty {
    /** "default" or "user"; anything else is unknown and permits nothing. */
    identityMode?: string | null;
    /** The stored identity name (CMS 0114), when the row has one; resolved through the identity registry. */
    identityId?: string | null;
    /** The stored provider pin (CMS 0114), resolved with the name; missing or wrong: the party is unknown. */
    binding?: string | null;
    identity?: { provider?: string | null; subject?: string | null } | null;
    rootSessionId?: string | null;
}

function userKey(party: InteractionParty): string | null {
    const provider = party.identity?.provider;
    const subject = party.identity?.subject;
    if (typeof provider !== "string" || typeof subject !== "string" || !provider.trim() || !subject.trim()) return null;
    return JSON.stringify([provider, subject]);
}

function knownParty(party: InteractionParty): boolean {
    if (party.identityMode === "default") return true;
    return party.identityMode === "user" && userKey(party) !== null
        && typeof party.rootSessionId === "string" && party.rootSessionId !== "";
}

/**
 * The interaction rule between two sessions. Two default sessions may interact. Two user sessions of the same user and the
 * same tree may interact. An unknown or malformed side permits nothing. Every other pair (default and user, or two user
 * trees) may interact only when `interaction` is open.
 */
export function sessionInteractionPermits(
    a: InteractionParty,
    b: InteractionParty,
    settings: Pick<UserSessionSettings, "interaction"> = { interaction: IMPLICIT_SESSION_INTERACTION },
): boolean {
    if (a.identityMode === "default" && b.identityMode === "default") return true;
    if (!knownParty(a) || !knownParty(b)) return false;
    if (a.identityMode === "user" && b.identityMode === "user" && userKey(a) === userKey(b) && a.rootSessionId === b.rootSessionId) return true;
    return settings.interaction === "open";
}

/** The rule with interaction fixed to isolated: for user-token paths, which never cross a tree whatever the setting. */
export const SAME_TREE_ONLY: Pick<UserSessionSettings, "interaction"> = Object.freeze({ interaction: "isolated" });
