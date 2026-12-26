/** Inspector "As you" tab: its text and display rows. Loaded with the pane, not at portal start. */
import { IDENTITY_TOOL_CALLS_LOAD_FAILED, IDENTITY_TOOL_CALLS_TAB_LABEL } from "./identity-ui.js";
import { formatLocalTime } from "./formatting.js";

/** Plain text for the "As you" tab of an owner-bound session. */
export const IDENTITY_TOOL_CALLS_TEXT = Object.freeze({
    title: IDENTITY_TOOL_CALLS_TAB_LABEL,
    intro: "Each call a tool made with your sign-in in this session and its sub-sessions, newest first: when, which tool, the host and service it reached, and how it ended. Never its arguments, its result or the full address.",
    empty: "No calls made with your sign-in in this session yet. If this deployment does not record them (PILOTSWARM_IDENTITY_TOOL_AUDIT off), this list stays empty.",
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

// The viewer's own time zone, with its short name; `timeZone` (an IANA name) fixes it for tests.
const displayTime = (iso, timeZone) => (typeof iso === "string" ? formatLocalTime(iso, { timeZone }) : null);

/**
 * Display rows for the calls made as the owner. Only the listed display fields are kept, so nothing else from the
 * server row can reach the page.
 */
export function identityToolCallsView(rows, { timeZone } = {}) {
    const text = IDENTITY_TOOL_CALLS_TEXT;
    return (Array.isArray(rows) ? rows : []).map((row) => ({
        started: displayTime(row?.startedAt, timeZone) ?? text.unknown,
        ended: displayTime(row?.endedAt, timeZone) ?? (row?.outcome === "attempt" ? text.running : text.unknown),
        tool: String(row?.tool ?? ""),
        host: typeof row?.host === "string" && row.host ? row.host : text.noHost,
        resource: String(row?.resource ?? ""),
        outcome: String(row?.outcome ?? ""),
        step: Number.isInteger(row?.step) ? String(row.step) : "",
    }));
}
