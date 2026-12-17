import { afterEach, describe, expect, it, vi } from "vitest";
import { ManagedSession } from "../../src/managed-session.ts";
import { ShellOutputCoalescer } from "../../src/shell-output-coalescer.ts";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";

// SDK 2 publishes live shell output as append-only `tool.shell_output`
// chunks, hundreds per second (one 2,000-line command produced 646 chunks).
// Each recorded event is one CMS insert, so ManagedSession coalesces them per
// tool call into `tool.execution_partial_result` (shell-output-coalescer.ts).
class FakeCopilotSession {
    handlers = [];
    listeners = new Map();
    aborted = false;
    onSend = () => {};

    on(eventTypeOrHandler, handler) {
        if (typeof eventTypeOrHandler === "function") {
            this.handlers.push(eventTypeOrHandler);
            return () => { this.handlers = this.handlers.filter(h => h !== eventTypeOrHandler); };
        }
        const handlers = this.listeners.get(eventTypeOrHandler) ?? [];
        handlers.push(handler);
        this.listeners.set(eventTypeOrHandler, handlers);
        return () => {
            this.listeners.set(eventTypeOrHandler, (this.listeners.get(eventTypeOrHandler) ?? []).filter(h => h !== handler));
        };
    }

    registerTools() {}

    emit(type, data, agentId) {
        const event = { type, data, ...(agentId ? { agentId } : {}) };
        for (const handler of this.handlers) handler(event);
        for (const handler of this.listeners.get(type) ?? []) handler(event);
    }

    async send() { this.onSend(); }

    abort() { this.aborted = true; }
}

const ARGS = { command: "1..2000 | % { \"line $_\" }", description: "Print many lines" };

/** 646 chunks of 69-1,152 bytes, as measured. */
function chunks(count = 646) {
    return Array.from({ length: count }, (_, i) => `chunk-${String(i).padStart(4, "0")}:` + "x".repeat(60 + (i * 37) % 1_084) + "\n");
}

function emitShell(fake, toolCallId, parts, agentId) {
    parts.forEach((text, sequence) => fake.emit("tool.shell_output", { toolCallId, text, sequence, stream: "stdout" }, agentId));
}

async function run(onSend, config = {}, advanceMs = 0) {
    const fake = new FakeCopilotSession();
    // Like the runtime, events arrive after send() has returned.
    fake.onSend = () => { setTimeout(() => onSend(fake), 0); };
    const managed = new ManagedSession("shell-output", fake, { activeCopilotSdkVersion: "v2", ...config });
    const events = [];
    let atSettle;
    const turn = managed.runTurn("run the command", { onEvent: event => events.push(event) })
        .then(result => { atSettle = [...events]; return result; });
    if (advanceMs) await vi.advanceTimersByTimeAsync(advanceMs);
    const result = await turn;
    return { fake, events, atSettle, result };
}

const partials = (events, type = "tool.execution_partial_result") => events.filter(event => event.eventType === type);

