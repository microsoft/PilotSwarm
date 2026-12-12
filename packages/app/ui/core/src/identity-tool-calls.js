/** Inspector "As you" tab: its text and display rows. Loaded with the pane, not at portal start. */
import { IDENTITY_TOOL_CALLS_LOAD_FAILED, IDENTITY_TOOL_CALLS_TAB_LABEL } from "./identity-ui.js";

/** Plain text for the "As you" tab of a Run as me session. */
export const IDENTITY_TOOL_CALLS_TEXT = Object.freeze({
    title: IDENTITY_TOOL_CALLS_TAB_LABEL,
    intro: "Each call a tool made as you in this session and its sub-sessions, newest first: when, which tool, the host and service it reached, and how it ended. Never its arguments, its result or the full address.",
    empty: "No calls made as you in this session yet. If this deployment does not record them (PILOTSWARM_IDENTITY_TOOL_AUDIT off), this list stays empty.",
    timesNote: "Times are Eastern.",
    loading: "Loading…",
    loadFailed: IDENTITY_TOOL_CALLS_LOAD_FAILED,
    refresh: "Refresh",
    running: "Running",
    unknown: "Unknown",
    noHost: "—",
    columns: Object.freeze({
        started: "Started", ended: "Ended", tool: "Tool", host: "Host", resource: "Service", outcome: "Outcome", step: "Step",
    }),
});

function easternTime(iso) {
    const ms = Date.parse(iso ?? "");
    if (!Number.isFinite(ms)) return null;
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true, timeZoneName: "short",
    }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
    return `${parts.month} ${parts.day}, ${parts.hour}:${parts.minute}:${parts.second} ${parts.dayPeriod} ${parts.timeZoneName}`;
}

/**
 * Display rows for the calls made as the owner. Only the listed display fields are kept, so nothing else from the
 * server row can reach the page.
 */
export function identityToolCallsView(rows) {
    const text = IDENTITY_TOOL_CALLS_TEXT;
    return (Array.isArray(rows) ? rows : []).map((row) => ({
        started: easternTime(row?.startedAt) ?? text.unknown,
        ended: easternTime(row?.endedAt) ?? (row?.outcome === "attempt" ? text.running : text.unknown),
        tool: String(row?.tool ?? ""),
        host: typeof row?.host === "string" && row.host ? row.host : text.noHost,
        resource: String(row?.resource ?? ""),
        outcome: String(row?.outcome ?? ""),
        step: Number.isInteger(row?.step) ? String(row.step) : "",
    }));
}
