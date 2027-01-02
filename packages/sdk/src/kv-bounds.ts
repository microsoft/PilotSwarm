// Fixed-cap UTF-8 JSON size bounds for turn results, duroxide KV/status writes, parent previews, and failure sync.
import type { TurnResult } from "./types.js";

export const DUROXIDE_MAX_KV_VALUE_BYTES = 64 * 1024;
export const DUROXIDE_MAX_CUSTOM_STATUS_BYTES = 256 * 1024;
export const MAX_TURN_REPLY_BYTES = 52 * 1024;
export const MAX_WAIT_REASON_BYTES = 8 * 1024;
export const MAX_CRON_REASON_BYTES = 48 * 1024;
export const MAX_ERROR_MESSAGE_BYTES = 12 * 1024;
export const MAX_QUESTION_BYTES = 24 * 1024;
export const MAX_CHOICES_BYTES = 24 * 1024;
export const MAX_SESSION_LAST_ERROR_BYTES = 4 * 1024;
export const MAX_OVERSIZED_REPLY_CORRECTIONS = 2;

export const utf8Bytes = (s: string): number => Buffer.byteLength(s, "utf8");
export const jsonBytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v) ?? "", "utf8");
const isSplit = (s: string, i: number) => i > 0 && i < s.length && s.charCodeAt(i - 1) >= 0xd800 && s.charCodeAt(i - 1) <= 0xdbff && s.charCodeAt(i) >= 0xdc00 && s.charCodeAt(i) <= 0xdfff;

/** Binary search over text in JSON bytes, stepping back on surrogate split, appending marker. */
export function truncateJsonString(text: string, maxJsonBytes: number, marker: string, forceMarker = false): string {
    if (!forceMarker && jsonBytes(text) <= maxJsonBytes) return text;
    if (maxJsonBytes <= 2) return "";
    const suffix = jsonBytes(marker) <= maxJsonBytes ? marker : jsonBytes("[truncated]") <= maxJsonBytes ? "[truncated]" : "";
    let lo = 0, hi = text.length;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        const cut = isSplit(text, mid) ? (mid - 1 > lo ? mid - 1 : mid + 1) : mid;
        if (cut > hi) break;
        if (jsonBytes(text.slice(0, cut) + suffix) <= maxJsonBytes) lo = cut;
        else { if (cut > mid) break; hi = cut - 1; if (hi > lo && isSplit(text, hi)) hi -= 1; }
    }
    return text.slice(0, lo) + suffix;
}

export const truncateReplyText = (text: string, max = MAX_TURN_REPLY_BYTES) => {
    const rawBytes = utf8Bytes(text), serialized = jsonBytes(text);
    return serialized <= max ? { text, truncated: false, rawBytes, jsonBytes: serialized } : { text: truncateJsonString(text, max, `\n\n[Truncated: original reply was ${rawBytes} bytes (${serialized} bytes as JSON; limit ${max} bytes). Full text is in the session transcript.]`), truncated: true, rawBytes, jsonBytes: serialized };
};
export const truncateTokenLimitText = (text: string, max = MAX_TURN_REPLY_BYTES) => {
    const rawBytes = utf8Bytes(text), serialized = jsonBytes(text);
    return { text: truncateJsonString(text, max, `\n\n[Truncated: reply stopped at the output token limit (original was ${rawBytes} bytes; limit ${max} bytes). Full text is in the session transcript.]`, true), truncated: true, rawBytes, jsonBytes: serialized };
};
export const truncateFieldText = (text: string, max: number) => {
    const rawBytes = utf8Bytes(text), serialized = jsonBytes(text);
    return serialized <= max ? { text, truncated: false, rawBytes, jsonBytes: serialized } : { text: truncateJsonString(text, max, ` [Truncated: original was ${rawBytes} bytes]`), truncated: true, rawBytes, jsonBytes: serialized };
};
const splitsWord = (s: string, i: number) => i > 0 && i < s.length && /\w/.test(s[i - 1]!) && /\w/.test(s[i]!);
/** What every orchestration version reads in an error text (orchestration/utils.ts): a lost connection, a refused sign-in. */
const ERROR_MARKERS = [/\bConnection is closed\b/i, /\b(?:No authentication info available|Bad credentials|Authentication failed|unauthorized|401)\b/i];
/** Error-message cap: keep start and last 1 KiB with marker between them, 12 KiB total, surrogate-safe. "_" at a cut inside a word: "9401" must not become the status "401". Words of ERROR_MARKERS that stood only in the removed middle are named in the marker. */
export function truncateErrorMessage(text: string) {
    const max = MAX_ERROR_MESSAGE_BYTES, rawBytes = utf8Bytes(text), serialized = jsonBytes(text);
    if (serialized <= max) return { text, truncated: false, rawBytes, jsonBytes: serialized };
    let lo = 0, hi = text.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (jsonBytes(text.slice(isSplit(text, mid) ? mid + 1 : mid)) <= 1024) hi = mid; else lo = mid + 1; }
    const at = isSplit(text, lo) ? lo + 1 : lo;
    const cutWith = (note: string) => {
        const suffix = ` ... [Truncated: original was ${rawBytes} bytes${note}] ... ${splitsWord(text, at) ? "_" : ""}${text.slice(at)}`;
        const cut = truncateJsonString(text, max, suffix, true);
        return splitsWord(text, cut.length - suffix.length) ? truncateJsonString(text, max, `_${suffix}`, true) : cut;
    };
    const plain = cutWith(""), found = ERROR_MARKERS.map((marker) => text.match(marker)?.[0]).filter(Boolean);
    const lost = ERROR_MARKERS.some((marker) => marker.test(text) && !marker.test(plain));
    return { text: lost ? cutWith(`; it says: ${found.join(", ")}`) : plain, truncated: true, rawBytes, jsonBytes: serialized };
}

