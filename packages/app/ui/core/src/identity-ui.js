/** Shared "Run as me" (identity session) helpers for the portal and the host. */
// Plain status text for identity refusals. The code stays on ui.statusCode.
export const IDENTITY_CREATE_OPTION_REFUSED = "Run as me sessions cannot use this create option. The session was not created.";
export const IDENTITY_SHARE_REFUSED = "This session cannot be shared.";

export function identityRefusalText(error) {
    const code = error?.code;
    const status = Number(error?.status);
    if (code === "IDENTITY_SESSIONS_DISABLED") return "Run as me is unavailable on this deployment. The session was not created.";
    if (code === "IDENTITY_SESSION_DENIED") {
        return status === 400 ? IDENTITY_CREATE_OPTION_REFUSED : "This action is not allowed for the signed-in owner.";
    }
    if (code === "IDENTITY_FACTS_DISABLED") return "The fact store is off in this Run as me session.";
    return null;
}

/** This version allows Run as me only for a Generic session. */
export const RUN_AS_ME_GENERIC_ONLY = "Generic sessions only";

/**
 * The "Run as me" box as the picker shows it for the highlighted row: off and disabled for a named agent or a
 * Workflow, otherwise the deployment's availability and the owner's choice.
 */
export function runAsMeForSelection(runAsMe, selectedItem) {
    if (!runAsMe) return null;
    if (runAsMe.enabled !== true) return { checked: false, enabled: false, reason: runAsMe.reason ?? null };
    if (selectedItem?.kind !== "generic") return { checked: false, enabled: false, reason: RUN_AS_ME_GENERIC_ONLY };
    return { checked: runAsMe.checked === true, enabled: true, reason: null };
}

/** Identity ("Run as me") sessions are never shared; every other session follows the usual sharing rules. */
export function sessionAllowsSharing(session) {
    return session?.identityMode !== "user";
}

/** Plain text for the Settings "Connected sessions" pane. */
export const CONNECTED_SESSIONS_TEXT = Object.freeze({
    title: "Connected sessions",
    intro: "These Run as me sessions hold a provider credential. Revoke stops a session from acting as you.",
    empty: "You have no connected sessions.",
    note: "Revoke stops this cluster from using your credential. A credential already issued can remain valid at its provider until it expires.",
    emergencyHelp: "Emergency? Open provider account controls",
    revoking: "Revoking…",
    revoked: "Revoked",
    auditFailed: "The revoke took effect, but its audit record could not be written.",
    revoke: "Revoke",
    revokeAll: "Revoke all",
    open: "Open session",
});

function easternTime(iso) {
    const ms = Date.parse(iso ?? "");
    if (!Number.isFinite(ms)) return null;
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true, timeZoneName: "short",
    }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
    return `${parts.month} ${parts.day}, ${parts.hour}:${parts.minute} ${parts.dayPeriod} ${parts.timeZoneName}`;
}

function remainingText(iso, now) {
    const ms = Date.parse(iso ?? "") - now;
    if (!Number.isFinite(ms)) return null;
    if (ms <= 0) return "expired";
    const minutes = Math.round(ms / 60_000);
    return minutes < 120 ? `in ${minutes} min` : `in ${Math.round(minutes / 60)} h`;
}

/**
 * Display rows for the owner's connected sessions. Only the listed display fields are kept, so nothing else
 * from the server row can reach the page.
 */
export function connectedSessionsView(rows, now = Date.now()) {
    return (Array.isArray(rows) ? rows : []).map((row) => {
        const sessionId = String(row?.sessionId ?? "");
        const expiresAt = easternTime(row?.accessTokenExpiresAtUtc);
        const remaining = remainingText(row?.accessTokenExpiresAtUtc, now);
        return {
            sessionId,
            shortId: String(row?.sessionShortId || sessionId.slice(0, 8)),
            title: row?.sessionTitle || "Untitled session",
            service: String(row?.resourceDisplayName || row?.resource || ""),
            lastApprovedAt: easternTime(row?.lastApprovedAtUtc) ?? "Unknown",
            lastServedAt: easternTime(row?.lastServedAtUtc) ?? "Not used yet",
            expires: expiresAt ? `${expiresAt}${remaining ? ` (${remaining})` : ""}` : "Unknown",
            credentialProviderDisplayName: String(row?.credentialBrowser?.displayName || "credential provider"),
            credentialProviderRevokeUrl: typeof row?.credentialBrowser?.revokeUrl === "string"
                ? row.credentialBrowser.revokeUrl : null,
        };
    });
}

/** Keep only the non-secret fields of a connected-session row in UI state. */
export function pickConnectedSessionRow(row) {
    const keep = ["resource", "resourceDisplayName", "credentialBrowser", "sessionId", "sessionShortId", "sessionTitle", "lastApprovedAtUtc", "accessTokenExpiresAtUtc", "lastServedAtUtc"];
    return Object.fromEntries(keep.map((k) => [k, row?.[k] ?? null]));
}
