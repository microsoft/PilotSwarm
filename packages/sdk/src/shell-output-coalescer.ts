/**
 * Coalesces SDK 2 `tool.shell_output` chunks into PilotSwarm's
 * `tool.execution_partial_result` events.
 *
 * The runtime publishes live shell output as append-only chunks, hundreds per
 * second for a chatty command (one 2,000-line command produced 646 chunks of
 * 69–1,152 bytes). Each recorded event is one CMS insert, so ManagedSession
 * buffers the chunks of each tool call and emits one event per call at most
 * every `maxDelayMs`, or as soon as `maxBytes` of text are waiting, up to
 * `maxCallBytes` per call. Once `complete` runs for a call, post-completion
 * background shell output (#471) is ignored so detached/timed-out commands
 * cannot flood `session_events`.
 *
 * @internal
 */

/** The partial-output event types, for the parent session and for a native child. */
export const PARTIAL_OUTPUT_EVENT_TYPES: ReadonlySet<string> = new Set([
    "tool.execution_partial_result",
    "native.tool.execution_partial_result",
]);

export const DEFAULT_SHELL_OUTPUT_MAX_DELAY_MS = 250;
export const DEFAULT_SHELL_OUTPUT_MAX_FLUSH_BYTES = 8 * 1024;
export const DEFAULT_SHELL_OUTPUT_MAX_CALL_BYTES = 512 * 1024;
export const DEFAULT_SHELL_OUTPUT_MAX_SEALED_KEYS = 4_096;

export interface ShellOutputFlush {
    toolCallId: string;
    /** The native child that ran the call; undefined for the parent session. */
    agentId?: string;
    partialOutput: string;
}

export interface ShellOutputCoalescerOptions {
    maxDelayMs?: number;
    maxBytes?: number;
    /** Maximum UTF-8 bytes of partial output recorded per tool call (default 512 KiB). */
    maxCallBytes?: number;
    /** Optional session-scoped set retaining completed/capped call keys across warm turns. */
    sealed?: Set<string>;
    /** Maximum number of completed/capped call keys retained (default 4,096). */
    maxSealedKeys?: number;
}

interface Pending {
    toolCallId: string;
    agentId?: string;
    parts: string[];
    bytes: number;
    timer: ReturnType<typeof setTimeout> | null;
}

