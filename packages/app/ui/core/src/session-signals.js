/**
 * Pure metadata-only helpers for durable session signals in the portal UI:
 * wait/race badges, Stop eligibility, and Activity/Sequence event formatting.
 *
 * Never renders raw capability tokens or large inline payloads.
 *
 * @module
 */

export const SIGNAL_EVENT_TYPE_SET = new Set([
    "session.signal_received",
    "session.signal_consumed",
    "session.signal_dropped",
    "session.signal_duplicate",
    "session.signal_wait_started",
    "session.signal_wait_interrupted",
    "session.signal_wait_rearmed",
    "session.signal_wait_timeout",
    "session.signal_wait_cancelled",
    "session.signal_race_resolved",
]);

export function selectSessionSignalWait(session) {
    if (!session || typeof session !== "object") return null;
    if (session.signalWait && typeof session.signalWait === "object" && Array.isArray(session.signalWait.names)) {
        return session.signalWait;
    }
    if ((session.status === "waiting") && (session.waitKind === "signal" || session.waitKind === "race")) {
        return {
            mode: session.waitKind === "race" ? "any" : "signal",
            names: [],
            reason: session.waitReason || "waiting for signal",
        };
    }
    return null;
}

export function formatSignalWaitLabel(wait) {
    if (!wait) return "";
    const names = Array.isArray(wait.names) && wait.names.length > 0 ? wait.names.join(", ") : null;
    const prefix = wait.mode === "any" ? "racing signal" : "waiting on signal";
    return names ? `${prefix}: ${names}` : (wait.reason || prefix);
}

export function formatSignalEventText(eventType, data) {
    const d = data && typeof data === "object" ? data : {};
    const names = Array.isArray(d.names) ? d.names.join(", ") : "";
    switch (eventType) {
        case "session.signal_received":
            return `received '${d.name || "?"}' (${d.source?.kind || "api"}${d.wake ? ", wake" : ""}${d.dataBytes ? `, ${d.dataBytes}B` : ""})`;
        case "session.signal_consumed":
            return `consumed '${d.name || "?"}'${d.waitMode ? ` (${d.waitMode})` : d.wake ? " (wake)" : ""}`;
        case "session.signal_dropped":
            return `dropped oldest '${d.name || "?"}' (buffer limit ${d.bufferLimit ?? 32})`;
        case "session.signal_duplicate":
            return `duplicate '${d.name || "?"}' (${d.signalId || "?"})`;
        case "session.signal_wait_started":
            return `${d.mode === "any" ? "race" : "wait"} [${names}]${d.indefinite ? " (indefinite)" : d.timeoutSeconds ? ` (${d.timeoutSeconds}s)` : ""}${d.reason ? ` — ${d.reason}` : ""}`;
        case "session.signal_wait_interrupted":
            return `wait [${names}] interrupted (will re-arm)`;
        case "session.signal_wait_rearmed":
            return `wait [${names}] re-armed${d.remainingSeconds != null ? ` (${d.remainingSeconds}s remaining)` : ""}`;
        case "session.signal_wait_timeout":
            return `${d.mode === "any" ? "race" : "wait"} [${names}] timed out`;
        case "session.signal_wait_cancelled":
            return `${d.mode === "any" ? "race" : "wait"} [${names}] cancelled (${d.winner || "stop"})`;
        case "session.signal_race_resolved":
            return `race resolved: winner=${d.winner || "?"}${d.signalName ? ` (${d.signalName})` : ""}`;
        default:
            return String(eventType || "signal");
    }
}
