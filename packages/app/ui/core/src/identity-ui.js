/** Shared identity-session helpers (the Identity picker, bound identities, "Run as me") for the portal and the host. */
// Plain status text for identity refusals. The code stays on ui.statusCode.
export const IDENTITY_CREATE_OPTION_REFUSED = "Run as me sessions cannot use this create option. The session was not created.";
export const IDENTITY_SHARE_REFUSED = "This session cannot be shared.";

export function identityRefusalText(error) {
    const code = error?.code;
    const status = Number(error?.status);
    if (code === "IDENTITY_SESSIONS_DISABLED") return "Run as me is unavailable on this deployment. The session was not created.";
    if (code === "IDENTITY_SESSION_DENIED") {
        // The server names why an agent cannot run as you; show it as it is.
        if (status === 400 && /^Run as me is not available /.test(String(error?.message ?? ""))) {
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

// Sentinels the session catalog carries for rows bound before identities had ids.
export const LEGACY_MANAGED_IDENTITY_ID = "@legacy-managed";
export const LEGACY_USER_IDENTITY_ID = "@legacy-user";

export const IDENTITY_PICKER_LABEL = "Identity";
export const IDENTITY_PICKER_TOOLTIP = "The identity this session's tools use. You cannot change this later.";
const IDENTITY_UNAVAILABLE = "Unavailable";
const textOrNull = (value) => (typeof value === "string" && value.trim() ? value : null);

/**
 * The identities a new session may bind, as listBindableIdentities answered them: rows without an id are dropped,
 * labels are kept as given (else the id), and the default comes first. Throws when the answer holds no list, so a
 * caller never mistakes an unreadable answer for an empty one.
 */
export function normalizeBindableIdentities(response) {
    if (!response || !Array.isArray(response.identities)) throw new Error("The server returned no identity list.");
    const rows = response.identities
        .filter((row) => typeof row?.id === "string" && row.id !== "")
        .map((row) => ({
            id: row.id,
            label: textOrNull(row.label) ?? row.id,
            description: textOrNull(row.description),
            default: row.default === true,
            available: row.available !== false,
            unavailableReason: textOrNull(row.unavailableReason),
            fix: textOrNull(row.fix),
        }));
    return [...rows.filter((row) => row.default), ...rows.filter((row) => !row.default)];
}

/** The id of the default identity in a normalized list, or null. */
export function defaultIdentityIdOf(identities) {
    return Array.isArray(identities) ? identities.find((row) => row.default)?.id ?? null : null;
}

/**
 * The picker's identity options for the highlighted row. An unavailable identity is off with its reason. Every
 * non-default identity follows the row's Run as me rules (runAsMeOffReason); the default is always selectable.
 */
export function identityOptionsForSelection(identity, selectedItem) {
    const options = Array.isArray(identity?.options) ? identity.options : [];
    const rowOff = runAsMeOffReason(selectedItem);
    return options.map((row) => {
        const reason = !row.available ? (row.unavailableReason ?? IDENTITY_UNAVAILABLE) : (!row.default ? rowOff : null);
        return { id: row.id, label: row.label, description: row.description ?? null, default: row.default, enabled: reason === null,
            reason, fix: !row.available ? row.fix ?? null : null };
    });
}

export const IDENTITY_LOADING_TEXT = "Loading identities…";
export const IDENTITY_LOAD_FAILED_TEXT = "Could not load identities.";
export const IDENTITY_EMPTY_TEXT = "No identities are available.";

/** The identity the picker preselects: the default, else the only identity; null when there is no single choice. */
export function initialIdentityId(options) {
    const list = Array.isArray(options) ? options : [];
    return defaultIdentityIdOf(list) ?? (list.length === 1 ? list[0].id : null);
}

/**
 * The picker's Identity section for the highlighted row: its state (loading, error, ready), the options with their
 * row rules, the selection, the one message to show in place of the options, and whether Create may go ahead (with
 * the reason when it may not).
 */
export function identityPickerView(identity, selectedItem) {
    if (!identity) return null;
    const status = identity.status ?? (identity.error ? "error" : "ready");
    const options = status === "ready" ? identityOptionsForSelection(identity, selectedItem) : [];
    const selectedId = status === "ready" ? identity.selectedId ?? null : null;
    const chosen = options.find((row) => row.id === selectedId) || null;
    const message = status === "loading" ? IDENTITY_LOADING_TEXT
        : status === "error" ? IDENTITY_LOAD_FAILED_TEXT
        : options.length === 0 ? IDENTITY_EMPTY_TEXT : null;
    const refusal = status === "loading" ? "Identities are still loading."
        : status === "error" ? IDENTITY_LOAD_FAILED_TEXT
        : options.length === 0 ? IDENTITY_EMPTY_TEXT
        : !chosen ? "Choose an identity."
        : !chosen.enabled ? `${String(chosen.reason || "This identity cannot be used here").replace(/\.?\s*$/, "")}.` : null;
    return {
        label: IDENTITY_PICKER_LABEL,
        tooltip: IDENTITY_PICKER_TOOLTIP,
        status,
        options,
        selectedId,
        error: status === "error" ? identity.error ?? null : null,
        message,
        canRetry: status === "error",
        readOnly: status === "ready" && options.length === 1,
        canCreate: refusal === null,
        refusal,
    };
}

/** Whether `identityId` may be chosen in the picker for the highlighted row. */
export function identitySelectable(identity, selectedItem, identityId) {
    return identityOptionsForSelection(identity, selectedItem).some((row) => row.id === identityId && row.enabled);
}

/**
 * Whether a session is bound to an identity other than the default (cluster) identity: a Run as me session, or one
 * whose identityId names a known non-default identity. A legacy managed row never is; with no default known, only the
 * user mode and the legacy user sentinel decide.
 */
export function sessionBoundToNonDefaultIdentity(session, defaultIdentityId = null) {
    if (!session || session.isGroup) return false;
    if (session.identityMode === "user") return true;
    const id = session.identityId;
    if (typeof id !== "string" || id === "" || id === LEGACY_MANAGED_IDENTITY_ID) return false;
    if (id === LEGACY_USER_IDENTITY_ID) return true;
    return typeof defaultIdentityId === "string" && defaultIdentityId !== "" && id !== defaultIdentityId;
}

/** The last loaded identity list in UI state (normalized), or []. */
export function bindableIdentitiesOf(state) {
    return Array.isArray(state?.bindableIdentities?.items) ? state.bindableIdentities.items : [];
}

/** The default identity id from the last loaded identity list, or null. */
export function defaultBindableIdentityId(state) {
    return defaultIdentityIdOf(bindableIdentitiesOf(state));
}

/**
 * A session's bound identity, read-only: the session view's identityLabel when it carries one, else the label from
 * the last loaded identity list, else the raw id; null when unbound.
 */
export function sessionIdentityLabel(state, session) {
    const viewLabel = textOrNull(session?.identityLabel);
    if (viewLabel) return viewLabel;
    const id = session?.identityId;
    if (typeof id !== "string" || id === "") return null;
    return bindableIdentitiesOf(state).find((row) => row.id === id)?.label ?? id;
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

/**
 * The "As you" tab is offered only for a session bound to a non-default identity (sessionBoundToNonDefaultIdentity),
 * and only when the transport can read its calls.
 */
export function identityToolCallsTabVisible(session, transport, defaultIdentityId = null) {
    return sessionBoundToNonDefaultIdentity(session, defaultIdentityId)
        && typeof transport?.listIdentityToolCalls === "function";
}

/** The Inspector tabs for a session: the usual ones, plus "As you" where identityToolCallsTabVisible allows it. */
export function inspectorTabsForSession(tabs, session, transport, defaultIdentityId = null) {
    const base = Array.isArray(tabs) ? [...tabs] : [];
    return identityToolCallsTabVisible(session, transport, defaultIdentityId) ? [...base, IDENTITY_TOOL_CALLS_TAB] : base;
}

/** Keep only the display fields of a call made as the owner in UI state. */
export function pickIdentityToolCallRow(row) {
    const keep = ["startedAt", "endedAt", "tool", "host", "resource", "outcome", "step"];
    return Object.fromEntries(keep.map((k) => [k, row?.[k] ?? null]));
}
