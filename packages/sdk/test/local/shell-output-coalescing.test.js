import { afterEach, describe, expect, it, vi } from "vitest";
import { ManagedSession } from "../../src/managed-session.ts";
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