/** The longest length up to `end` that does not split the last UTF-8 character of `buf`. */
export function utf8Boundary(buf: Uint8Array, end: number): number {
    let lead = end - 1;
    while (lead >= 0 && end - lead <= 3 && (buf[lead]! & 0xc0) === 0x80) {
        lead--;
    }
    if (lead >= 0 && (buf[lead]! & 0x80) !== 0) {
        const b = buf[lead]!;
        const needed = (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 1;
        if (end - lead < needed) return lead;
    }
    return end;
}

/** Slice `text` to at most `maxBytes` UTF-8 bytes without splitting multi-byte code points. */
export function truncateUtf8(text: string, maxBytes: number): string {
    if (maxBytes <= 0 || !text) return "";
    const buf = Buffer.from(text, "utf8");
    if (buf.length <= maxBytes) return text;
    return buf.subarray(0, utf8Boundary(buf, maxBytes)).toString("utf8");
}

export class ShellOutputCoalescer {
    private readonly pending = new Map<string, Pending>();
    private readonly emittedBytes = new Map<string, number>();
    private readonly sealed: Set<string>;
    private readonly maxDelayMs: number;
    private readonly maxBytes: number;
    private readonly maxCallBytes: number;
    private readonly maxSealedKeys: number;

    constructor(private readonly emit: (flush: ShellOutputFlush) => void, options: ShellOutputCoalescerOptions = {}) {
        this.maxDelayMs = options.maxDelayMs ?? DEFAULT_SHELL_OUTPUT_MAX_DELAY_MS;
        this.maxBytes = options.maxBytes ?? DEFAULT_SHELL_OUTPUT_MAX_FLUSH_BYTES;
        this.maxCallBytes = options.maxCallBytes ?? DEFAULT_SHELL_OUTPUT_MAX_CALL_BYTES;
        this.sealed = options.sealed ?? new Set<string>();
        this.maxSealedKeys = Math.max(1, options.maxSealedKeys ?? DEFAULT_SHELL_OUTPUT_MAX_SEALED_KEYS);
    }

    private static key(toolCallId: string, agentId?: string): string {
        return `${agentId ?? ""}\u0000${toolCallId}`;
    }

    private sealKey(key: string): void {
        this.sealed.delete(key);
        this.sealed.add(key);
        while (this.sealed.size > this.maxSealedKeys) {
            const oldest = this.sealed.values().next().value;
            if (oldest === undefined) break;
            this.sealed.delete(oldest);
        }
    }

    /** Reset per-call cap/completion tracking when a fresh tool call starts. */
    start(toolCallId: string, agentId?: string): void {
        const key = ShellOutputCoalescer.key(toolCallId, agentId);
        if (!this.pending.has(key)) {
            this.sealed.delete(key);
            this.emittedBytes.delete(key);
        }
    }

    push(toolCallId: string, text: string, agentId?: string): void {
        if (!text) return;
        const key = ShellOutputCoalescer.key(toolCallId, agentId);
        if (this.sealed.has(key)) return;
        // PostgreSQL JSONB rejects U+0000, which would drop the whole event
        // from the CMS; normalize before measuring UTF-8 bytes.
        const clean = text.includes("\u0000") ? text.replaceAll("\u0000", "\uFFFD") : text;
        const existing = this.pending.get(key);
        const used = (this.emittedBytes.get(key) ?? 0) + (existing?.bytes ?? 0);
        const remaining = this.maxCallBytes - used;
        if (remaining <= 0) {
            this.flushKey(key);
            this.sealKey(key);
            return;
        }
        const chunkBytes = Buffer.byteLength(clean, "utf8");
        const capped = chunkBytes >= remaining;
        const slice = chunkBytes > remaining ? truncateUtf8(clean, remaining) : clean;
        const sliceBytes = slice === clean ? chunkBytes : Buffer.byteLength(slice, "utf8");
        if (sliceBytes > 0) {
            let entry = existing;
            if (!entry) {
                entry = { toolCallId, ...(agentId ? { agentId } : {}), parts: [], bytes: 0, timer: null };
                this.pending.set(key, entry);
            }
            entry.parts.push(slice);
            entry.bytes += sliceBytes;
        }
        if (capped) {
            this.flushKey(key);
            this.sealKey(key);
            return;
        }
        const entry = this.pending.get(key);
        if (!entry) return;
        if (entry.bytes >= this.maxBytes) {
            this.flushKey(key);
        } else if (!entry.timer) {
            entry.timer = setTimeout(() => this.flushKey(key), this.maxDelayMs);
        }
    }

    /** Emit what a call has waiting and ignore any post-completion background output (#471). */
    complete(toolCallId: string, agentId?: string): void {
        const key = ShellOutputCoalescer.key(toolCallId, agentId);
        this.flushKey(key);
        this.sealKey(key);
        this.emittedBytes.delete(key);
    }

    /** Emit what a call has waiting without sealing future chunks. */
    flush(toolCallId: string, agentId?: string): void {
        this.flushKey(ShellOutputCoalescer.key(toolCallId, agentId));
    }

    /** Emit every waiting buffer and cancel every timer; called when the turn ends. */
    flushAll(): void {
        for (const key of [...this.pending.keys()]) this.flushKey(key);
        this.emittedBytes.clear();
    }

    private flushKey(key: string): void {
        const entry = this.pending.get(key);
        if (!entry) return;
        this.pending.delete(key);
        if (entry.timer) clearTimeout(entry.timer);
        this.emittedBytes.set(key, (this.emittedBytes.get(key) ?? 0) + entry.bytes);
        this.emit({
            toolCallId: entry.toolCallId,
            ...(entry.agentId ? { agentId: entry.agentId } : {}),
            partialOutput: entry.parts.join(""),
        });
    }
}
