/**
 * Issue 629: real Copilot CLI + scripted local OpenAI model endpoint tests for
 * in-turn plain-reply feedback (size and finish_reason: length, max 2 tries),
 * pre-send session.oversized_reply diagnostics (reply vs field-only events),
 * rejected token-limit correction settling once, post-send turn-control failure
 * propagation, unified ask_user bounding before session.input_required_started,
 * queued cron suppression, cut-only endings (wait, signal_wait, ask_user,
 * Workflow agent step, QUESTION FOR PARENT), and sub-agent parent digest delivery.
 *
 * Imports only pre-existing SDK modules so every test loads and fails
 * behaviorally on the unmodified base commit.
 */
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import { createRuntime } from "../../src/orchestration/runtime.ts";
import { buildPendingChildDigestSystemPrompt } from "../../src/orchestration/lifecycle.ts";
import { handleTurnResult } from "../../src/orchestration/turn.ts";

const TIMEOUT = 90_000;
const BIG_300KB = "repeated-line\n".repeat(22_000);
const cleanups = [];

afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
        await fn().catch(() => {});
    }
});

function lastUserMessage(body) {
    const users = (body?.messages ?? []).filter((m) => m?.role === "user");
    const last = users.at(-1);
    if (!last) return "";
    if (typeof last.content === "string") return last.content;
    if (Array.isArray(last.content)) return last.content.map((p) => p?.text ?? "").join("");
    return "";
}

