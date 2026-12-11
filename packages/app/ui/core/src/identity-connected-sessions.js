/** Settings "Connected sessions" pane: its text and display rows. Loaded with the pane, not at portal start. */
import { CONNECTED_SESSIONS_TITLE } from "./identity-ui.js";

/** Plain text for the Settings "Connected sessions" pane. */
export const CONNECTED_SESSIONS_TEXT = Object.freeze({
    title: CONNECTED_SESSIONS_TITLE,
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
