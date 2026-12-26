/**
 * Session messages queued for another session carry an admission (session orchestration 1.0.90): their real
 * operation, the identity configuration that admitted them and their sending session, in a client message id. The
 * recipient's drain rechecks each one before its text is used. Pure helpers only: the orchestration imports them.
 *
 * TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla
 */

/** The first session orchestration version whose drain rechecks each queued session message before its text is used. */
export const SESSION_MESSAGE_CHECKED_MIN_VERSION = "1.0.90";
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
    QUARANTINED: "SESSION_MESSAGE_QUARANTINED",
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

/** The session-message header at the start of a line (a note may stand before it). */
const SESSION_MESSAGE_HEADER = /(?:^|\n)\[SESSION_MESSAGE(_RESPONSE)? request_id=[0-9a-f-]{36} from=([^\s\]]+)[\s\]]/g;

/** Workflow message ids (workflow/runtime.ts workflowSendClientMessageId, workflowRequestClientMessageId). */
const WORKFLOW_MESSAGE_ID = /^workflow:([^:\s]{1,200}):([^:\s]{1,200}):(send|request):([^:\s]{1,200})$/;
/** The runtime's stamped senders of a Workflow send's message and a request state's request (workflow/parent-messages.ts). */
const WORKFLOW_MESSAGE_SENDER_DISPLAY = Object.freeze({ send: "workflow message", request: "workflow request" } as const);

function senderKind(sender: unknown): "person" | "agent" | "system" | "none" {
    if (!sender || typeof sender !== "object" || Array.isArray(sender)) return "none";
    const kind = (sender as any).kind;
    return kind === "agent" ? "agent" : kind === "system" ? "system" : "person";
}

/**
 * What a queued prompt is for the recipient's recheck (1.0.90; Security round 5, finding 2). Taken from the stored queue
 * item only: its stamped sender (a client cannot claim an agent or system sender) and its client message ids. A header
 * in the text never grants anything.
 * - admitted: it carries a session message admission (each one is rechecked against it).
 * - workflow: a Workflow send's message or a request state's request, by its id and the runtime's own sender; rechecked
 *   against its outbox row.
 * - legacy: no admission, one session-message header, and the stamped agent sender that header names (an item an older
 *   execution queued); rechecked only when an older execution is proven to have carried it.
 * - quarantine: anything else that looks like a session or Workflow message without being a person's own words (no
 *   sender, a sender the header does not name, more than one header, a Workflow id without its sender, an admission
 *   next to another kind): never released, never treated as ordinary input.
 * - null: ordinary input (a person's words, or a prompt with no session-message trait).
 */
export type QueuedMessageClass =
    | { class: "admitted" }
    | { class: "workflow"; mode: "send" | "request"; workflowSessionId: string; runId: string; nodeExecutionId: string }
    | { class: "legacy"; originSessionId: string; kinds: QueuedSessionMessageKind[] }
    | { class: "quarantine" };

export function queuedMessageClassOf(item: { prompt?: unknown; sender?: unknown; clientMessageIds?: unknown; workflowIntake?: unknown } | null | undefined,
    recipientSessionId: string): QueuedMessageClass | null {
    if (!item) return null;
    const ids = Array.isArray(item.clientMessageIds) ? item.clientMessageIds.filter((id): id is string => typeof id === "string") : [];
    const admitted = ids.filter((id) => parseSessionMessageAdmission(id) !== null);
    const workflow = ids.map((id) => WORKFLOW_MESSAGE_ID.exec(id)).filter((m): m is RegExpExecArray => m !== null);
    const prompt = typeof item.prompt === "string" ? item.prompt : "";
    const headers = [...prompt.matchAll(SESSION_MESSAGE_HEADER)];
    const kind = senderKind(item.sender);
    if (admitted.length > 0) return admitted.length === 1 && workflow.length === 0 ? { class: "admitted" } : { class: "quarantine" };
    // A person's own words are theirs, whatever they quote or whatever id their client chose.
    if (kind === "person") return null;
    if (workflow.length > 0) {
        const [match] = workflow;
        const mode = match[3] as "send" | "request";
        const display = WORKFLOW_MESSAGE_SENDER_DISPLAY[mode];
        const own = workflow.length === 1 && headers.length === 0 && kind === "system" && (item.sender as any).display === display;
        // Durable held intake has its own release recheck (workflow/store.ts assertIntakeRelease).
        if (own && item.workflowIntake !== undefined) return null;
        return own ? { class: "workflow", mode, workflowSessionId: match[1], runId: match[2], nodeExecutionId: match[4] } : { class: "quarantine" };
    }
    if (headers.length === 0) return null;
    const origin = kind === "agent" ? (item.sender as any).sessionId : null;
    if (headers.length === 1 && typeof origin === "string" && origin && origin !== recipientSessionId && headers[0][2] === origin) {
        return { class: "legacy", originSessionId: origin, kinds: headers[0][1] ? ["response"] : ["send", "request"] };
    }
    return { class: "quarantine" };
}

/**
 * A queued prompt written by session messaging before 1.0.90 (no admission): see queuedMessageClassOf "legacy".
 */
export function legacySessionMessageOf(prompt: unknown, sender: unknown, recipientSessionId: string):
    { originSessionId: string; kinds: QueuedSessionMessageKind[] } | null {
    const found = queuedMessageClassOf({ prompt, sender }, recipientSessionId);
    return found?.class === "legacy" ? { originSessionId: found.originSessionId, kinds: found.kinds } : null;
}

/** Whether a queued prompt must be rechecked (or quarantined) before its text is used: any class but ordinary input. */
export function sessionMessageCheckNeeded(item: { prompt?: unknown; sender?: unknown; clientMessageIds?: unknown; workflowIntake?: unknown } | null | undefined,
    recipientSessionId: string): boolean {
    return queuedMessageClassOf(item, recipientSessionId) !== null;
}