async function startLocalScriptedEndpoint(respond) {
    const requests = [];
    const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const lastU = lastUserMessage(body);
        const isCompaction = /history is being compacted|detailed summary of the conversation/i.test(lastU);
        const isSession = Array.isArray(body?.tools) && body.tools.length > 0 && !isCompaction;
        const callIndex = isSession ? requests.filter((r) => r.isSession).length + 1 : 0;
        requests.push({ url: req.url, body, isSession, callIndex });

        const answer = isSession
            ? await respond(body, callIndex)
            : { content: isCompaction ? "Compacted summary." : "Short title", finishReason: "stop", completionTokens: 4 };

        const id = `cmp-${requests.length}`;
        const calls = answer.tools?.map((t, i) => ({
            id: `call-${id}-${i}`,
            type: "function",
            function: { name: t.name, arguments: JSON.stringify(t.args ?? {}) },
        }));
        const message = { role: "assistant", content: answer.content ?? null, ...(calls?.length ? { tool_calls: calls } : {}) };
        const finishReason = answer.finishReason ?? (calls?.length ? "tool_calls" : "stop");
        const completionTokens = answer.completionTokens ?? 42;
        const usage = { prompt_tokens: 100, completion_tokens: completionTokens, total_tokens: 100 + completionTokens };

        if (body.stream) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            const delta = message.tool_calls
                ? { ...message, tool_calls: message.tool_calls.map((c, index) => ({ index, ...c })) }
                : message;
            res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage })}\n\n`);
            res.end("data: [DONE]\n\n");
            return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id, object: "chat.completion", model: body.model, choices: [{ index: 0, message, finish_reason: finishReason }], usage }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });
    return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests };
}

async function createScriptedSession(respond, sessionConfig = {}) {
    const home = mkdtempSync(join(tmpdir(), "ps-629-feedback-"));
    cleanups.push(async () => rmSync(home, { recursive: true, force: true }));
    const endpoint = await startLocalScriptedEndpoint(respond);
    const manager = new SessionManager(undefined, null, {
        modelProviders: new ModelProviderRegistry({
            providers: [{ id: "fixture", type: "openai", wireApi: "completions", baseUrl: endpoint.baseUrl, apiKey: "synthetic", models: ["gpt-4.1"] }],
        }),
        turnTimeoutMs: 45_000,
    }, join(home, "session-state"));
    cleanups.push(async () => manager.shutdown());
    manager.setFactStore({
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    });
    const sessionId = randomUUID();
    const config = { model: "fixture:gpt-4.1", workingDirectory: home, ...sessionConfig };
    manager.setConfig(sessionId, config);
    const session = await manager.getOrCreate(sessionId, config, { turnIndex: 0 });
    return { session, sessionId, endpoint, manager };
}

describe("issue 629: in-turn oversized reply feedback on real Copilot runtime", () => {
    it("plain completed 300 KB reply gets feedback, emits asked_to_shorten before send with no reply text, and delivers shortened reply", { timeout: TIMEOUT }, async () => {
        const { session, endpoint } = await createScriptedSession((_body, callIndex) => {
            if (callIndex === 1) return { content: BIG_300KB, finishReason: "stop", completionTokens: 85_000 };
            return { content: "Short summary: details saved to artifact.", finishReason: "stop", completionTokens: 12 };
        });
        const liveEvents = [];
        const result = await session.runTurn("Summarize the report.", { turnIndex: 0, onEvent: (ev) => liveEvents.push(ev) });
        expect(result.type).toBe("completed");
        expect(result.content).toBe("Short summary: details saved to artifact.");
        const sessionReqs = endpoint.requests.filter((r) => r.isSession);
        expect(sessionReqs).toHaveLength(2);
        const feedbackText = lastUserMessage(sessionReqs[1].body);
        expect(feedbackText).toContain(String(Buffer.byteLength(BIG_300KB, "utf8")));
        expect(feedbackText).toContain("53248");

        const oversizedEvents = liveEvents.filter((e) => e.eventType === "session.oversized_reply");
        expect(oversizedEvents).toHaveLength(1);
        const ev = oversizedEvents[0].data;
        expect(ev.sizeBytes).toBe(Buffer.byteLength(BIG_300KB, "utf8"));
        expect(ev.jsonBytes).toBeGreaterThan(ev.sizeBytes);
        expect(ev.limitBytes).toBe(53_248);
        expect(ev.model).toBe("gpt-4.1");
        expect(ev.outputTokens).toBe(85_000);
        expect(ev.attempt).toBe(1);
        expect(ev.action).toBe("asked_to_shorten");
        expect(JSON.stringify(ev)).not.toContain("repeated-line");
    });

    it("repeated oversized plain replies stop after 2 tries and deliver truncated text with transcript marker", { timeout: TIMEOUT }, async () => {
        const { session, endpoint } = await createScriptedSession((_body, callIndex) => {
            if (callIndex <= 3) return { content: BIG_300KB, finishReason: "stop", completionTokens: 80_000 };
            return { content: "Follow-up turn works.", finishReason: "stop", completionTokens: 8 };
        });
        const liveEvents = [];
        const result = await session.runTurn("Dump everything.", { turnIndex: 0, onEvent: (ev) => liveEvents.push(ev) });
        expect(result.type).toBe("completed");
        expect(Buffer.byteLength(JSON.stringify(result.content), "utf8")).toBeLessThanOrEqual(53_248);
        expect(result.content).toMatch(/transcript/i);
        expect(result.content).toContain(String(Buffer.byteLength(BIG_300KB, "utf8")));
        expect(endpoint.requests.filter((r) => r.isSession)).toHaveLength(3);

        const oversizedEvents = liveEvents.filter((e) => e.eventType === "session.oversized_reply");
        expect(oversizedEvents.map((e) => e.data.action)).toEqual(["asked_to_shorten", "asked_to_shorten", "cut"]);
        expect(oversizedEvents.map((e) => e.data.attempt)).toEqual([1, 2, 3]);

        const turn2 = await session.runTurn("Are you still alive?", { turnIndex: 1 });
        expect(turn2.type).toBe("completed");
        expect(turn2.content).toBe("Follow-up turn works.");
    });

    it("output token limit (finish_reason: length) triggers feedback, recovers cleanly, and caps repeated exhaustion at 2 tries", { timeout: TIMEOUT }, async () => {
        {
            const { session, endpoint } = await createScriptedSession((body, callIndex) => {
                if (/output token limit/i.test(lastUserMessage(body))) return { content: "Complete concise reply.", finishReason: "stop", completionTokens: 10 };
                return { content: `Partial reply part ${callIndex}...`, finishReason: "length", completionTokens: 4096 };
            });
            const liveEvents = [];
            const result = await session.runTurn("Explain the issue.", { turnIndex: 0, onEvent: (ev) => liveEvents.push(ev) });
            expect(result.type).toBe("completed");
            expect(result.content).toBe("Complete concise reply.");
            const lastFeedback = lastUserMessage(endpoint.requests.filter((r) => r.isSession).at(-1).body);
            expect(lastFeedback).toMatch(/output token limit/i);
            expect(lastFeedback).toMatch(/limit for a reply is 53248 bytes/i);
            const evs = liveEvents.filter((e) => e.eventType === "session.oversized_reply");
            expect(evs).toHaveLength(1);
            expect(evs[0].data.finishReason).toBe("length");
            expect(evs[0].data.outputTokens).toBe(4096);
            expect(evs[0].data.action).toBe("asked_to_shorten");
        }
        {
            const { session } = await createScriptedSession((_body, callIndex) => (
                { content: `Cut off fragment ${callIndex}`, finishReason: "length", completionTokens: 4096 }
            ));
            const liveEvents = [];
            const result = await session.runTurn("Keep cutting off.", { turnIndex: 0, onEvent: (ev) => liveEvents.push(ev) });
            expect(result.type).toBe("completed");
            expect(result.content).toMatch(/output token limit/i);
            expect(result.content).toMatch(/transcript/i);
            const evs = liveEvents.filter((e) => e.eventType === "session.oversized_reply");
            expect(evs.map((e) => e.data.action)).toEqual(["asked_to_shorten", "asked_to_shorten", "cut"]);
        }
    });

    it("rejected token-limit correction produces exactly one event and one marker, and post-send turn-control failure propagates", { timeout: TIMEOUT }, async () => {
        // 1. Pre-send rejection on finish_reason: length -> ONE event (asked_to_shorten) and ONE marker (no second check!)
        {
            const { session } = await createScriptedSession(() => (
                { content: "Partial length-limited reply", finishReason: "length", completionTokens: 4096 }
            ));
            const origSend = session.copilotSession.send.bind(session.copilotSession);
            let sendCalls = 0;
            session.copilotSession.send = async (msg) => {
                sendCalls++;
                if (sendCalls === 2) throw new Error("transient rate limit before send");
                return origSend(msg);
            };
            const liveEvents = [];
            const res = await session.runTurn("Length-limited with rejected send.", { turnIndex: 0, onEvent: (e) => liveEvents.push(e) });
            expect(res.type).toBe("completed");
            expect(res.content).toMatch(/output token limit/i);
            expect((res.content.match(/\[Truncated:/g) ?? [])).toHaveLength(1);
            const evs = liveEvents.filter((e) => e.eventType === "session.oversized_reply");
            expect(evs.map((e) => e.data.action)).toEqual(["asked_to_shorten"]);
        }
        // 2. Post-send turn-control failure: asked_to_shorten already recorded AND error propagates
        {
            const { session } = await createScriptedSession(async (_body, callIndex) => {
                if (callIndex === 1) return { content: BIG_300KB, finishReason: "stop", completionTokens: 80_000 };
                await new Promise((r) => setTimeout(r, 80));
                return { content: "Too late.", finishReason: "stop", completionTokens: 5 };
            });
            const controlErr = new Error("turn-control admission failed");
            let portRef = null, heldErr = null, gateOpens = 0;
            const fakeTurnControl = {
                attach: (port) => { portRef = port; }, detach: () => {}, heldStop: () => null, heldFailure: () => heldErr, hasHeldControls: () => false,
                gateOpened: () => { gateOpens++; if (gateOpens === 2) { heldErr = controlErr; portRef?.failTurn(controlErr); } },
            };
            const liveEvents = [];
            const failRes = await session.runTurn("Control fails during correction.", { turnIndex: 0, turnControl: fakeTurnControl, onEvent: (e) => liveEvents.push(e) });
            expect(failRes.type).toBe("error");
            expect(failRes.message).toMatch(/turn-control admission failed/);
            expect(liveEvents.filter((e) => e.eventType === "session.oversized_reply").map((e) => e.data.action)).toEqual(["asked_to_shorten"]);
        }
    });

    it("wait turn with 300 KB reply and 300 KB reason sends no feedback, keeps wait ending, and emits reply cut plus field-only reason cut", { timeout: TIMEOUT }, async () => {
        const { session, endpoint } = await createScriptedSession((_body, callIndex) => {
            if (callIndex === 1) return { content: BIG_300KB, tools: [{ name: "wait", args: { seconds: 60, reason: BIG_300KB } }], finishReason: "tool_calls", completionTokens: 90_000 };
            return { content: "", finishReason: "stop", completionTokens: 2 };
        });
        const liveEvents = [];
        const res = await session.runTurn("Wait for the build.", { turnIndex: 0, onEvent: (e) => liveEvents.push(e) });
        expect(res.type).toBe("wait");
        expect(res.seconds).toBe(60);
        expect(res.content).toMatch(/transcript/i);
        expect(endpoint.requests.filter((r) => r.isSession)).toHaveLength(2);
        const evs = liveEvents.filter((e) => e.eventType === "session.oversized_reply");
        const replyEv = evs.find((e) => !e.data.field);
        const reasonEv = evs.find((e) => e.data.field === "reason");
        expect(replyEv?.data.action).toBe("cut");
        expect(reasonEv?.data).toEqual({ field: "reason", sizeBytes: expect.any(Number), limitBytes: 8_192, action: "cut" });
        expect("model" in (reasonEv?.data ?? {})).toBe(false);
    });

    it("signal_wait turn with 300 KB reply sends no feedback, keeps signal_wait ending, and emits cut event", { timeout: TIMEOUT }, async () => {
        const { session, endpoint } = await createScriptedSession((_body, callIndex) => {
            if (callIndex === 1) return { content: BIG_300KB, tools: [{ name: "wait_for_signal", args: { names: ["build_done"], reason: "waiting for deploy" } }], finishReason: "tool_calls", completionTokens: 90_000 };
            return { content: "", finishReason: "stop", completionTokens: 2 };
        }, { signalsTurn: true });
        const liveEvents = [];
        const res = await session.runTurn("Wait for build_done.", { turnIndex: 0, onEvent: (e) => liveEvents.push(e) });
        expect(res.type).toBe("signal_wait");
        expect(res.names).toEqual(["build_done"]);
        expect(res.content).toMatch(/transcript/i);
        expect(endpoint.requests.filter((r) => r.isSession)).toHaveLength(2);
        const evs = liveEvents.filter((e) => e.eventType === "session.oversized_reply");
        expect(evs).toHaveLength(1);
        expect(evs[0].data.action).toBe("cut");
    });

    it("ask_user cuts question and choices before session.input_required_started, emits field-only events with no model data, and sends no feedback", { timeout: TIMEOUT }, async () => {
        // 1. Huge question + short choices [A, B] -> early event matches TurnResult byte-for-byte, allowFreeform stays false, no model data in cut event
        {
            const { session, endpoint } = await createScriptedSession((_body, callIndex) => {
                if (callIndex === 1) return { content: null, tools: [{ name: "ask_user", args: { question: BIG_300KB, choices: ["A", "B"], allowFreeform: false } }], finishReason: "tool_calls", completionTokens: 90_000 };
                return { content: "", finishReason: "stop", completionTokens: 2 };
            });
            const liveEvents = [];
            const res = await session.runTurn("Ask the user.", { turnIndex: 0, onEvent: (e) => liveEvents.push(e) });
            expect(res.type).toBe("input_required");
            expect(res.choices).toEqual(["A", "B"]);
            expect(res.allowFreeform).toBe(false);
            expect(Buffer.byteLength(JSON.stringify(res.question), "utf8")).toBeLessThanOrEqual(24_576);
            expect(endpoint.requests.filter((r) => r.isSession)).toHaveLength(2);

            const started = liveEvents.find((e) => e.eventType === "session.input_required_started");
            expect(started?.data.question).toBe(res.question);
            expect(started?.data.choices).toEqual(["A", "B"]);
            expect(started?.data.allowFreeform).toBe(false);

            const evs = liveEvents.filter((e) => e.eventType === "session.oversized_reply");
            expect(evs).toHaveLength(1);
            expect(evs[0].data).toEqual({ field: "question", sizeBytes: Buffer.byteLength(JSON.stringify(BIG_300KB), "utf8"), limitBytes: 24_576, action: "cut" });
            expect("model" in evs[0].data).toBe(false);
            expect("outputTokens" in evs[0].data).toBe(false);
            expect("finishReason" in evs[0].data).toBe(false);
        }
        // 2. Oversized choices (>24 KiB) -> early event and TurnResult both open allowFreeform with left-out note
        {
            const bigChoices = Array.from({ length: 6 }, (_, i) => `opt-${i}-${"x".repeat(7_000)}`);
            const { session } = await createScriptedSession((_body, callIndex) => {
                if (callIndex === 1) return { content: null, tools: [{ name: "ask_user", args: { question: "Pick one", choices: bigChoices, allowFreeform: false } }], finishReason: "tool_calls", completionTokens: 100 };
                return { content: "", finishReason: "stop", completionTokens: 2 };
            });
            const liveEvents = [];
            const res = await session.runTurn("Pick option.", { turnIndex: 0, onEvent: (e) => liveEvents.push(e) });
            const started = liveEvents.find((e) => e.eventType === "session.input_required_started");
            expect(res.allowFreeform).toBe(true);
            expect(res.question).toMatch(/\(\d+ of 6 choices left out: too long\)$/);
            expect(started?.data.question).toBe(res.question);
            expect(started?.data.choices).toEqual(res.choices);
            expect(started?.data.allowFreeform).toBe(true);
            const ev = liveEvents.find((e) => e.eventType === "session.oversized_reply" && e.data.field === "choices");
            expect(ev?.data).toEqual({ field: "choices", sizeBytes: Buffer.byteLength(JSON.stringify(bigChoices), "utf8"), limitBytes: 24_576, action: "cut" });
        }
        // 3. Question at 24,574 JSON bytes (<= 24,576) shortened ONLY to fit omission note -> BOTH question & choices field events emitted, identical text!
        {
            const edgeQ = "q".repeat(24_572);
            const edgeChoices = ["A", "x".repeat(25_000)];
            const { session } = await createScriptedSession((_body, callIndex) => {
                if (callIndex === 1) return { content: null, tools: [{ name: "ask_user", args: { question: edgeQ, choices: edgeChoices, allowFreeform: false } }], finishReason: "tool_calls", completionTokens: 100 };
                return { content: "", finishReason: "stop", completionTokens: 2 };
            });
            const liveEvents = [];
            const res = await session.runTurn("Edge ask.", { turnIndex: 0, onEvent: (e) => liveEvents.push(e) });
            const started = liveEvents.find((e) => e.eventType === "session.input_required_started");
            expect(res.allowFreeform).toBe(true);
            expect(res.choices).toEqual(["A"]);
            expect(res.question.endsWith("(1 of 2 choices left out: too long)")).toBe(true);
            expect(started?.data.question).toBe(res.question);
            const cutFields = liveEvents.filter((e) => e.eventType === "session.oversized_reply").map((e) => e.data.field).sort();
            expect(cutFields).toEqual(["choices", "question"]);
            for (const e of liveEvents.filter((x) => x.eventType === "session.oversized_reply")) {
                expect("model" in e.data).toBe(false);
            }
        }
    });

    it("queued cron action suppresses feedback, preserves queued cron once, and emits reply cut plus field-only reason cut", { timeout: TIMEOUT }, async () => {
        const { session, endpoint } = await createScriptedSession((_body, callIndex) => {
            if (callIndex === 1) return { content: null, tools: [{ name: "cron", args: { seconds: 60, reason: BIG_300KB } }], finishReason: "tool_calls", completionTokens: 500 };
            return { content: BIG_300KB, finishReason: "stop", completionTokens: 80_000 };
        });
        const liveEvents = [];
        const res = await session.runTurn("Schedule check.", { turnIndex: 0, onEvent: (e) => liveEvents.push(e) });
        expect(res.type).toBe("completed");
        expect(res.content).toMatch(/transcript/i);
        expect(res.queuedActions).toHaveLength(1);
        expect(res.queuedActions[0].type).toBe("cron");
        // No corrective feedback call: only initial tool call + final reply (2 calls)
        expect(endpoint.requests.filter((r) => r.isSession)).toHaveLength(2);
        const evs = liveEvents.filter((e) => e.eventType === "session.oversized_reply");
        expect(evs.find((e) => !e.data.field)?.data.action).toBe("cut");
        const reasonEv = evs.find((e) => e.data.field === "reason");
        expect(reasonEv?.data).toEqual({ field: "reason", sizeBytes: expect.any(Number), limitBytes: 49_152, action: "cut" });
        expect("model" in (reasonEv?.data ?? {})).toBe(false);
    });

    it("Workflow agent step and QUESTION FOR PARENT send no feedback and emit one cut event", { timeout: TIMEOUT }, async () => {
        {
            const { session, endpoint } = await createScriptedSession(() => (
                { content: BIG_300KB, finishReason: "stop", completionTokens: 70_000 }
            ), { parentSessionId: randomUUID(), workflowAgentChild: true });
            const liveEvents = [];
            const res = await session.runTurn("Run workflow step.", { turnIndex: 0, onEvent: (e) => liveEvents.push(e) });
            expect(res.type).toBe("completed");
            expect(res.content).toMatch(/transcript/i);
            expect(endpoint.requests.filter((r) => r.isSession)).toHaveLength(1);
            expect(liveEvents.filter((e) => e.eventType === "session.oversized_reply").map((e) => e.data.action)).toEqual(["cut"]);
        }
        {
            const { session, endpoint } = await createScriptedSession(() => (
                { content: `QUESTION FOR PARENT: ${BIG_300KB}`, finishReason: "stop", completionTokens: 80_000 }
            ), { parentSessionId: randomUUID() });
            const liveEvents = [];
            const res = await session.runTurn("Need parent input.", { turnIndex: 0, onEvent: (e) => liveEvents.push(e) });
            expect(res.type).toBe("completed");
            expect(res.content.startsWith("QUESTION FOR PARENT: ")).toBe(true);
            expect(res.content).toMatch(/transcript/i);
            expect(endpoint.requests.filter((r) => r.isSession)).toHaveLength(1);
            expect(liveEvents.filter((e) => e.eventType === "session.oversized_reply").map((e) => e.data.action)).toEqual(["cut"]);
        }
    });

    it("sub-agent plain completed reply gets feedback and preserves truncation marker through parent 600-char digest", { timeout: TIMEOUT }, async () => {
        {
            const { session, endpoint } = await createScriptedSession((_body, callIndex) => {
                if (callIndex === 1) return { content: BIG_300KB, finishReason: "stop", completionTokens: 80_000 };
                return { content: "Concise child result.", finishReason: "stop", completionTokens: 8 };
            }, { parentSessionId: randomUUID() });
            const liveEvents = [];
            const res = await session.runTurn("Compute child result.", { turnIndex: 0, onEvent: (e) => liveEvents.push(e) });
            expect(res.type).toBe("completed");
            expect(res.content).toBe("Concise child result.");
            expect(endpoint.requests.filter((r) => r.isSession)).toHaveLength(2);
            expect(liveEvents.filter((e) => e.eventType === "session.oversized_reply").map((e) => e.data.action)).toEqual(["asked_to_shorten"]);
        }
        const { session: childSession } = await createScriptedSession(() => (
            { content: BIG_300KB, finishReason: "stop", completionTokens: 80_000 }
        ), { parentSessionId: randomUUID() });
        const childResult = await childSession.runTurn("Exhaust retries.", { turnIndex: 0 });
        expect(childResult.content).toMatch(/\[Truncated:.*transcript\.\]$/);

        const parentMessages = [];
        const kv = new Map();
        const fakeCtx = {
            traceInfo() {}, traceWarn() {}, traceError() {},
            getValue: (k) => kv.get(k) ?? null, setValue: (k, v) => kv.set(k, v), clearValue: (k) => kv.delete(k),
            setCustomStatus() {}, utcNow: () => ({ effect: "now" }), newGuid: () => ({ effect: "guid" }),
            scheduleActivity: (name, args) => ({ effect: name, args }),
        };
        const runTurnGen = (gen) => {
            let s = gen.next();
            while (!s.done) {
                const eff = s.value;
                if (eff?.effect === "now") s = gen.next(1_750_000_000_000);
                else if (eff?.effect === "getWorkerSessionPolicy") s = gen.next({ policy: null, allowedAgents: [] });
                else s = gen.next(undefined);
            }
            return s.value;
        };
        const parentId = randomUUID(), childId = randomUUID();
        const childRt = runTurnGen(createRuntime(fakeCtx, { sessionId: childId, parentSessionId: parentId, config: {} }, { currentVersion: "1.0.91", latestVersion: "1.0.91" }));
        childRt.manager = {
            recordSessionEvent: () => ({ effect: "event" }), updateCmsState: () => ({ effect: "cms" }),
            sendToSession: (to, msg) => { parentMessages.push({ to, msg }); return { effect: "send" }; },
        };
        runTurnGen(handleTurnResult(childRt, childResult, "child prompt", undefined, undefined, false, undefined, undefined, undefined));
        expect(parentMessages).toHaveLength(1);
        const childBodySent = parentMessages[0].msg.split("\n").slice(1).join("\n");
        expect(childBodySent).toMatch(/\[Truncated:.*transcript\.\]$/);

        const parentRt = runTurnGen(createRuntime(fakeCtx, { sessionId: parentId, config: {} }, { currentVersion: "1.0.91", latestVersion: "1.0.91" }));
        parentRt.state.pendingChildDigest = {
            startedAtMs: 1_750_000_000_000,
            updates: [{ sessionId: childId, updateType: "completed", state: "idle", content: childBodySent }],
        };
        expect(buildPendingChildDigestSystemPrompt(parentRt)).toMatch(/\[Truncated:.*transcript\.\]/);
    });
});