describe("SDK 2 shell output coalescing", () => {
    afterEach(() => { vi.useRealTimers(); });

    it("turns many chunks into a bounded number of ordered events without copied arguments", async () => {
        const parts = chunks();
        const { events, result } = await run(fake => {
            fake.emit("tool.execution_start", { toolCallId: "call-1", toolName: "powershell", arguments: ARGS });
            emitShell(fake, "call-1", parts);
            fake.emit("tool.execution_complete", { toolCallId: "call-1", success: true, result: { content: "done" } });
            fake.emit("assistant.message", { content: "Done." });
            fake.emit("session.idle", {});
        });

        expect(result.type).toBe("completed");
        const flushed = partials(events);
        const bytes = parts.reduce((sum, part) => sum + Buffer.byteLength(part), 0);
        console.log(`  ${parts.length} chunks (${bytes} bytes) -> ${flushed.length} events`);
        expect(flushed.length).toBeGreaterThan(0);
        expect(flushed.length).toBeLessThanOrEqual(Math.ceil(bytes / 8192) + 1);
        expect(flushed.map(event => event.data.partialOutput).join("")).toBe(parts.join(""));
        for (const event of flushed) {
            expect(Object.keys(event.data).sort()).toEqual(["durableSessionId", "partialOutput", "toolCallId"]);
            expect(event.data.toolCallId).toBe("call-1");
        }
        const completion = events.findIndex(event => event.eventType === "tool.execution_complete");
        expect(events.indexOf(flushed.at(-1))).toBeLessThan(completion);
        // The raw chunks still reach live consumers, which never record them (STREAMING_EVENT_TYPES).
        expect(result.events.some(event => event.eventType.includes("partial_result") || event.eventType === "tool.shell_output")).toBe(false);
    });

    it("leaves an SDK 1 session's events as they were", async () => {
        const { events } = await run(fake => {
            fake.emit("tool.execution_start", { toolCallId: "call-1", toolName: "bash", arguments: ARGS });
            emitShell(fake, "call-1", ["one\n", "two\n"]);
            fake.emit("tool.execution_complete", { toolCallId: "call-1", success: true });
            fake.emit("session.idle", {});
        }, { activeCopilotSdkVersion: "v1" });
        expect(partials(events)).toEqual([]);
    });

    it("replaces NUL, which PostgreSQL JSONB refuses, and keeps the printable output", async () => {
        const { events } = await run(fake => {
            emitShell(fake, "call-1", ["a.txt\u0000", "b.txt\u0000"]);
            fake.emit("tool.execution_complete", { toolCallId: "call-1", success: true });
            fake.emit("session.idle", {});
        });
        const output = partials(events).map(event => event.data.partialOutput).join("");
        expect(output).toBe("a.txt\uFFFDb.txt\uFFFD");
        expect(() => JSON.parse(JSON.stringify({ output }))).not.toThrow();
    });

    it("keeps each call's chunks in order when two calls interleave", async () => {
        const first = chunks(40).map(part => `A${part}`);
        const second = chunks(40).map(part => `B${part}`);
        const { events } = await run(fake => {
            first.forEach((text, i) => {
                fake.emit("tool.shell_output", { toolCallId: "a", text, sequence: i });
                fake.emit("tool.shell_output", { toolCallId: "b", text: second[i], sequence: i });
            });
            fake.emit("tool.execution_complete", { toolCallId: "a", success: true });
            fake.emit("tool.execution_complete", { toolCallId: "b", success: true });
            fake.emit("session.idle", {});
        });
        const output = id => partials(events).filter(event => event.data.toolCallId === id).map(event => event.data.partialOutput).join("");
        expect(output("a")).toBe(first.join(""));
        expect(output("b")).toBe(second.join(""));
    });

    it("flushes a quiet call after 250 ms, before it completes", async () => {
        vi.useFakeTimers();
        const { events } = await run(fake => {
            emitShell(fake, "call-1", ["first line\n", "second line\n"]);
            setTimeout(() => {
                fake.emit("tool.execution_complete", { toolCallId: "call-1", success: true });
                fake.emit("session.idle", {});
            }, 1_000);
        }, {}, 1_100);
        const flushed = partials(events);
        expect(flushed.map(event => event.data.partialOutput)).toEqual(["first line\nsecond line\n"]);
        expect(events.indexOf(flushed[0])).toBeLessThan(events.findIndex(event => event.eventType === "tool.execution_complete"));
    });

    it("records the tail of a call that never completed when the turn is cut off", async () => {
        vi.useFakeTimers();
        const parts = chunks(12);
        const { fake, events, atSettle, result } = await run(fake => {
            emitShell(fake, "call-1", parts);
            // Then the runtime goes silent; the inactivity watchdog aborts.
        }, { turnInactivityTimeoutMs: 100 }, 300);
        expect(result.type).toBe("error");
        expect(fake.aborted).toBe(true);
        // Recorded by the time the turn returns, not by a later timer.
        expect(partials(atSettle).map(event => event.data.partialOutput).join("")).toBe(parts.join(""));
        const before = events.length;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(events.length).toBe(before);
    });

    it("coalesces a native child's shell output the same way", async () => {
        const parts = chunks(200);
        const { events } = await run(fake => {
            emitShell(fake, "child-call", parts, "agent-7");
            fake.emit("tool.execution_complete", { toolCallId: "child-call", success: true }, "agent-7");
            fake.emit("session.idle", {});
        });
        const flushed = partials(events, "native.tool.execution_partial_result");
        expect(flushed.length).toBeLessThanOrEqual(Math.ceil(parts.join("").length / 8192) + 1);
        expect(flushed.map(event => event.data.partialOutput).join("")).toBe(parts.join(""));
        for (const event of flushed) {
            expect(Object.keys(event.data).sort()).toEqual(["durableSessionId", "nativeAgentId", "partialOutput", "toolCallId"]);
            expect(event.data.nativeAgentId).toBe("agent-7");
        }
        expect(partials(events)).toEqual([]);
    });
});

