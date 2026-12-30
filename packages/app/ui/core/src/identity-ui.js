/** Shared identity-session helpers (the Identity picker, bound identities, the owner-bound label) for the portal and the host. */
// Plain status text for identity refusals. The code stays on ui.statusCode.
export const IDENTITY_CREATE_OPTION_REFUSED = "Sessions with this identity cannot use this create option. The session was not created.";
export const IDENTITY_SHARE_REFUSED = "This session cannot be shared.";

export function identityRefusalText(error) {
    const code = error?.code;
    const status = Number(error?.status);
    if (code === "IDENTITY_SESSIONS_DISABLED") return "This identity is unavailable on this deployment. The session was not created.";
    if (code === "IDENTITY_SESSION_DENIED") {
        // The server names why an agent cannot run as you; show it as it is.
        if (status === 400 && /^This identity is not available /.test(String(error?.message ?? ""))) {
            return `${String(error.message).replace(/\.?\s*$/, "")}. The session was not created.`;
        }
        return status === 400 ? IDENTITY_CREATE_OPTION_REFUSED : "This action is not allowed for the signed-in owner.";
    }
    if (code === "IDENTITY_FACTS_DISABLED") return "The fact store is off in this session.";
    return null;
}

export const RUN_AS_ME_WORKFLOW_OFF = "Workflows cannot use this identity";
export const RUN_AS_ME_AGENT_UNKNOWN = "Not available with this identity on this deployment";

/**
 * Why the highlighted picker row cannot use a non-default identity, or null when it can. Generic always can, and a folder
 * row starts nothing, so it has no rules; a Workflow or a
 * named agent can when its row says so (the server computes it; it decides again at create). The row names each identity
 * that has limits; one it does not name has none. An older server gives one answer for all of them, and a row without an
 * answer stays off.
 */