/** Keep exact leading choices in 24 KiB; open allowFreeform + append note only when one is left out. */
export function boundQuestionAndChoices(question: string, choices?: string[], allowFreeform?: boolean) {
    const rawQ = String(question ?? ""), rawQBytes = jsonBytes(rawQ);
    let keptChoices = choices, choicesCut = false, rawChoicesBytes = 0, missing = 0, total = 0;
    if (Array.isArray(choices) && choices.length > 0) {
        total = choices.length; rawChoicesBytes = jsonBytes(choices);
        if (rawChoicesBytes > MAX_CHOICES_BYTES) {
            keptChoices = [];
            for (const c of choices) { const s = String(c ?? ""); if (jsonBytes([...keptChoices, s]) <= MAX_CHOICES_BYTES) keptChoices.push(s); else break; }
            missing = total - keptChoices.length; choicesCut = missing > 0;
        }
    }
    const note = choicesCut ? ` (${missing} of ${total} choices left out: too long)` : "";
    const qCut = rawQBytes > MAX_QUESTION_BYTES || (choicesCut && jsonBytes(rawQ + note) > MAX_QUESTION_BYTES);
    const boundedQ = qCut ? truncateJsonString(rawQ, MAX_QUESTION_BYTES, ` [Truncated: original was ${utf8Bytes(rawQ)} bytes]${note}`, true) : rawQ + note;
    return { question: boundedQ, choices: keptChoices, allowFreeform: choicesCut ? true : allowFreeform, questionCut: qCut, questionRawBytes: rawQBytes, choicesCut, choicesRawBytes: rawChoicesBytes };
}

export function boundParentPreview(content: string, maxChars: number): string {
    if (content.length <= maxChars) return content;
    const idx = content.lastIndexOf("\n\n[Truncated:");
    if (idx >= 0 && content.endsWith("]") && content.length - idx < maxChars - 16) {
        const cut = maxChars - (content.length - idx);
        return content.slice(0, Math.max(0, isSplit(content, cut) ? cut - 1 : cut)) + content.slice(idx);
    }
    return content.slice(0, isSplit(content, maxChars) ? maxChars - 1 : maxChars);
}

/** Layer 1 activity guard: fixed per-field caps (no probes), including nested queuedActions. */
export function boundTurnResult<T extends TurnResult>(result: T): T {
    if (!result || typeof result !== "object") return result;
    const u: Record<string, unknown> = {}, r = result as any;
    if (typeof r.content === "string") { const b = truncateReplyText(r.content); if (b.truncated) u.content = b.text; }
    if (typeof r.reason === "string") { const b = truncateFieldText(r.reason, r.type === "cron" ? MAX_CRON_REASON_BYTES : MAX_WAIT_REASON_BYTES); if (b.truncated) u.reason = b.text; }
    if (r.type === "cron_at" && typeof r.schedule?.reason === "string") { const b = truncateFieldText(r.schedule.reason, MAX_CRON_REASON_BYTES); if (b.truncated) u.schedule = { ...r.schedule, reason: b.text }; }
    if (r.type === "error" && typeof r.message === "string") { const b = truncateErrorMessage(r.message); if (b.truncated) u.message = b.text; }
    if (r.type === "input_required") {
        const q = boundQuestionAndChoices(r.question, r.choices, r.allowFreeform);
        if (q.question !== r.question) u.question = q.question; if (q.choices !== r.choices) u.choices = q.choices; if (q.allowFreeform !== r.allowFreeform) u.allowFreeform = q.allowFreeform;
    }
    if (Array.isArray(r.queuedActions)) {
        let changed = false;
        const bounded = r.queuedActions.map((a: any) => { const n = boundTurnResult(a); if (n !== a) changed = true; return n; });
        if (changed) u.queuedActions = bounded;
    }
    return Object.keys(u).length > 0 ? { ...result, ...u } : result;
}