describe("SDK 2 runtime model ids", () => {
    const usage = async config => {
        const { events } = await run(fake => {
            fake.emit("assistant.usage", { model: "azure-openai/org__model", inputTokens: 1, outputTokens: 1 });
            fake.emit("subagent.started", { toolCallId: "t", model: "azure-openai/org__model", firstDispatchedModel: "azure-openai/org__model" });
            fake.emit("assistant.usage", { model: "other-model", inputTokens: 1, outputTokens: 1 });
            fake.emit("session.idle", {});
        }, { canonicalSdkModel: "azure-openai/org__model", sdkModelName: "org/model", ...config });
        return events.filter(event => ["assistant.usage", "subagent.started"].includes(event.eventType))
            .map(event => [event.data.model, event.data.firstDispatchedModel ?? null]);
    };

    it("records every model field of an SDK 2 session under the catalog name", async () => {
        expect(await usage({})).toEqual([["org/model", null], ["org/model", "org/model"], ["other-model", null]]);
    });

    it("leaves an SDK 1 session's model fields as reported", async () => {
        expect(await usage({ activeCopilotSdkVersion: "v1" }))
            .toEqual([["azure-openai/org__model", null], ["azure-openai/org__model", "azure-openai/org__model"], ["other-model", null]]);
    });
});

describe("runTurn records a call's start, output tail and completion in order", () => {
    // A recorded event's CMS seq is taken when its insert runs. The tail is
    // flushed just before the completion, so its insert must run first even
    // while earlier partial-output inserts are still in flight.
    it.each([
        ["top-level", undefined, "tool.execution_start", "tool.execution_partial_result", "tool.execution_complete"],
        ["native child", "agent-7", "native.tool.execution_start", "native.tool.execution_partial_result", "native.tool.execution_complete"],
    ])("%s", async (_label, agentId, startType, partialType, completeType) => {
        const inserted = [];
        const h = makeRunTurnHarness({
            turn: async opts => {
                const fake = new FakeCopilotSession();
                fake.onSend = () => setTimeout(() => {
                    fake.emit("tool.execution_start", { toolCallId: "call-1", toolName: "powershell", arguments: ARGS }, agentId);
                    // An earlier flush (8 KB) whose insert is slow, then the tail.
                    fake.emit("tool.shell_output", { toolCallId: "call-1", text: "x".repeat(8_192), sequence: 0 }, agentId);
                    fake.emit("tool.shell_output", { toolCallId: "call-1", text: "tail\n", sequence: 1 }, agentId);
                    fake.emit("tool.execution_complete", { toolCallId: "call-1", success: true }, agentId);
                    fake.emit("assistant.message", { content: "Done." });
                    fake.emit("session.idle", {});
                }, 0);
                return new ManagedSession("harness-session", fake, { activeCopilotSdkVersion: "v2" }).runTurn("run the command", opts);
            },
            catalogExtras: {
                recordEvents: vi.fn(async (_sessionId, events) => {
                    inserted.push(...events);
                    await new Promise(resolve => setTimeout(resolve, 20));
                }),
            },
        });
        await h.runTurn();
        const order = inserted.filter(event => [startType, partialType, completeType].includes(event.eventType))
            .map(event => event.eventType === partialType
                ? `partial:${event.data.partialOutput.slice(0, 4)}`
                : event.eventType === startType ? "start" : "complete");
        console.log(`  ${_label}: ${order.join(" -> ")}`);
        expect(order).toEqual(["start", "partial:xxxx", "partial:tail", "complete"]);
        const fullOrder = inserted.map(event => event.eventType);
        expect(fullOrder.indexOf(startType)).toBeLessThan(fullOrder.indexOf(partialType));
        expect(fullOrder.indexOf(partialType)).toBeLessThan(fullOrder.indexOf(completeType));
        expect(fullOrder.indexOf(completeType)).toBeLessThan(fullOrder.indexOf("assistant.message"));
    });
});

