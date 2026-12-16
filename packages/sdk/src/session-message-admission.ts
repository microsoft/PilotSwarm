/**
 * Session messages queued for another session carry an admission (session orchestration 1.0.89): their real
 * operation, the identity configuration that admitted them and their sending session, in a client message id. The
 * recipient's drain rechecks each one before its text is used. Pure helpers only: the orchestration imports them.
 *
 * TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla
 */

/** The first session orchestration version whose drain rechecks each queued session message before its text is used. */
export const SESSION_MESSAGE_CHECKED_MIN_VERSION = "1.0.89";
export const SESSION_MESSAGE_ADMISSION_PREFIX = "ps-session-message:v1:";
const SESSION_MESSAGE_KINDS = ["send", "request", "response"] as const;
export type QueuedSessionMessageKind = typeof SESSION_MESSAGE_KINDS[number];

/** The fixed reasons a queued session message is refused for; nothing else (no text, token or caller error) is recorded. */
export const SESSION_MESSAGE_REFUSALS = Object.freeze({
    ADMISSION_MISSING: "SESSION_MESSAGE_ADMISSION_MISSING",
    ADMISSION_INVALID: "SESSION_MESSAGE_ADMISSION_INVALID",
    CONFIGURATION_CHANGED: "SESSION_MESSAGE_CONFIGURATION_CHANGED",
    PARTY_UNAVAILABLE: "SESSION_MESSAGE_PARTY_UNAVAILABLE",
    REFUSED: "SESSION_MESSAGE_REFUSED",
    CHECK_UNAVAILABLE: "SESSION_MESSAGE_CHECK_UNAVAILABLE",
} as const);
export type SessionMessageRefusal = typeof SESSION_MESSAGE_REFUSALS[keyof typeof SESSION_MESSAGE_REFUSALS];

/** The admission in a client message id, or null when the id is not one (any malformed admission is invalid, not absent). */
export function parseSessionMessageAdmission(id: unknown):
    { kind: QueuedSessionMessageKind; fingerprint: string; originSessionId: string } | { invalid: true } | null {
    if (typeof id !== "string" || !id.startsWith(SESSION_MESSAGE_ADMISSION_PREFIX)) return null;
    const match = /^([a-z]+):([0-9a-f]{64}):([^:\s]{1,200}):[0-9a-f-]{36}$/.exec(id.slice(SESSION_MESSAGE_ADMISSION_PREFIX.length));
    if (!match || !(SESSION_MESSAGE_KINDS as readonly string[]).includes(match[1])) return { invalid: true };
    return { kind: match[1] as QueuedSessionMessageKind, fingerprint: match[2], originSessionId: match[3] };
}

/** Whether a client message id list holds a session message admission (valid or not). */
export function hasSessionMessageAdmission(ids: unknown): boolean {
    return Array.isArray(ids) && ids.some((id) => parseSessionMessageAdmission(id) !== null);
}

/**
 * A queued prompt written by session messaging before 1.0.89 (no admission): an agent sender naming another session,
 * whose prompt holds that sender's session-message header at the start of a line (a note may stand before it). Its operation is "response" for a reply header; a
 * message header can be a send or a request, so both are checked.
 */
export function legacySessionMessageOf(prompt: unknown, sender: unknown, recipientSessionId: string):
    { originSessionId: string; kinds: QueuedSessionMessageKind[] } | null {
    const origin = sender && typeof sender === "object" && (sender as any).kind === "agent" ? (sender as any).sessionId : null;
    if (typeof prompt !== "string" || typeof origin !== "string" || !origin || origin === recipientSessionId) return null;
    const header = /(?:^|\n)\[SESSION_MESSAGE(_RESPONSE)? request_id=[0-9a-f-]{36} from=([^\s\]]+)[\s\]]/.exec(prompt);
    if (!header || header[2] !== origin) return null;
    return { originSessionId: origin, kinds: header[1] ? ["response"] : ["send", "request"] };
}


/** Whether a queued prompt is a session message that must be rechecked before its text is used (admitted or legacy). */
export function sessionMessageCheckNeeded(item: { prompt?: unknown; sender?: unknown; clientMessageIds?: unknown } | null | undefined,
    recipientSessionId: string): boolean {
    if (!item) return false;
    return hasSessionMessageAdmission(item.clientMessageIds) || legacySessionMessageOf(item.prompt, item.sender, recipientSessionId) !== null;
}
