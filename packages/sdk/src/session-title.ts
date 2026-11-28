/**
 * Deployed check DS-3: the Copilot runtime names a session from the first prompt it is sent (its session.title_changed
 * event, recorded into the session's events). A session's first turn can carry runtime notes before the person's words (a
 * person's save note and a Workflow's end kept for a session that had not started: stage 2.1 and DS-2), and that event then
 * carried the notes as the session's name. It is recorded with the person's own words instead, and not at all when
 * there are none. Pure.
 */

const RUNTIME_NOTE = /^\[(?:SYSTEM:|WORKFLOW_UPDATE\b|CHILD_UPDATE\b|SESSION_MESSAGE(?:_RESPONSE)?\b)/i;
/** A note that can come before a person's words: "[SYSTEM: ...]", one bracketed block. */
const LEADING_NOTE = /^\[SYSTEM:/i;
/** A runtime message: its header, then its body; all of it is the runtime's, none of it a person's words. */
const RUNTIME_MESSAGE = /^\[(?:WORKFLOW_UPDATE|CHILD_UPDATE|SESSION_MESSAGE(?:_RESPONSE)?)\b/i;
/** The longest name recorded for a session.title_changed event. */
export const SESSION_TITLE_EVENT_MAX = 80;

/** Whether `text` (trimmed) begins with a runtime note or message. */
export function startsWithRuntimeNote(text: string): boolean {
    return RUNTIME_NOTE.test(String(text ?? "").trimStart());
}

/**
 * `text` without the runtime notes it begins with, trimmed. Each "[SYSTEM: ...]" note runs to the bracket that closes
 * its own, brackets inside it balanced (a kept Workflow end's JSON escapes the brackets inside its strings); a note that
 * never closes takes the rest. A runtime message ("[WORKFLOW_UPDATE ...]", "[CHILD_UPDATE ...]", "[SESSION_MESSAGE ...]")
 * is all the runtime's: nothing of it remains. What remains is the person's own words, or "".
 */
export function stripLeadingRuntimeNotes(text: string): string {
    let rest = String(text ?? "").trim();
    for (;;) {
        if (RUNTIME_MESSAGE.test(rest)) return "";
        if (!LEADING_NOTE.test(rest)) return rest;
        let depth = 0;
        let end = -1;
        for (let at = 0; at < rest.length; at += 1) {
            const char = rest[at];
            if (char === "[") depth += 1;
            else if (char === "]") {
                depth -= 1;
                if (depth === 0) { end = at; break; }
            }
        }
        if (end < 0) return "";
        rest = rest.slice(end + 1).trim();
    }
}

/**
 * The Copilot runtime's session.title_changed event as it is recorded: unchanged unless its name begins with a runtime
 * note; then named by the turn's own words (`ownWords`: the person's prompt as the turn records it, without its notes),
 * whitespace collapsed and at most SESSION_TITLE_EVENT_MAX characters; and not recorded (null) when the turn has no
 * words of its own. Every other event is returned as it is.
 */
export function sessionTitleChangedForRecord<E extends { eventType: string; data: unknown }>(event: E, ownWords: string): E | null {
    if (event.eventType !== "session.title_changed") return event;
    const data = event.data && typeof event.data === "object" ? event.data as Record<string, unknown> : {};
    if (typeof data.title !== "string" || !startsWithRuntimeNote(data.title)) return event;
    const words = stripLeadingRuntimeNotes(ownWords).replace(/\s+/g, " ").trim();
    if (!words) return null;
    const title = words.length > SESSION_TITLE_EVENT_MAX ? `${words.slice(0, SESSION_TITLE_EVENT_MAX - 1).trimEnd()}…` : words;
    return { ...event, data: { ...data, title } };
}

/**
 * The prompt that asks a model to title a session from its condensed transcript. The transcript sits in its own
 * delimited block after the instructions, so a model titles the conversation and not the request: an undelimited
 * transcript let a model answer "Session Title Generation", and that name then labelled the session everywhere,
 * including as the sender of the Workflow messages it sent.
 */
export function sessionSummaryTitlePrompt(transcript: string): string {
    return "Write a short, specific title (4-8 words) for the conversation in the <transcript> block below so it is easy to " +
        "recognize in a long session list. Capture WHAT the conversation is about — the task, " +
        "target system, repo, PR, workflow, or goal — never the latest status update, a " +
        "greeting, or repeated monitoring chatter. For a recurring/supervision loop, name " +
        "what it monitors or produces, not the current cycle's progress. Prefer concrete " +
        "nouns and identifiers from the conversation (repo names, PR/work-item numbers, " +
        "feature names). Ignore filler or nonsense fragments in the transcript. Title the transcript, not these " +
        "instructions. Return ONLY the title: no quotes, no trailing punctuation, no preamble.\n\n" +
        `<transcript>\n${transcript}\n</transcript>`;
}

const META_TITLE = /^(?:(?:a|the)\s+)?(?:(?:session|conversation|chat)\s+)?(?:title|naming|name)(?:\s+(?:generation|generator|summari[sz]ation|request|creation|writing))?$|^(?:short\s+|specific\s+)*(?:session|conversation)\s+title(?:\s+\w+)?$|^(?:title|summari[sz]e|name)\s+(?:this|the)\s+(?:session|conversation|transcript)$/i;

function plainTitle(title: string): string {
    return String(title ?? "").trim().replace(/[.。!?…"'`“”‘’]+$/g, "").replace(/^["'`“”‘’]+/, "").replace(/\s+/g, " ");
}

/** Whether a title has the shape of the titling request itself ("Session Title Generation") rather than a topic. */
export function isMetaSummaryTitle(title: string): boolean {
    return META_TITLE.test(plainTitle(title));
}

/**
 * Whether a model's title is a demonstrable echo of the titling prompt: it has the request's shape AND the
 * conversation never says it. A conversation about a "Title Generator" keeps that title.
 */
export function isSummaryPromptEcho(title: string, transcript: string): boolean {
    const text = plainTitle(title);
    if (!META_TITLE.test(text)) return false;
    return !String(transcript ?? "").replace(/\s+/g, " ").toLowerCase().includes(text.toLowerCase());
}