/** Layer 2 orchestration last guard: command response, signal view, or halve longest top-level string. */
export function serializeBoundedJson(value: unknown, maxBytes: number): { json: string; truncated: boolean; originalBytes: number } {
    const initial = JSON.stringify(value) ?? "null", originalBytes = utf8Bytes(initial);
    if (originalBytes <= maxBytes) return { json: initial, truncated: false, originalBytes };
    const cloned: any = JSON.parse(initial);
    if (cloned && typeof cloned === "object" && !Array.isArray(cloned)) {
        if (typeof cloned.id === "string" && typeof cloned.cmd === "string") {
            for (const error of [`Command response exceeded KV size limit (original ${originalBytes} bytes)`, `${originalBytes} bytes`]) {
                const j = JSON.stringify({ id: cloned.id, cmd: cloned.cmd, error });
                if (utf8Bytes(j) <= maxBytes) return { json: j, truncated: true, originalBytes };
            }
        }
        if (Array.isArray(cloned.buffered) && "bufferedCount" in cloned) {
            while (cloned.buffered.length > 0 && utf8Bytes(JSON.stringify(cloned)) > maxBytes) cloned.buffered.pop();
            const j = JSON.stringify(cloned);
            if (utf8Bytes(j) <= maxBytes) return { json: j, truncated: true, originalBytes };
        }
        for (let step = 0; step < 256 && utf8Bytes(JSON.stringify(cloned)) > maxBytes; step++) {
            let bestKey = "", bestLen = 1;
            for (const [k, v] of Object.entries(cloned)) { if (typeof v === "string" && v.length > bestLen) { bestKey = k; bestLen = v.length; } }
            if (!bestKey) break;
            const half = bestLen >> 1;
            cloned[bestKey] = cloned[bestKey].slice(0, Math.max(0, isSplit(cloned[bestKey], half) ? half - 1 : half));
        }
        const j = JSON.stringify(cloned);
        if (utf8Bytes(j) <= maxBytes) return { json: j, truncated: true, originalBytes };
    }
    return { json: JSON.stringify({ truncated: true, originalBytes }), truncated: true, originalBytes };
}

export function extractOrchestrationFailureText(
    opts: { customStatusError?: unknown; customStatusTerminal?: boolean; orchStatusError?: unknown; orchStatusOutput?: unknown; instanceInfoOutput?: unknown; existingLastError?: unknown; preserveAuthoritativeRowError?: boolean },
    maxBytes = MAX_SESSION_LAST_ERROR_BYTES,
): string | null {
    const clean = (t: unknown) => typeof t !== "string" ? null : ((s) => !s ? null : utf8Bytes(s) <= maxBytes ? s : truncateJsonString(s, maxBytes, " [truncated]"))(t.replace(/\u0000/g, "").trim());
    const existing = clean(opts.existingLastError);
    if (opts.preserveAuthoritativeRowError && existing) return existing;
    for (const c of [opts.orchStatusError, opts.orchStatusOutput, opts.instanceInfoOutput, ...(opts.customStatusTerminal ? [opts.customStatusError] : []), opts.existingLastError, ...(!opts.customStatusTerminal ? [opts.customStatusError] : [])]) {
        const s = clean(c); if (s) return s;
    }
    return null;
}

export const buildOversizedReplyFeedback = (opts: { rawBytes: number; jsonBytes: number; limitBytes: number; hitTokenLimit: boolean; outputTokens?: number }) =>
    `[SYSTEM: Your last reply was ${opts.rawBytes} bytes (${opts.jsonBytes} bytes as JSON)${opts.hitTokenLimit ? ` and stopped at the output token limit${opts.outputTokens ? ` (${opts.outputTokens} output tokens)` : ""}` : ""}. The limit for a reply is ${opts.limitBytes} bytes.\nIt was not delivered. Write a shorter, complete reply.\nPut long material in an artifact or a file, and refer to it.]`;
export const buildOversizedReplyEvent = (opts: { field?: string; rawBytes: number; jsonBytes?: number; limitBytes: number; trigger?: string; attempt?: number; action: "asked_to_shorten" | "cut"; meta?: { model?: string; outputTokens?: number; finishReason?: string } | null }) =>
    opts.field
        ? { eventType: "session.oversized_reply", data: { field: opts.field, sizeBytes: opts.rawBytes, limitBytes: opts.limitBytes, action: "cut" as const } }
        : { eventType: "session.oversized_reply", data: { sizeBytes: opts.rawBytes, jsonBytes: opts.jsonBytes ?? opts.rawBytes, limitBytes: opts.limitBytes, ...(opts.meta?.model ? { model: opts.meta.model } : {}), ...(opts.meta?.outputTokens !== undefined ? { outputTokens: opts.meta.outputTokens } : {}), ...(opts.meta?.finishReason ? { finishReason: opts.meta.finishReason } : {}), ...(opts.trigger ? { trigger: opts.trigger } : {}), ...(opts.attempt !== undefined ? { attempt: opts.attempt, maxAttempts: MAX_OVERSIZED_REPLY_CORRECTIONS } : {}), action: opts.action } };
