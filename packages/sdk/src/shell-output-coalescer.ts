/**
 * Coalesces SDK 2 `tool.shell_output` chunks into PilotSwarm's
 * `tool.execution_partial_result` events.
 *
 * The runtime publishes live shell output as append-only chunks, hundreds per
 * second for a chatty command (one 2,000-line command produced 646 chunks of
 * 69–1,152 bytes). Each recorded event is one CMS insert, so ManagedSession
 * buffers the chunks of each tool call and emits one event per call at most
 * every `maxDelayMs`, or as soon as `maxBytes` of text are waiting. A call's
 * buffer is flushed when that call completes, and every buffer when the turn
 * ends, so no tail is lost. Chunks of one call keep their order.
 *
 * @internal
 */

/** The partial-output event types, for the parent session and for a native child. */
export const PARTIAL_OUTPUT_EVENT_TYPES: ReadonlySet<string> = new Set([
    "tool.execution_partial_result",
    "native.tool.execution_partial_result",
]);

export interface ShellOutputFlush {
    toolCallId: string;
    /** The native child that ran the call; undefined for the parent session. */
    agentId?: string;
    partialOutput: string;
}

export interface ShellOutputCoalescerOptions {
    maxDelayMs?: number;
    maxBytes?: number;
}

interface Pending {
    toolCallId: string;
    agentId?: string;
    parts: string[];
    bytes: number;
    timer: ReturnType<typeof setTimeout> | null;
}

export class ShellOutputCoalescer {
    private readonly pending = new Map<string, Pending>();
    private readonly maxDelayMs: number;
    private readonly maxBytes: number;

    constructor(private readonly emit: (flush: ShellOutputFlush) => void, options: ShellOutputCoalescerOptions = {}) {
        this.maxDelayMs = options.maxDelayMs ?? 250;
        this.maxBytes = options.maxBytes ?? 8 * 1024;
    }

    private static key(toolCallId: string, agentId?: string): string {
        return `${agentId ?? ""}\u0000${toolCallId}`;
    }

    push(toolCallId: string, text: string, agentId?: string): void {
        if (!text) return;
        const key = ShellOutputCoalescer.key(toolCallId, agentId);
        let entry = this.pending.get(key);
        if (!entry) {
            entry = { toolCallId, ...(agentId ? { agentId } : {}), parts: [], bytes: 0, timer: null };
            this.pending.set(key, entry);
        }
        entry.parts.push(text);
        entry.bytes += Buffer.byteLength(text, "utf8");
        if (entry.bytes >= this.maxBytes) {
            this.flushKey(key);
        } else if (!entry.timer) {
            entry.timer = setTimeout(() => this.flushKey(key), this.maxDelayMs);
        }
    }

    /** Emit what a call has waiting; called when that call completes. */
    flush(toolCallId: string, agentId?: string): void {
        this.flushKey(ShellOutputCoalescer.key(toolCallId, agentId));
    }

    /** Emit every waiting buffer and cancel every timer; called when the turn ends. */
    flushAll(): void {
        for (const key of [...this.pending.keys()]) this.flushKey(key);
    }

    private flushKey(key: string): void {
        const entry = this.pending.get(key);
        if (!entry) return;
        this.pending.delete(key);
        if (entry.timer) clearTimeout(entry.timer);
        this.emit({
            toolCallId: entry.toolCallId,
            ...(entry.agentId ? { agentId: entry.agentId } : {}),
            // PostgreSQL JSONB rejects U+0000, which would drop the whole
            // event from the CMS; NUL-separated output shows as U+FFFD instead.
            partialOutput: entry.parts.join("").replaceAll("\u0000", "\uFFFD"),
        });
    }
}