describe("SDK 2 shell output bounds (#471)", () => {
    afterEach(() => { vi.useRealTimers(); });

    it.each([
        ["top-level", undefined, "tool.execution_partial_result", "tool.execution_complete", "tool.shell_output"],
        ["native child", "agent-7", "native.tool.execution_partial_result", "native.tool.execution_complete", "native.tool.shell_output"],
    ])("drops background shell chunks emitted after completion on %s calls", async (_label, agentId, partialType, completeType, rawShellType) => {
        const live = [];
        const h = makeRunTurnHarness({
            turn: async opts => {
                const fake = new FakeCopilotSession();
                fake.onSend = () => setTimeout(() => {
                    fake.emit("tool.execution_start", {
                        toolCallId: "call-rg",
                        toolName: "bash",
                        arguments: { command: "rg -n needle /", description: "Long search" },
                    }, agentId);
                    fake.emit("tool.shell_output", { toolCallId: "call-rg", text: "before-1\n", sequence: 0 }, agentId);
                    fake.emit("tool.shell_output", { toolCallId: "call-rg", text: "before-2\n", sequence: 1 }, agentId);
                    fake.emit("tool.execution_complete", {
                        toolCallId: "call-rg",
                        toolName: "bash",
                        success: true,
                        result: "Output too large to read at once",
                    }, agentId);
                    // Background command keeps streaming 8 MB after bash initial_wait returned (#471).
                    for (let seq = 2; seq < 2_002; seq++) {
                        fake.emit("tool.shell_output", { toolCallId: "call-rg", text: "o".repeat(4_096), sequence: seq }, agentId);
                    }
                    // Also leave a sub-8KB tail after completion to test turn-end flushAll().
                    fake.emit("tool.shell_output", { toolCallId: "call-rg", text: "post-complete-tail\n", sequence: 2_002 }, agentId);
                    fake.emit("assistant.message", { content: "Done." });
                    fake.emit("session.idle", {});
                }, 0);
                return new ManagedSession("bg-flood", fake, { activeCopilotSdkVersion: "v2" }).runTurn("go", {
                    ...opts,
                    onEvent: event => {
                        live.push(event);
                        opts.onEvent?.(event);
                    },
                });
            },
        });

        const result = await h.runTurn("bg-flood");
        expect(result.type).toBe("completed");
        // Live consumers still see every raw tool.shell_output chunk.
        expect(live.filter(e => e.eventType === rawShellType)).toHaveLength(2_003);

        // CMS recorded only the pre-completion partial output, strictly before completion.
        const recordedPartials = h.recordedEvents.filter(e => e.eventType === partialType);
        expect(recordedPartials).toHaveLength(1);
        expect(recordedPartials.map(e => e.data.partialOutput).join("")).toBe("before-1\nbefore-2\n");
        const completeIdx = h.recordedEvents.findIndex(e => e.eventType === completeType);
        expect(completeIdx).toBeGreaterThan(0);
        for (const p of recordedPartials) {
            expect(h.recordedEvents.indexOf(p)).toBeLessThan(completeIdx);
        }
    });

    it("caps per-call coalesced partial output at 512 KiB while leaving later calls unaffected", async () => {
        const { events, result } = await run(fake => {
            fake.emit("tool.execution_start", { toolCallId: "flood-1", toolName: "bash", arguments: ARGS });
            // 500 x 4 KiB = 2 MiB of foreground output before completion.
            for (let seq = 0; seq < 500; seq++) {
                fake.emit("tool.shell_output", { toolCallId: "flood-1", text: "a".repeat(4_096), sequence: seq });
            }
            fake.emit("tool.execution_complete", { toolCallId: "flood-1", success: true });

            fake.emit("tool.execution_start", { toolCallId: "normal-2", toolName: "bash", arguments: ARGS });
            fake.emit("tool.shell_output", { toolCallId: "normal-2", text: "second-call-ok\n", sequence: 0 });
            fake.emit("tool.execution_complete", { toolCallId: "normal-2", success: true });
            fake.emit("assistant.message", { content: "Done." });
            fake.emit("session.idle", {});
        });

        expect(result.type).toBe("completed");
        const floodPartials = partials(events).filter(e => e.data.toolCallId === "flood-1");
        const floodBytes = floodPartials.reduce((sum, e) => sum + Buffer.byteLength(e.data.partialOutput, "utf8"), 0);
        expect(floodBytes).toBe(512 * 1024);
        expect(floodPartials.length).toBeLessThanOrEqual(64);

        const secondPartials = partials(events).filter(e => e.data.toolCallId === "normal-2");
        expect(secondPartials.map(e => e.data.partialOutput).join("")).toBe("second-call-ok\n");
    });

    it("slices multi-byte UTF-8 and NUL replacements cleanly at maxCallBytes without splitting characters", () => {
        const flushed = [];
        const coalescer = new ShellOutputCoalescer(e => flushed.push(e), { maxBytes: 64, maxCallBytes: 10 });
        // "abcde" = 5 bytes; "🚀" = 4 bytes (total 9); second "🚀" (4 bytes) does not fit in remaining 1 byte.
        coalescer.push("utf8-call", "abcde🚀");
        coalescer.push("utf8-call", "🚀after");
        coalescer.complete?.("utf8-call");
        coalescer.flushAll();

        const joined = flushed.filter(e => e.toolCallId === "utf8-call").map(e => e.partialOutput).join("");
        expect(joined).toBe("abcde🚀");
        expect(Buffer.byteLength(joined, "utf8")).toBeLessThanOrEqual(10);
        expect(joined.includes("\uFFFD")).toBe(false);

        // NUL (\u0000 -> \uFFFD = 3 UTF-8 bytes each): 3 NULs = 9 bytes <= 10; 4th NUL would be 12 bytes > 10.
        coalescer.push("nul-call", "\u0000\u0000\u0000\u0000");
        coalescer.flushAll();
        const nulJoined = flushed.filter(e => e.toolCallId === "nul-call").map(e => e.partialOutput).join("");
        expect(nulJoined).toBe("\uFFFD\uFFFD\uFFFD");
        expect(Buffer.byteLength(nulJoined, "utf8")).toBe(9);
    });

    it("delivers raw tool.shell_output to live onEvent before coalesced partial_result flushes", async () => {
        const { events } = await run(fake => {
            fake.emit("tool.execution_start", { toolCallId: "order-1", toolName: "bash", arguments: ARGS });
            // Immediate >= 8 KiB flush on a single push: live onEvent must still see tool.shell_output first.
            fake.emit("tool.shell_output", { toolCallId: "order-1", text: "z".repeat(9_000), sequence: 0 });
            fake.emit("tool.execution_complete", { toolCallId: "order-1", success: true });
            fake.emit("session.idle", {});
        });

        const rawIdx = events.findIndex(e => e.eventType === "tool.shell_output" && e.data.toolCallId === "order-1");
        const partialIdx = events.findIndex(e => e.eventType === "tool.execution_partial_result" && e.data.toolCallId === "order-1");
        const completeIdx = events.findIndex(e => e.eventType === "tool.execution_complete" && e.data.toolCallId === "order-1");
        expect(rawIdx).toBeGreaterThanOrEqual(0);
        expect(partialIdx).toBeGreaterThan(rawIdx);
        expect(completeIdx).toBeGreaterThan(partialIdx);
    });

    it("keeps completed shell calls sealed across later turns on a warm ManagedSession", async () => {
        const fake = new FakeCopilotSession();
        const managed = new ManagedSession("warm-multi-turn", fake, { activeCopilotSdkVersion: "v2" });

        // Turn 1: bash call completes after initial_wait, leaving a background command alive.
        const turn1Events = [];
        fake.onSend = () => setTimeout(() => {
            fake.emit("tool.execution_start", { toolCallId: "bg-turn-1", toolName: "bash", arguments: ARGS });
            fake.emit("tool.shell_output", { toolCallId: "bg-turn-1", text: "turn1-head\n", sequence: 0 });
            fake.emit("tool.execution_complete", { toolCallId: "bg-turn-1", success: true });
            fake.emit("assistant.message", { content: "Turn 1 done." });
            fake.emit("session.idle", {});
        }, 0);
        const r1 = await managed.runTurn("start background job", { onEvent: e => turn1Events.push(e) });
        expect(r1.type).toBe("completed");
        expect(partials(turn1Events).map(e => e.data.partialOutput).join("")).toBe("turn1-head\n");

        // Turn 2 on the same warm ManagedSession: Turn 1's background shell keeps streaming chunks,
        // while Turn 2 also runs its own fresh shell call.
        const turn2Events = [];
        fake.onSend = () => setTimeout(() => {
            fake.emit("tool.shell_output", { toolCallId: "bg-turn-1", text: "lingering-from-turn-1\n", sequence: 99 });
            fake.emit("tool.execution_start", { toolCallId: "fg-turn-2", toolName: "bash", arguments: ARGS });
            fake.emit("tool.shell_output", { toolCallId: "fg-turn-2", text: "turn2-fresh\n", sequence: 0 });
            fake.emit("tool.execution_complete", { toolCallId: "fg-turn-2", success: true });
            fake.emit("tool.shell_output", { toolCallId: "bg-turn-1", text: "lingering-tail\n", sequence: 100 });
            fake.emit("assistant.message", { content: "Turn 2 done." });
            fake.emit("session.idle", {});
        }, 0);
        const r2 = await managed.runTurn("follow up", { onEvent: e => turn2Events.push(e) });
        expect(r2.type).toBe("completed");
        expect(partials(turn2Events).filter(e => e.data.toolCallId === "bg-turn-1")).toEqual([]);
        expect(partials(turn2Events).filter(e => e.data.toolCallId === "fg-turn-2").map(e => e.data.partialOutput).join(""))
            .toBe("turn2-fresh\n");
    });
});

