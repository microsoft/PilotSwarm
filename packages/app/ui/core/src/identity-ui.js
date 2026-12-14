/** Shared "Run as me" (identity session) helpers for the portal and the host. */
// Plain status text for identity refusals. The code stays on ui.statusCode.
export const IDENTITY_CREATE_OPTION_REFUSED = "Run as me sessions cannot use this create option. The session was not created.";
export const IDENTITY_SHARE_REFUSED = "This session cannot be shared.";

export function identityRefusalText(error) {
    const code = error?.code;
    const status = Number(error?.status);
    if (code === "IDENTITY_SESSIONS_DISABLED") return "Run as me is unavailable on this deployment. The session was not created.";
    if (code === "IDENTITY_SESSION_DENIED") {
        // The server names why an agent cannot run as you; show it as it is.
        if (status === 400 && /^Run as me is not available for /.test(String(error?.message ?? ""))) {
            return `${String(error.message).replace(/\.?\s*$/, "")}. The session was not created.`;
        }
        return status === 400 ? IDENTITY_CREATE_OPTION_REFUSED : "This action is not allowed for the signed-in owner.";
    }
    if (code === "IDENTITY_FACTS_DISABLED") return "The fact store is off in this Run as me session.";
    return null;
}

export const RUN_AS_ME_WORKFLOW_OFF = "Workflows cannot run as you";
export const RUN_AS_ME_AGENT_UNKNOWN = "Not available as you on this deployment";

/**
 * Why the highlighted picker row cannot run as you, or null when it can. Generic always can; a Workflow never does; a
 * named agent can when its row says so (the workers compute it from what the agent declares; the server decides again).
 */
export function runAsMeOffReason(item) {
    if (!item || item.kind === "generic") return null;
    if (item.kind === "workflow") return RUN_AS_ME_WORKFLOW_OFF;
    const state = item.runAsMe;
    if (state?.eligible === true) return null;
    return typeof state?.reason === "string" && state.reason ? state.reason : RUN_AS_ME_AGENT_UNKNOWN;
}

/**
 * The "Run as me" box as the picker shows it for the highlighted row: off and disabled when the deployment or the
 * sign-in does not allow it, or when the row cannot run as you (with the row's reason); otherwise the owner's choice.
 */
export function runAsMeForSelection(runAsMe, selectedItem) {
    if (!runAsMe) return null;
    if (runAsMe.enabled !== true) return { checked: false, enabled: false, reason: runAsMe.reason ?? null };
    const off = runAsMeOffReason(selectedItem);
    if (off) return { checked: false, enabled: false, reason: off };
    return { checked: runAsMe.checked === true, enabled: true, reason: null };
}

/** Identity ("Run as me") sessions are never shared; every other session follows the usual sharing rules. */
export function sessionAllowsSharing(session) {
    return session?.identityMode !== "user";
}

/** The Settings section title; the pane's text and rows are in identity-connected-sessions.js (loaded with the pane). */
export const CONNECTED_SESSIONS_TITLE = "Connected sessions";

/** Keep only the non-secret fields of a connected-session row in UI state. */
export function pickConnectedSessionRow(row) {
    const keep = ["resource", "resourceDisplayName", "credentialBrowser", "sessionId", "sessionShortId", "sessionTitle", "lastApprovedAtUtc", "accessTokenExpiresAtUtc", "lastServedAtUtc"];
    return Object.fromEntries(keep.map((k) => [k, row?.[k] ?? null]));
}

/** The Inspector tab of a Run as me session that lists the calls made as its owner; its text and rows are in identity-tool-calls.js. */
export const IDENTITY_TOOL_CALLS_TAB = "asYou";
export const IDENTITY_TOOL_CALLS_TAB_LABEL = "As you";
export const IDENTITY_TOOL_CALLS_LOAD_FAILED = "Could not load the calls made as you. Try again.";

/** The "As you" tab is offered only for a Run as me session, and only when the transport can read its calls. */
export function identityToolCallsTabVisible(session, transport) {
    return Boolean(session) && session.identityMode === "user" && !session.isGroup
        && typeof transport?.listIdentityToolCalls === "function";
}

/** The Inspector tabs for a session: the usual ones, plus "As you" where identityToolCallsTabVisible allows it. */
export function inspectorTabsForSession(tabs, session, transport) {
    const base = Array.isArray(tabs) ? [...tabs] : [];
    return identityToolCallsTabVisible(session, transport) ? [...base, IDENTITY_TOOL_CALLS_TAB] : base;
}

/** Keep only the display fields of a call made as the owner in UI state. */
export function pickIdentityToolCallRow(row) {
    const keep = ["startedAt", "endedAt", "tool", "host", "resource", "outcome", "step"];
    return Object.fromEntries(keep.map((k) => [k, row?.[k] ?? null]));
}