export function runAsMeOffReason(item, identityId = null) {
    if (!item || item.kind === "generic" || item.kind === "section") return null;
    const named = item.runAsMe?.identities;
    const perIdentity = identityId !== null && named !== null && typeof named === "object";
    if (perIdentity && !Object.hasOwn(named, identityId)) return null;
    const state = perIdentity ? named[identityId] : item.runAsMe;
    if (state?.eligible === true) return null;
    if (typeof state?.reason === "string" && state.reason) return state.reason;
    return item.kind === "workflow" ? RUN_AS_ME_WORKFLOW_OFF : RUN_AS_ME_AGENT_UNKNOWN;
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
            notice: Array.isArray(row.notice) ? row.notice.map(textOrNull).filter(Boolean) : [],
            default: row.default === true,
            sandbox: row.sandbox !== false,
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
 * The picker's identity options for the highlighted row. An unavailable identity is off with its reason. An identity
 * follows the row's rules for it (runAsMeOffReason); the default has rules only when the row names it.
 */
export function identityOptionsForSelection(identity, selectedItem) {
    const options = Array.isArray(identity?.options) ? identity.options : [];
    return options.map((row) => {
        const reason = !row.available ? (row.unavailableReason ?? IDENTITY_UNAVAILABLE) : (!row.default || Object.hasOwn(selectedItem?.runAsMe?.identities ?? {}, row.id) ? runAsMeOffReason(selectedItem, row.id) : null);
        return { id: row.id, label: row.label, description: row.description ?? null, notice: row.notice ?? [], default: row.default, enabled: reason === null,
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

/** Why the chosen identity and the highlighted row do not go together, naming both and what the person can do. */
function identityConflictText(selectedItem, chosen) {
    const name = selectedItem?.title || selectedItem?.agentName || selectedItem?.name || "This choice";
    const reason = String(chosen.reason || "").replace(/^Off for this identity: /, "It needs what this identity cannot use: ").replace(/\.?\s*$/, "");
    return `${name} cannot run with ${chosen.label}.${reason ? ` ${reason}.` : ""} Choose another identity or another agent.`;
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
        : !chosen.enabled ? identityConflictText(selectedItem, chosen) : null;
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
        // The person's choice is kept when the row cannot use it; this says why, and Create stays off.
        conflict: chosen && !chosen.enabled ? refusal : null,
        refusal,
    };
}

/** Whether `identityId` may be chosen in the picker for the highlighted row. */
export function identitySelectable(identity, selectedItem, identityId) {
    return identityOptionsForSelection(identity, selectedItem).some((row) => row.id === identityId && row.enabled);
}

/**
 * Whether a session is bound to an identity other than the default (cluster) identity: an owner-bound session, or one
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

/** The typed code of a share refused by the session identity's policy (the server's one decision). */
export const SHARING_DISABLED_BY_IDENTITY_POLICY = "SHARING_DISABLED_BY_IDENTITY_POLICY";
/** Shown when a session's sharing decision is missing or malformed (Developer default pending Architect, Q5). */
export const SHARING_UNKNOWN_TEXT = "Sharing status is unavailable. Refresh to try again.";

/** Why a write share is off when the server gave no reason. */
export const SHARING_READ_ONLY_TEXT = "This session can be shared to read only.";
/** Shown where an owner may give write access to a session that acts with their sign-in. */
export const SHARED_SIGN_IN_WARNING = "People with write access can use your sign-in through this session.";
/** Why a session that acts with its owner's sign-in has no public canvas link. */
export const OWNER_SIGN_IN_LINK_TEXT = "Public links are not available for sessions that use your sign-in.";

/** The sharing state for a public canvas link: also off for a session that acts with its owner's sign-in. */
export function publicLinkSharingState(state) {
    return state?.state === "allowed" && state.usesOwnerSignIn ? { state: "disabled", reason: OWNER_SIGN_IN_LINK_TEXT } : state;
}

/** Whether `viewer` (the signed-in principal) is known not to own the session. */
export function sessionOwnedByAnother(session, viewer) {
    const owner = session?.owner;
    return Boolean(owner?.subject && viewer && typeof viewer === "object" && viewer.subject)
        && (String(owner.provider) !== String(viewer.provider) || String(owner.subject) !== String(viewer.subject));
}

/** A well-formed disabled decision from the server, or null. Its reason is display text only: never parsed. */
export function sharingDisabledDecision(value) {
    if (!value || typeof value !== "object" || value.allowed !== false || value.reasonCode !== SHARING_DISABLED_BY_IDENTITY_POLICY) return null;
    const reason = typeof value.reason === "string" ? value.reason.trim() : "";
    if (!reason || reason.length > 240) return null;
    return { allowed: false, reasonCode: SHARING_DISABLED_BY_IDENTITY_POLICY, reason };
}

/**
 * A session's sharing state from the server's decision on its view (`sharing`), never from its identity's id, label or
 * mode: "allowed" (the ordinary checks apply), "disabled" with the server's reason, or "unknown" (missing or malformed:
 * sharing actions stay disabled until a refresh brings a decision). An allowed session that may be shared to read only
 * carries `writeReason`; one that acts with its owner's sign-in carries `usesOwnerSignIn`.
 */
export function sessionSharingState(session) {
    const sharing = session?.sharing;
    if (sharing && typeof sharing === "object" && sharing.allowed === true) {
        return { state: "allowed", reason: null,
            ...(sharing.access === "read" ? { writeReason: textOrNull(sharing.reason) ?? SHARING_READ_ONLY_TEXT } : {}),
            ...(sharing.usesOwnerSignIn === true ? { usesOwnerSignIn: true } : {}) };
    }
    const disabled = sharingDisabledDecision(sharing);
    if (disabled) return { state: "disabled", reason: disabled.reason };
    return { state: "unknown", reason: SHARING_UNKNOWN_TEXT };
}

/** Whether a sharing action may be offered: only on the server's { allowed: true }. */
export function sessionAllowsSharing(session) {
    return sessionSharingState(session).state === "allowed";
}

/** The Settings section title; the pane's text and rows are in identity-connected-sessions.js (loaded with the pane). */
export const CONNECTED_SESSIONS_TITLE = "Connected sessions";

/** Keep only the non-secret fields of a connected-session row in UI state. */
export function pickConnectedSessionRow(row) {
    const keep = ["resource", "resourceDisplayName", "credentialBrowser", "sessionId", "sessionShortId", "sessionTitle", "lastApprovedAtUtc", "accessTokenExpiresAtUtc", "lastServedAtUtc"];
    return Object.fromEntries(keep.map((k) => [k, row?.[k] ?? null]));
}

/** The Inspector tab of an owner-bound session that lists the calls made as its owner; its text and rows are in identity-tool-calls.js. */
export const IDENTITY_TOOL_CALLS_TAB = "asYou";
export const IDENTITY_TOOL_CALLS_TAB_LABEL = "Your sign-in";
export const IDENTITY_TOOL_CALLS_LOAD_FAILED = "Could not load the calls made with your sign-in. Try again.";

/**
 * The sign-in calls tab is offered only for a session that uses its owner's sign-in (the server's user mode, or the legacy
 * user sentinel), only to that owner (`viewer`, when known), and only when the transport can read its calls. Another
 * identity makes no such calls.
 */
export function identityToolCallsTabVisible(session, transport, viewer = null) {
    return Boolean(session) && !session.isGroup && !sessionOwnedByAnother(session, viewer) && (session.identityMode === "user" || session.identityId === LEGACY_USER_IDENTITY_ID)
        && typeof transport?.listIdentityToolCalls === "function";
}

/** The Inspector tabs for a session: the usual ones, plus "As you" where identityToolCallsTabVisible allows it. */
export function inspectorTabsForSession(tabs, session, transport, viewer = null) {
    const base = Array.isArray(tabs) ? [...tabs] : [];
    return identityToolCallsTabVisible(session, transport, viewer) ? [...base, IDENTITY_TOOL_CALLS_TAB] : base;
}

/** Keep only the display fields of a call made as the owner in UI state. */
export function pickIdentityToolCallRow(row) {
    const keep = ["startedAt", "endedAt", "tool", "host", "resource", "outcome", "step"];
    return Object.fromEntries(keep.map((k) => [k, row?.[k] ?? null]));
}
