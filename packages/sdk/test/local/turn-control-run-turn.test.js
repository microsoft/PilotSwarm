/**
 * Session turn control, phase A4: the runTurnV4 activity path (design 4.7,
 * 4.8, 5.1, 5.2; Spec FR-009..FR-013, FR-021; plan P12, P15, P17, P21, P23).
 *
 * The activity runs with a fake session manager, model session and catalog;
 * the lifecycle cases use a real filesystem snapshot store. The catalog
 * procedures themselves are covered by turn-control-cms.test.js.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";
import { makeSessionLayout } from "../helpers/snapshot-conformance.js";
import { FilesystemSessionStore } from "../../src/session-store.ts";
import { readTurnCommitFile, readTurnSentinel, writeSnapshotMarker, writeTurnSentinel } from "../../src/snapshot-protocol.ts";
import { SESSION_STATE_MISSING_PREFIX } from "../../src/types.ts";
import { CARRIED_STEERS_WAKE_PROMPT } from "../../src/turn-control-contract.ts";
import { appendSystemContextBlock } from "../../src/prompt-system-context.ts";
import { createFakeWorkspaceProvider } from "../helpers/fake-workspace-provider.mjs";

const roots = [];
afterEach(() => {
    for (const root of roots.splice(0)) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
});

const control = (seq, kind, text = `${kind}-${seq}`) => ({ seq, kind, text, createdAt: new Date().toISOString() });

/** A fake turn-control catalog: records calls in order and plays back answers. */
function turnControlCatalog({ start = { stopped: false, controls: [] }, writeback = false, end = { stopped: false, late: [] }, endFailures = 0 } = {}) {
    const calls = [];
    let failuresLeft = endFailures;
    const extras = {
        setActiveTurnIndex: vi.fn(async (...args) => { calls.push(["setActiveTurnIndex", ...args]); }),
        turnStart: vi.fn(async (...args) => { calls.push(["turnStart", ...args]); return typeof start === "function" ? start() : start; }),
        completeTurnWriteback: vi.fn(async (input) => {
            calls.push(["completeTurnWriteback", input.turnIndex]);
            if (writeback instanceof Error) throw writeback;
            return writeback;
        }),
        turnEnd: vi.fn(async (...args) => {
            calls.push(["turnEnd", ...args]);
            if (failuresLeft > 0) { failuresLeft -= 1; throw new Error("database unavailable"); }
            return typeof end === "function" ? end(...args) : end;
        }),
    };
    return { calls, extras };
}

/**
 * A model session that has a send gate, like ManagedSession with turn control:
 * the run attaches its port to the binding, opens the gate after the initial
 * send and detaches when it ends.
 */
function steeringSession() {
    let gate = "pending";
    const sent = [];
    const port = {
        gate: () => gate,
        close: () => { gate = "closed"; },
        sendSteer: async (text, onConfirmed) => { sent.push(text); onConfirmed(`m-${sent.length}`); },
        failTurn: () => {},
    };
    return {
        sent,
        extras: {},
        open(binding) { binding.attach(port); gate = "open"; binding.gateOpened(); },
        close(binding) { gate = "closed"; binding.detach(); },
    };
}

function lifecycleDirs() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-tc-run-turn-"));
    roots.push(root);
    const sessionStateDir = path.join(root, "session-state");
    fs.mkdirSync(sessionStateDir, { recursive: true });
    return { sessionStateDir, store: new FilesystemSessionStore(path.join(root, "session-store"), sessionStateDir) };
}

describe("runTurnV4: turn control around the model run", () => {
    it("a turn without controls makes today's catalog calls and saves no cursor", async () => {
        const { sessionStateDir, store } = lifecycleDirs();
        const v4 = turnControlCatalog({ writeback: false });
        const sessionId = `tc-${randomUUID()}`;
        const h = makeRunTurnHarness({
            catalogExtras: v4.extras, sessionStore: store, sessionStateDir,
            turn: async () => { makeSessionLayout(sessionStateDir, sessionId); return { type: "completed", content: "ok" }; },
        });
        const result = await h.runTurn(sessionId, { turnIndex: 3, snapshot: { turnKey: "k3" } }, "runTurnV4");
        expect(result.type).toBe("completed");
        expect(v4.calls.map((c) => c[0])).toEqual(["turnStart", "completeTurnWriteback"]);
        expect(readTurnCommitFile(path.join(sessionStateDir, sessionId)).result.controlCursor).toBeUndefined();

        const v3 = turnControlCatalog({ writeback: false });
        const legacy = makeRunTurnHarness({ catalogExtras: v3.extras });
        await legacy.runTurn("legacy", { turnIndex: 3 }, "runTurnV3");
        expect(v3.calls.map((c) => c[0])).toEqual(["setActiveTurnIndex", "completeTurnWriteback"]);
        expect(v4.calls.length).toBe(v3.calls.length);
    });

    it("folds steers accepted before the turn started after the prompt, and ends from their position", async () => {
        const v4 = turnControlCatalog({ start: { stopped: false, controls: [control(31, "steer", "use the v2 API")] }, writeback: true });
        const h = makeRunTurnHarness({ catalogExtras: v4.extras });
        await h.runTurn("s", { turnIndex: 2 }, "runTurnV4");
        expect(h.session.runTurn.mock.calls[0][0]).toBe("go\n\nuse the v2 API");
        expect(v4.calls.at(-1)).toEqual(["turnEnd", "s", 2, 31, "other", []]);
        expect(h.recordedEvents.filter((e) => e.data?.content === "use the v2 API")).toEqual([]);
    });

    it("an open Stop at turn start ends the turn without a model run", async () => {
        const v4 = turnControlCatalog({
            start: { stopped: false, controls: [control(40, "steer"), control(41, "stop", "wrong way")] },
            end: { stopped: true, late: [] },
        });
        const h = makeRunTurnHarness({ catalogExtras: v4.extras });
        const result = await h.runTurn("s", { turnIndex: 5 }, "runTurnV4");
        expect(result).toMatchObject({ type: "stopped", reason: "wrong way" });
        expect(h.session.runTurn).not.toHaveBeenCalled();
        expect(v4.calls.map((c) => c[0])).toEqual(["turnStart", "turnEnd"]);
        expect(v4.calls.at(-1)).toEqual(["turnEnd", "s", 5, 0, "stopped", []]);
    });

    it("a recorded stopped outcome at turn start ends the turn without a model run", async () => {
        const v4 = turnControlCatalog({ start: { stopped: true, controls: [] }, end: { stopped: true, late: [] } });
        const h = makeRunTurnHarness({ catalogExtras: v4.extras });
        const result = await h.runTurn("s", { turnIndex: 5 }, "runTurnV4");
        expect(result.type).toBe("stopped");
        expect(h.session.runTurn).not.toHaveBeenCalled();
    });

    it("a stale turn start throws", async () => {
        const v4 = turnControlCatalog({ start: { stale: true } });
        const h = makeRunTurnHarness({ catalogExtras: v4.extras });
        await expect(h.runTurn("s", { turnIndex: 1 }, "runTurnV4")).rejects.toThrow(/stale/);
        expect(h.session.runTurn).not.toHaveBeenCalled();
    });

    it("maps turn end to the activity result: stopped wins, late steers ride along", async () => {
        const stopped = turnControlCatalog({ writeback: true, end: { stopped: true, late: [] } });
        const a = makeRunTurnHarness({ catalogExtras: stopped.extras, turn: async () => ({ type: "error", message: "model failed" }) });
        expect(await a.runTurn("s", { turnIndex: 1 }, "runTurnV4")).toMatchObject({ type: "stopped" });
        expect(stopped.calls.at(-1)).toEqual(["turnEnd", "s", 1, 0, "error", []]);

        const late = turnControlCatalog({ writeback: true, end: { stopped: false, late: [{ seq: 9, text: "late" }] } });
        const b = makeRunTurnHarness({ catalogExtras: late.extras });
        expect(await b.runTurn("s", { turnIndex: 1 }, "runTurnV4")).toMatchObject({ type: "completed", lateSteers: [{ seq: 9, text: "late" }] });
    });

    it("retries turn end in place, and fails the activity when it keeps failing", async () => {
        const once = turnControlCatalog({ writeback: true, endFailures: 1 });
        const a = makeRunTurnHarness({ catalogExtras: once.extras });
        expect((await a.runTurn("s", { turnIndex: 1 }, "runTurnV4")).type).toBe("completed");
        expect(once.calls.filter((c) => c[0] === "turnEnd").length).toBe(2);

        const always = turnControlCatalog({ writeback: true, endFailures: 5 });
        const b = makeRunTurnHarness({ catalogExtras: always.extras });
        await expect(b.runTurn("s", { turnIndex: 1 }, "runTurnV4")).rejects.toThrow(/database unavailable/);
        expect(always.calls.filter((c) => c[0] === "turnEnd").length).toBe(3);
    });

    it("a failed end-of-turn write still runs turn end (P15)", async () => {
        const v4 = turnControlCatalog({ writeback: new Error("write lost") });
        const h = makeRunTurnHarness({ catalogExtras: v4.extras });
        await h.runTurn("s", { turnIndex: 1 }, "runTurnV4");
        expect(v4.calls.filter((c) => c[0] === "turnEnd").length).toBe(1);
    }, 15_000);

    it("a live steer moves the cursor, which the save carries and turn end uses", async () => {
        const { sessionStateDir, store } = lifecycleDirs();
        const v4 = turnControlCatalog({ writeback: true });
        const s = steeringSession();
        const sessionId = `tc-${randomUUID()}`;
        const h = makeRunTurnHarness({
            catalogExtras: v4.extras, sessionExtras: s.extras, sessionStore: store, sessionStateDir,
            turn: async (opts) => {
                makeSessionLayout(sessionStateDir, sessionId);
                s.open(opts.turnControl);
                await opts.turnControl.enqueue([control(31, "steer", "use the v2 API")]);
                s.close(opts.turnControl);
                return { type: "completed", content: "ok" };
            },
        });
        await h.runTurn(sessionId, { turnIndex: 4, snapshot: { turnKey: "k4" } }, "runTurnV4");
        expect(s.sent).toEqual(["use the v2 API"]);
        expect(readTurnCommitFile(path.join(sessionStateDir, sessionId)).result.controlCursor).toEqual({ turn: 4, cursor: 31 });
        expect(v4.calls.at(-1)).toEqual(["turnEnd", sessionId, 4, 31, "other", []]);
        expect(h.recordedEvents.filter((e) => e.eventType === "session.steer_confirmed")).toEqual([
            { eventType: "session.steer_confirmed", data: { seq: 31, turn: 4, messageId: "m-1" } },
        ]);
    });

    it("after a crash between the save and turn end, the retry reuses the saved result and cursor without a model run", async () => {
        const { sessionStateDir, store } = lifecycleDirs();
        const v4 = turnControlCatalog({ writeback: true, endFailures: 3 });
        const s = steeringSession();
        const sessionId = `tc-${randomUUID()}`;
        const h = makeRunTurnHarness({
            catalogExtras: v4.extras, sessionExtras: s.extras, sessionStore: store, sessionStateDir,
            turn: async (opts) => {
                makeSessionLayout(sessionStateDir, sessionId);
                s.open(opts.turnControl);
                await opts.turnControl.enqueue([control(31, "steer")]);
                s.close(opts.turnControl);
                return { type: "completed", content: "saved answer" };
            },
        });
        const input = { turnIndex: 4, snapshot: { turnKey: "k4" } };
        await expect(h.runTurn(sessionId, input, "runTurnV4")).rejects.toThrow(/database unavailable/);
        const result = await h.runTurn(sessionId, input, "runTurnV4");
        expect(result).toMatchObject({ type: "completed", content: "saved answer" });
        expect(h.session.runTurn).toHaveBeenCalledTimes(1);
        expect(v4.calls.at(-1)).toEqual(["turnEnd", sessionId, 4, 31, "other", []]);
        expect(v4.calls.filter((c) => c[0] === "turnStart").length).toBe(1);
    });

    it("a stopped turn ends as stopped, whatever its cursor", async () => {
        const v4 = turnControlCatalog({ writeback: true, end: { stopped: true, late: [] } });
        const s = steeringSession();
        const h = makeRunTurnHarness({
            catalogExtras: v4.extras, sessionExtras: s.extras,
            turn: async (opts) => {
                s.open(opts.turnControl);
                await opts.turnControl.enqueue([control(31, "steer")]);
                s.close(opts.turnControl);
                return { type: "stopped", reason: "Stopped by user" };
            },
        });
        // Storeless (D4): the live cursor is 31, but a stopped turn ends with
        // every steer not delivered, decided by turn end from the result kind.
        const result = await h.runTurn("s", { turnIndex: 4 }, "runTurnV4");
        expect(result.type).toBe("stopped");
        expect(v4.calls.at(-1)).toEqual(["turnEnd", "s", 4, 31, "stopped", []]);
    });
});

describe("runTurnV4: an in-attempt recovery re-run keeps every folded steer", () => {
    const lost = { type: "error", message: "Request session.send failed with message: Session not found: s" };
    const corrupted = {
        type: "error",
        message: "400 An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'. The following tool_call_ids did not have response messages: call_a",
    };
    const twoRuns = (first, onFirst) => {
        let calls = 0;
        return async (opts) => {
            calls += 1;
            if (calls === 1) {
                await onFirst?.(opts);
                return first;
            }
            return { type: "completed", content: "recovered" };
        };
    };

    it("a lost live session after turn start: the re-run holds the carried and turn-start steers, and turn end labels them from that prompt", async () => {
        const v4 = turnControlCatalog({ start: { stopped: false, controls: [control(31, "steer", "use the v2 API")] }, writeback: true });
        const h = makeRunTurnHarness({ catalogExtras: v4.extras, turn: twoRuns(lost) });
        const result = await h.runTurn("s", {
            turnIndex: 6, prompt: CARRIED_STEERS_WAKE_PROMPT, carriedSteers: [{ seq: 5, text: "carried guidance" }],
        }, "runTurnV4");
        expect(h.session.runTurn).toHaveBeenCalledTimes(2);
        const [first, rerun] = h.session.runTurn.mock.calls.map((c) => c[0]);
        expect(first).toBe("carried guidance\n\nuse the v2 API");
        expect(rerun).toContain("runtime recovered this session");
        expect(rerun).toContain("carried guidance\n\nuse the v2 API");
        expect(rerun).not.toContain(CARRIED_STEERS_WAKE_PROMPT);
        expect(result).toMatchObject({ type: "completed", carriedSteersConsumed: true });
        expect(v4.calls.at(-1)).toEqual(["turnEnd", "s", 6, 31, "other", [5]]);
    });

    it("a corrupted transcript: the re-run holds the turn-start steer; a steer confirmed only in the lost conversation is carried", async () => {
        const v4 = turnControlCatalog({ start: { stopped: false, controls: [control(31, "steer", "use the v2 API")] }, writeback: true });
        const s = steeringSession();
        const h = makeRunTurnHarness({
            catalogExtras: v4.extras, sessionExtras: s.extras,
            turn: twoRuns(corrupted, async (opts) => {
                s.open(opts.turnControl);
                await opts.turnControl.enqueue([control(40, "steer", "live guidance")]);
                s.close(opts.turnControl);
            }),
        });
        const result = await h.runTurn("s", { turnIndex: 7, prompt: "check the tree" }, "runTurnV4");
        expect(s.sent).toEqual(["live guidance"]);
        const rerun = h.session.runTurn.mock.calls[1][0];
        expect(rerun).toContain("live Copilot transcript became inconsistent");
        expect(rerun).toContain("check the tree\n\nuse the v2 API");
        expect(rerun).not.toContain("live guidance");
        expect(result.type).toBe("completed");
        // Cursor 31: the folded steer is delivered by the re-run; 40 is above it, so turn end carries it.
        expect(v4.calls.at(-1)).toEqual(["turnEnd", "s", 7, 31, "other", []]);
    });

    it("a legacy (V3) recovery re-run is unchanged: the original prompt only", async () => {
        const v3 = turnControlCatalog({ writeback: true });
        const h = makeRunTurnHarness({ catalogExtras: v3.extras, turn: twoRuns(lost) });
        await h.runTurn("s", { turnIndex: 2, prompt: "plain prompt", carriedSteers: [{ seq: 5, text: "x" }] }, "runTurnV3");
        const rerun = h.session.runTurn.mock.calls[1][0];
        expect(rerun).toContain("runtime recovered this session");
        expect(rerun).toContain("plain prompt");
        expect(rerun).not.toContain("x\n\nplain prompt");
    });

    it("turn-start steers go before a trailing system-context block, which stays last", async () => {
        const v4 = turnControlCatalog({ start: { stopped: false, controls: [control(31, "steer", "use the v2 API")] }, writeback: true });
        const h = makeRunTurnHarness({ catalogExtras: v4.extras });
        await h.runTurn("s", { turnIndex: 2, prompt: appendSystemContextBlock("go", "turn note") }, "runTurnV4");
        expect(h.session.runTurn.mock.calls[0][0]).toBe(appendSystemContextBlock("go\n\nuse the v2 API", "turn note"));
    });
});

describe("runTurnV4: carried steers (P12, P17, D6)", () => {
    const carriedSteers = [{ seq: 5, text: "carried guidance" }];

    it("replaces the carried-steers wake prompt, records nothing new, closes them at turn end and reports consumption", async () => {
        const v4 = turnControlCatalog({ writeback: false });
        const h = makeRunTurnHarness({ catalogExtras: v4.extras });
        const result = await h.runTurn("s", { turnIndex: 6, prompt: CARRIED_STEERS_WAKE_PROMPT, carriedSteers }, "runTurnV4");
        expect(h.session.runTurn.mock.calls[0][0]).toBe("carried guidance");
        expect(h.recordedEvents.filter((e) => e.eventType === "user.message" || e.eventType === "system.message")).toEqual([]);
        expect(v4.calls.at(-1)).toEqual(["turnEnd", "s", 6, 0, "other", [5]]);
        expect(result.carriedSteersConsumed).toBe(true);
    });

    it("folds carried steers in front of a new prompt", async () => {
        const v4 = turnControlCatalog({ writeback: false });
        const h = makeRunTurnHarness({ catalogExtras: v4.extras });
        await h.runTurn("s", { turnIndex: 6, prompt: "the user's answer", carriedSteers }, "runTurnV4");
        expect(h.session.runTurn.mock.calls[0][0]).toBe("carried guidance\n\nthe user's answer");
    });

    it("a returned error keeps them: no consumption", async () => {
        const v4 = turnControlCatalog({ writeback: false });
        const h = makeRunTurnHarness({ catalogExtras: v4.extras, turn: async () => ({ type: "error", message: "boom" }) });
        const result = await h.runTurn("s", { turnIndex: 6, carriedSteers }, "runTurnV4");
        expect(result.carriedSteersConsumed).toBeUndefined();
        expect(v4.calls.at(-1)).toEqual(["turnEnd", "s", 6, 0, "error", [5]]);
    });

    it("a thrown model run keeps them: the activity throws", async () => {
        const v4 = turnControlCatalog({ writeback: false });
        const h = makeRunTurnHarness({ catalogExtras: v4.extras, turn: async () => { throw new Error("socket closed"); } });
        await expect(h.runTurn("s", { turnIndex: 6, carriedSteers }, "runTurnV4")).rejects.toThrow(/socket closed/);
        expect(v4.calls.some((c) => c[0] === "turnEnd")).toBe(false);
    });

    it("a budget wait keeps them: the gate returns before turn start", async () => {
        const v4 = turnControlCatalog();
        const checkTurn = vi.fn(async () => ({
            verdict: "paused", providerName: "p", modelQualified: null, exempt: false,
            pause: { kind: "limit", provider: "p" }, rules: [],
        }));
        const h = makeRunTurnHarness({ catalogExtras: { ...v4.extras, providers: { checkTurn } } });
        const result = await h.runTurn("s", { turnIndex: 6, carriedSteers }, "runTurnV4");
        expect(checkTurn).toHaveBeenCalled();
        expect(result).toMatchObject({ type: "wait", budget: true });
        expect(result.carriedSteersConsumed).toBeUndefined();
        expect(v4.calls).toEqual([]);
        expect(h.session.runTurn).not.toHaveBeenCalled();
    });

    it("a provider-admission error keeps them: the error returns before turn start", async () => {
        const v4 = turnControlCatalog();
        const checkTurn = vi.fn(async () => { throw new Error("connection reset"); });
        const h = makeRunTurnHarness({ catalogExtras: { ...v4.extras, providers: { checkTurn } } });
        const result = await h.runTurn("s", { turnIndex: 6, carriedSteers }, "runTurnV4");
        expect(result).toMatchObject({ type: "error" });
        expect(result.message).toMatch(/Provider admission could not verify this turn/);
        expect(result.carriedSteersConsumed).toBeUndefined();
        expect(v4.calls).toEqual([]);
        expect(h.session.runTurn).not.toHaveBeenCalled();
    });

    it("a failed turn start keeps them: the activity throws, no model run, no turn end", async () => {
        const v4 = turnControlCatalog({ start: () => { throw new Error("turn start failed"); } });
        const h = makeRunTurnHarness({ catalogExtras: v4.extras });
        await expect(h.runTurn("s", { turnIndex: 6, carriedSteers }, "runTurnV4")).rejects.toThrow(/turn start failed/);
        expect(v4.calls.map((c) => c[0])).toEqual(["turnStart"]);
        expect(h.session.runTurn).not.toHaveBeenCalled();
    });

    it("a stale start keeps them", async () => {
        const v4 = turnControlCatalog({ start: { stale: true } });
        const h = makeRunTurnHarness({ catalogExtras: v4.extras });
        await expect(h.runTurn("s", { turnIndex: 6, carriedSteers }, "runTurnV4")).rejects.toThrow(/stale/);
    });

    it("a Stop at turn start takes them as stopped (D6)", async () => {
        const v4 = turnControlCatalog({ start: { stopped: false, controls: [control(9, "stop")] }, end: { stopped: true, late: [] } });
        const h = makeRunTurnHarness({ catalogExtras: v4.extras });
        const result = await h.runTurn("s", { turnIndex: 6, carriedSteers }, "runTurnV4");
        expect(result).toMatchObject({ type: "stopped", carriedSteersConsumed: true });
        expect(v4.calls.at(-1)).toEqual(["turnEnd", "s", 6, 0, "stopped", [5]]);
    });

    it("an error turned stopped by an open Stop closes them as stopped and consumes them", async () => {
        let call = 0;
        const v4 = turnControlCatalog({ writeback: true, end: () => ({ stopped: (call += 1) >= 1, late: [] }) });
        const h = makeRunTurnHarness({ catalogExtras: v4.extras, turn: async () => ({ type: "error", message: "boom" }) });
        const result = await h.runTurn("s", { turnIndex: 6, carriedSteers }, "runTurnV4");
        expect(result).toMatchObject({ type: "stopped", carriedSteersConsumed: true });
        expect(v4.calls.filter((c) => c[0] === "turnEnd").map((c) => c[4])).toEqual(["error", "stopped"]);
    });

    it("the already-saved path consumes them", async () => {
        const { sessionStateDir, store } = lifecycleDirs();
        const v4 = turnControlCatalog({ writeback: false, endFailures: 3 });
        const sessionId = `tc-${randomUUID()}`;
        const h = makeRunTurnHarness({
            catalogExtras: v4.extras, sessionStore: store, sessionStateDir,
            turn: async () => { makeSessionLayout(sessionStateDir, sessionId); return { type: "completed", content: "ok" }; },
        });
        const input = { turnIndex: 6, snapshot: { turnKey: "k6" }, carriedSteers };
        await expect(h.runTurn(sessionId, input, "runTurnV4")).rejects.toThrow();
        const result = await h.runTurn(sessionId, input, "runTurnV4");
        expect(result.carriedSteersConsumed).toBe(true);
        expect(v4.calls.at(-1)).toEqual(["turnEnd", sessionId, 6, 0, "other", [5]]);
    });
});

describe("runTurnV4: the turn's prompt is recorded by turn start (migration 0083)", () => {
    const recorded = (h) => h.recordedEvents.filter((e) => e.eventType === "user.message" || e.eventType === "system.message").map((e) => e.eventType);
    const records = (v4) => v4.calls.find((c) => c[0] === "turnStart")[3].map((r) => [r.eventType, r.data.content, r.data.clientMessageIds]);
    const input = { turnIndex: 4, prompt: "check the build", clientMessageIds: ["x1"], config: { turnSystemPrompt: "turn note" } };

    it("the first attempt passes the system message and the prompt to turn start and writes neither itself", async () => {
        const v4 = turnControlCatalog({ writeback: false });
        const h = makeRunTurnHarness({ catalogExtras: v4.extras });
        await h.runTurn("s", input, "runTurnV4");
        expect(records(v4)).toEqual([
            ["system.message", expect.stringContaining("turn note"), undefined],
            ["user.message", "check the build", ["x1"]],
        ]);
        expect(recorded(h)).toEqual([]);
    });

    it("a retry passes a prompt with ids again (turn start records it only once), and nothing without ids", async () => {
        const withIds = turnControlCatalog({ writeback: false });
        await makeRunTurnHarness({ catalogExtras: withIds.extras }).runTurn("s", { ...input, retryCount: 1 }, "runTurnV4");
        expect(records(withIds)).toEqual([["user.message", "check the build", ["x1"]]]);

        const withoutIds = turnControlCatalog({ writeback: false });
        await makeRunTurnHarness({ catalogExtras: withoutIds.extras }).runTurn("s", { ...input, clientMessageIds: undefined, retryCount: 1 }, "runTurnV4");
        expect(records(withoutIds)).toEqual([]);
    });

    it("runTurnV3 keeps writing the records itself, as before", async () => {
        const v3 = turnControlCatalog({ writeback: false });
        const h = makeRunTurnHarness({ catalogExtras: v3.extras });
        await h.runTurn("s", input, "runTurnV3");
        expect(recorded(h)).toEqual(["system.message", "user.message"]);
        expect(v3.calls.some((c) => c[0] === "turnStart")).toBe(false);
    });
});

describe("runTurnV4: queued messages replaced by delivered converted steers", () => {
    it("ride on the result from turn end: a normal end, an end that maps to stopped, and the already-saved path", async () => {
        const normal = turnControlCatalog({ writeback: true, end: { stopped: false, late: [], replaced: ["x1"] } });
        expect(await makeRunTurnHarness({ catalogExtras: normal.extras }).runTurn("s", { turnIndex: 1 }, "runTurnV4"))
            .toMatchObject({ type: "completed", replacedClientMessageIds: ["x1"] });

        const none = turnControlCatalog({ writeback: true, end: { stopped: false, late: [], replaced: [] } });
        expect(await makeRunTurnHarness({ catalogExtras: none.extras }).runTurn("s", { turnIndex: 1 }, "runTurnV4"))
            .not.toHaveProperty("replacedClientMessageIds");

        const { sessionStateDir, store } = lifecycleDirs();
        const saved = turnControlCatalog({ writeback: true, endFailures: 3, end: { stopped: false, late: [], replaced: ["x2"] } });
        const sessionId = `tc-${randomUUID()}`;
        const h = makeRunTurnHarness({
            catalogExtras: saved.extras, sessionStore: store, sessionStateDir,
            turn: async () => { makeSessionLayout(sessionStateDir, sessionId); return { type: "completed", content: "saved answer" }; },
        });
        const retryInput = { turnIndex: 4, snapshot: { turnKey: "k4" } };
        await expect(h.runTurn(sessionId, retryInput, "runTurnV4")).rejects.toThrow(/database unavailable/);
        expect(await h.runTurn(sessionId, retryInput, "runTurnV4")).toMatchObject({ content: "saved answer", replacedClientMessageIds: ["x2"] });
        expect(h.session.runTurn).toHaveBeenCalledTimes(1);
    });

    it("a give-up state write returns the replaced ids of the latest started turn", async () => {
        const turnReplaced = vi.fn(async () => ["x3"]);
        const h = makeRunTurnHarness({ catalogExtras: { turnReplaced } });
        const write = h.handlers.updateCmsState;
        const ctx = { traceInfo() {} };
        expect(await write(ctx, { sessionId: "s", state: "error", lastError: "gave up", closeControls: true })).toEqual({ replacedClientMessageIds: ["x3"] });
        expect(turnReplaced).toHaveBeenCalledWith("s");
        expect(await write(ctx, { sessionId: "s", state: "idle" })).toBeUndefined();
        expect(turnReplaced).toHaveBeenCalledTimes(1);
    });
});

describe("the turn after a stopped turn that left no committed snapshot", () => {
    /**
     * The local state an unsaved (stopped) turn leaves: its session dir with
     * the in-progress sentinel still set (`sentinel`: its turn key and
     * whether that turn started on a fresh, never-saved conversation), the
     * marker `marker`, and nothing in the store. getOrCreate behaves like the
     * real one: a turn > 0 without resumable state is missing state.
     */
    function afterStoppedTurn({ local = true, marker = null, sentinel = { turnKey: "stopped-turn-key", freshChain: true } } = {}) {
        const { sessionStateDir, store } = lifecycleDirs();
        const sessionId = `stopped-${randomUUID()}`;
        const dir = path.join(sessionStateDir, sessionId);
        if (local) {
            makeSessionLayout(sessionStateDir, sessionId);
            writeTurnSentinel(dir, sentinel.turnKey, { freshChain: sentinel.freshChain });
            if (marker) writeSnapshotMarker(dir, marker);
        }
        const opened = [];
        const h = makeRunTurnHarness({
            sessionStore: store, sessionStateDir,
            turn: async () => { makeSessionLayout(sessionStateDir, sessionId); return { type: "completed", content: "ok" }; },
        });
        h.sessionManager.getOrCreate.mockImplementation(async (_id, _config, opts) => {
            opened.push(opts);
            if (opts.turnIndex > 0 && !opts.epochStart) {
                throw new Error(`${SESSION_STATE_MISSING_PREFIX} turn ${opts.turnIndex} expected resumable Copilot session state for ${sessionId}, but none was found in memory, on disk, or in the session store.`);
            }
            return h.session;
        });
        const lossy = () => h.recordedEvents.filter((e) => e.eventType === "session.lossy_handoff");
        const restartText = () => h.recordedEvents.filter((e) => e.eventType === "system.message" && /worker restart/.test(String(e.data?.content)));
        const run = (turnIndex) => h.runTurn(sessionId, { turnIndex, prompt: "next prompt", snapshot: { turnKey: `k${turnIndex}` } });
        const stopNextTurn = () => t.h.session.runTurn.mockImplementationOnce(async () => {
            makeSessionLayout(sessionStateDir, sessionId);
            return { type: "stopped", reason: "stop" };
        });
        const t = { h, dir, opened, lossy, restartText, run, stopNextTurn };
        return t;
    }

    it("never saved a turn: a fresh conversation, quietly, and the chain stays fresh", async () => {
        const t = afterStoppedTurn();
        expect((await t.run(1)).type).toBe("completed");
        expect(t.opened).toEqual([expect.objectContaining({ turnIndex: 1, epochStart: true })]);
        expect(t.lossy()).toEqual([]);
        expect(t.restartText()).toEqual([]);
        expect(t.h.session.runTurn.mock.calls[0][0]).toBe("next prompt");
    });

    it("the turn's sentinel records a fresh chain only after a fresh, lossless preamble", async () => {
        const { sessionStateDir, store } = lifecycleDirs();
        const sessionId = `sentinel-${randomUUID()}`;
        const dir = path.join(sessionStateDir, sessionId);
        let seen = [];
        const h = makeRunTurnHarness({
            sessionStore: store, sessionStateDir,
            turn: async () => { seen.push(readTurnSentinel(dir)); makeSessionLayout(sessionStateDir, sessionId); return { type: "stopped", reason: "stop" }; },
        });
        await h.runTurn(sessionId, { turnIndex: 0, snapshot: { turnKey: "k0" } });
        await h.runTurn(sessionId, { turnIndex: 1, snapshot: { turnKey: "k1" } });
        expect(seen.map((x) => [x.turnKey, x.freshChain === true])).toEqual([["k0", true], ["k1", true]]);
        expect(readTurnSentinel(dir)).toMatchObject({ turnKey: "k1", freshChain: true });
        expect(h.recordedEvents.filter((e) => e.eventType === "session.lossy_handoff")).toEqual([]);
    });

    it("a lossy replay's conversation is no fresh chain: when it is stopped, the next turn replays lossily again", async () => {
        const t = afterStoppedTurn({ local: false });
        t.stopNextTurn();
        await t.run(2);
        expect(t.lossy()).toHaveLength(1);
        expect(readTurnSentinel(t.dir)).toMatchObject({ turnKey: "k2" });
        expect(readTurnSentinel(t.dir).freshChain).toBeUndefined();
        await t.run(3);
        expect(t.lossy()).toHaveLength(2);
        expect(t.opened.map((o) => [o.turnIndex, o.epochStart === true])).toEqual([[2, false], [0, false], [3, false], [0, false]]);
    });

    const lossyCases = [
        ["the dir saved a turn before (marker v2), and the store lost it", { marker: { version: 2, turnKey: "k1", contentHash: "h" } }],
        ["another worker, and the stopped turn's record is missing", { local: false }],
        ["an earlier attempt of this same turn left the sentinel", { sentinel: { turnKey: "k2", freshChain: true } }],
        ["the conversation was not created fresh (a legacy or warm dir)", { sentinel: { turnKey: "stopped-turn-key", freshChain: false } }],
    ];
    for (const [name, local] of lossyCases) {
        it(`${name}: still the lossy replay`, async () => {
            const t = afterStoppedTurn(local);
            expect((await t.run(2)).type).toBe("completed");
            expect(t.opened.map((o) => [o.turnIndex, o.epochStart === true])).toEqual([[2, false], [0, false]]);
            expect(t.lossy()).toHaveLength(1);
            expect(t.restartText()).toHaveLength(1);
            expect(t.h.session.runTurn.mock.calls[0][0]).toMatch(/^\[SYSTEM: The runtime is replaying this turn/);
        });
    }
});

describe("issue 329 (review S11): the turn after a first turn that lost its runtime or was stopped, on another worker", () => {
    /**
     * Workers with their own session-state dirs share one snapshot store and one CMS event log, as on a real fleet.
     * getOrCreate behaves like the real one: a turn > 0 resumes a local dir, and without one it is missing state.
     */
    function fleet() {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-s11-"));
        roots.push(root);
        const sessionId = `s11-${randomUUID()}`;
        const events = [];
        const catalogExtras = {
            recordEvents: vi.fn(async (_id, recorded) => {
                for (const event of recorded) events.push({ seq: events.length + 1, ...event });
            }),
            getSessionEventsBefore: vi.fn(async (_id, beforeSeq, limit, types) => events
                .filter((e) => e.seq < beforeSeq && (!types || types.includes(e.eventType)))
                .sort((a, b) => b.seq - a.seq)
                .slice(0, limit ?? 1000)),
        };
        const worker = (name) => {
            const sessionStateDir = path.join(root, name);
            fs.mkdirSync(sessionStateDir, { recursive: true });
            const store = new FilesystemSessionStore(path.join(root, "session-store"), sessionStateDir);
            const opened = [];
            let lockLost = false;
            const h = makeRunTurnHarness({
                sessionStore: store, sessionStateDir, catalogExtras,
                cancelled: () => lockLost,
                turn: async () => { makeSessionLayout(sessionStateDir, sessionId); return { type: "completed", content: "ok" }; },
            });
            h.sessionManager.getOrCreate.mockImplementation(async (_id, _config, opts) => {
                opened.push(opts);
                if (opts.turnIndex > 0 && !opts.epochStart && !fs.existsSync(path.join(sessionStateDir, sessionId, "workspace.yaml"))) {
                    throw new Error(`${SESSION_STATE_MISSING_PREFIX} turn ${opts.turnIndex} expected resumable Copilot session state for ${sessionId}, but none was found in memory, on disk, or in the session store.`);
                }
                return h.session;
            });
            const run = (turnIndex) => h.runTurn(sessionId, { turnIndex, prompt: "next prompt", snapshot: { turnKey: `k${turnIndex}` } });
            const loseRuntimeNextTurn = () => h.session.runTurn.mockImplementationOnce(async () => {
                makeSessionLayout(sessionStateDir, sessionId);
                return { type: "error", message: "Connection is closed.", transportLoss: true };
            });
            const stopNextTurn = () => h.session.runTurn.mockImplementationOnce(async () => {
                makeSessionLayout(sessionStateDir, sessionId);
                return { type: "stopped", reason: "stop" };
            });
            // The attempt's activity lock is lost during the run: it returns cancelled, and duroxide runs it again.
            const cutNextTurn = () => h.session.runTurn.mockImplementationOnce(async () => {
                makeSessionLayout(sessionStateDir, sessionId);
                lockLost = true;
                return { type: "completed", content: "ok" };
            });
            return { h, opened, run, loseRuntimeNextTurn, stopNextTurn, cutNextTurn, store };
        };
        const of = (type) => events.filter((e) => e.eventType === type);
        const emptyStore = () => fs.rmSync(path.join(root, "session-store"), { recursive: true, force: true });
        // The read of the turns' unpublished records fails from now on (other event reads still answer).
        const failRecordReads = () => {
            catalogExtras.getSessionEventsBefore.mockImplementation(async (_id, beforeSeq, limit, types) => {
                if (types?.includes("session.snapshot_unpublished")) throw new Error("CMS unavailable");
                return events.filter((e) => e.seq < beforeSeq && (!types || types.includes(e.eventType)))
                    .sort((a, b) => b.seq - a.seq).slice(0, limit ?? 1000);
            });
        };
        return { sessionId, worker, of, emptyStore, failRecordReads };
    }

    it("another worker starts the retry as a fresh conversation, quietly, and saves it", async () => {
        const f = fleet();
        const a = f.worker("a");
        a.loseRuntimeNextTurn();
        expect((await a.run(0)).type).toBe("error");
        expect(f.of("session.snapshot_unpublished").map((e) => e.data)).toEqual([expect.objectContaining({
            reason: "transport_loss", turnIndex: 0, baseVersion: 0, freshChain: true, transcriptEpoch: 0,
        })]);

        const b = f.worker("b");
        expect((await b.run(1)).snapshotVersion).toBe(1);
        expect(b.opened).toEqual([expect.objectContaining({ turnIndex: 1, epochStart: true })]);
        expect(f.of("session.lossy_handoff")).toEqual([]);
        expect(f.of("system.message").filter((e) => /worker restart/.test(String(e.data?.content)))).toEqual([]);
        expect(b.h.session.runTurn.mock.calls[0][0]).toBe("next prompt");
    });

    it("a lost retry on a fresh conversation keeps the chain fresh for the next worker", async () => {
        const f = fleet();
        const a = f.worker("a");
        a.loseRuntimeNextTurn();
        await a.run(0);
        const b = f.worker("b");
        b.loseRuntimeNextTurn();
        expect((await b.run(1)).type).toBe("error");
        const c = f.worker("c");
        expect((await c.run(2)).snapshotVersion).toBe(1);
        expect(c.opened).toEqual([expect.objectContaining({ turnIndex: 2, epochStart: true })]);
        expect(f.of("session.lossy_handoff")).toEqual([]);
    });

    it("a first turn stopped on one worker: the next turn, on another, starts a fresh conversation, quietly, and saves it", async () => {
        const f = fleet();
        const a = f.worker("a");
        a.stopNextTurn();
        expect((await a.run(0)).type).toBe("stopped");
        expect(f.of("session.snapshot_unpublished").map((e) => e.data)).toEqual([expect.objectContaining({
            reason: "stopped", turnIndex: 0, baseVersion: 0, freshChain: true, transcriptEpoch: 0,
        })]);

        const b = f.worker("b");
        expect((await b.run(1)).snapshotVersion).toBe(1);
        expect(b.opened).toEqual([expect.objectContaining({ turnIndex: 1, epochStart: true })]);
        expect(f.of("session.lossy_handoff")).toEqual([]);
        expect(f.of("system.message").filter((e) => /worker restart/.test(String(e.data?.content)))).toEqual([]);
        expect(b.h.session.runTurn.mock.calls[0][0]).toBe("next prompt");
    });

    // Review TH-2 (#382): only the preceding turn's own record is the witness. A cut attempt's record can land after its
    // retry's, and an earlier attempt of this turn says nothing about the turn before it.
    const freshAgain = async (f, next, turnIndex) => {
        expect((await next.run(turnIndex)).snapshotVersion).toBe(1);
        expect(next.opened).toEqual([expect.objectContaining({ turnIndex, epochStart: true })]);
        expect(f.of("session.lossy_handoff")).toEqual([]);
        expect(f.of("system.message").filter((e) => /worker restart/.test(String(e.data?.content)))).toEqual([]);
    };

    it("a cut attempt of the first turn, recorded after its retry lost the runtime, does not hide that retry's record", async () => {
        const f = fleet();
        const b = f.worker("b");
        b.loseRuntimeNextTurn();
        expect((await b.run(0)).type).toBe("error");
        const a = f.worker("a");
        a.cutNextTurn();
        expect((await a.run(0)).type).toBe("cancelled");
        expect(f.of("session.snapshot_unpublished").map((e) => e.data.reason)).toEqual(["transport_loss", "cancelled"]);
        await freshAgain(f, f.worker("c"), 1);
    });

    it("an earlier attempt of the same turn, cut or with its runtime lost, does not hide the first turn's record", async () => {
        for (const lose of ["cutNextTurn", "loseRuntimeNextTurn"]) {
            const f = fleet();
            const a = f.worker("a");
            a.loseRuntimeNextTurn();
            await a.run(0);
            const b = f.worker("b");
            b[lose]();
            expect((await b.run(1)).type).toBe(lose === "cutNextTurn" ? "cancelled" : "error");
            expect(f.of("session.snapshot_unpublished").map((e) => [e.data.turnIndex, e.data.turnKey])).toEqual([[0, "k0"], [1, "k1"]]);
            await freshAgain(f, f.worker("c"), 1);
        }
    });

    // Negative controls: an empty store at turn N+1 that no unsaved predecessor explains is a lost snapshot.
    const lossCases = [
        ["the first turn saved, and the store lost it", async (f) => {
            expect((await f.worker("a").run(0)).snapshotVersion).toBe(1);
            f.emptyStore();
            return 1;
        }],
        ["the record names an older turn: the retry saved, and the store lost it", async (f) => {
            const a = f.worker("a");
            a.loseRuntimeNextTurn();
            await a.run(0);
            expect((await f.worker("b").run(1)).snapshotVersion).toBe(1);
            f.emptyStore();
            return 2;
        }],
        ["the record comes from an older worker (no freshChain)", async (f) => {
            const a = f.worker("a");
            a.loseRuntimeNextTurn();
            await a.run(0);
            for (const e of f.of("session.snapshot_unpublished")) delete e.data.freshChain;
            return 1;
        }],
        ["a stopped first turn's record comes from an older worker (no freshChain)", async (f) => {
            const a = f.worker("a");
            a.stopNextTurn();
            await a.run(0);
            for (const e of f.of("session.snapshot_unpublished")) delete e.data.freshChain;
            return 1;
        }],
    ];
    for (const [name, setup] of lossCases) {
        it(`${name}: still the lossy replay`, async () => {
            const f = fleet();
            const turnIndex = await setup(f);
            const next = f.worker("next");
            expect((await next.run(turnIndex)).type).toBe("completed");
            expect(next.opened.map((o) => [o.turnIndex, o.epochStart === true])).toEqual([[turnIndex, false], [0, false]]);
            expect(f.of("session.lossy_handoff")).toHaveLength(1);
            expect(f.of("system.message").filter((e) => /worker restart/.test(String(e.data?.content)))).toHaveLength(1);
        });
    }

    it("a stopped first turn, and the read of its record fails: no proof, so still the lossy replay", async () => {
        const f = fleet();
        const a = f.worker("a");
        a.stopNextTurn();
        await a.run(0);
        expect(f.of("session.snapshot_unpublished")).toHaveLength(1);
        f.failRecordReads();
        const next = f.worker("next");
        expect((await next.run(1)).type).toBe("completed");
        expect(next.opened.map((o) => [o.turnIndex, o.epochStart === true])).toEqual([[1, false], [0, false]]);
        expect(f.of("session.lossy_handoff")).toHaveLength(1);
        expect(f.of("system.message").filter((e) => /worker restart/.test(String(e.data?.content)))).toHaveLength(1);
        expect(next.h.traces.info).toContainEqual(expect.stringContaining("reading the unpublished-turn records failed: CMS unavailable"));
    });
});

describe("auto-titling ignores runtime notices", () => {
    it("a session whose only user text is a [SYSTEM: ...] notice gets no title from it", async () => {
        const h = makeRunTurnHarness({
            catalogExtras: {
                getSession: vi.fn(async (sessionId) => ({ sessionId, title: "Original" })),
                getSessionEvents: vi.fn(async () => [
                    { eventType: "user.message", data: { content: "[SYSTEM: The runtime is replaying this turn after a worker restart.]" } },
                ]),
            },
        });
        expect(await h.handlers.summarizeSession({ traceInfo() {} }, { sessionId: "titled" })).toBe("");
        expect(h.catalog.updateSession).not.toHaveBeenCalled();
    });
});

describe("runTurnV3 is unchanged", () => {
    it("never calls turn start or turn end, and ignores carried steers", async () => {
        const v3 = turnControlCatalog({ writeback: true });
        const h = makeRunTurnHarness({ catalogExtras: v3.extras });
        const result = await h.runTurn("s", { turnIndex: 2, carriedSteers: [{ seq: 5, text: "x" }] }, "runTurnV3");
        expect(v3.calls.map((c) => c[0])).toEqual(["setActiveTurnIndex", "completeTurnWriteback"]);
        expect(h.session.runTurn.mock.calls[0][0]).toBe("go");
        expect(h.session.runTurn.mock.calls[0][1].turnControl).toBeUndefined();
        expect(result.carriedSteersConsumed).toBeUndefined();
    });
});

describe("runTurnV4: workspace sessions report the attach on every result", () => {
    function workspaceHarness(v4, turn, { refuse = false } = {}) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-tc-ws-"));
        roots.push(root);
        fs.mkdirSync(path.join(root, "repo"), { recursive: true });
        const provider = createFakeWorkspaceProvider({ roots: [{ name: "a", path: root }] });
        if (refuse) provider.script({ type: "fail", code: "WORKSPACE_IN_USE", message: "held elsewhere" });
        return makeRunTurnHarness({
            catalogExtras: v4.extras,
            workspaceProvider: provider,
            managerExtras: { holdWorkspaceFolders: vi.fn(), noteWorkspaceAttached: vi.fn() },
            ...(turn ? { turn } : {}),
        });
    }
    const workspaceInput = (extra = {}) => ({ turnIndex: 3, workspaceRevision: 1, config: { workspace: { schema: 1, root: "a", folder: "repo" } }, ...extra });

    it("a Stop applied at turn start", async () => {
        const v4 = turnControlCatalog({ start: { stopped: false, controls: [control(9, "stop")] }, end: { stopped: true, late: [] } });
        const h = workspaceHarness(v4);
        const result = await h.runTurn("s", workspaceInput(), "runTurnV4");
        expect(result).toMatchObject({ type: "stopped", workspaceAttached: true });
        expect(h.session.runTurn).not.toHaveBeenCalled();
    });

    it("a carried-steers-only turn", async () => {
        const v4 = turnControlCatalog({ writeback: false });
        const h = workspaceHarness(v4);
        const result = await h.runTurn("s", workspaceInput({ prompt: CARRIED_STEERS_WAKE_PROMPT, carriedSteers: [{ seq: 5, text: "carried" }] }), "runTurnV4");
        expect(result).toMatchObject({ type: "completed", workspaceAttached: true, carriedSteersConsumed: true });
    });

    it("a workspace wait keeps carried steers: no turn start, no consumption", async () => {
        const v4 = turnControlCatalog();
        const h = workspaceHarness(v4, undefined, { refuse: true });
        const result = await h.runTurn("s", workspaceInput({ prompt: CARRIED_STEERS_WAKE_PROMPT, carriedSteers: [{ seq: 5, text: "carried" }] }), "runTurnV4");
        expect(result).toMatchObject({ type: "wait", gate: "workspace" });
        expect(result.carriedSteersConsumed).toBeUndefined();
        expect(v4.calls).toEqual([]);
        expect(h.session.runTurn).not.toHaveBeenCalled();
    });

    it("a turn the workspace gate refuses never starts: no turn start, no turn end", async () => {
        const v4 = turnControlCatalog();
        const h = workspaceHarness(v4, undefined, { refuse: true });
        const result = await h.runTurn("s", workspaceInput(), "runTurnV4");
        expect(result).toMatchObject({ type: "wait", gate: "workspace" });
        expect(v4.calls).toEqual([]);
        expect(h.session.runTurn).not.toHaveBeenCalled();
    });

    it("a turn that ends stopped", async () => {
        const v4 = turnControlCatalog({ writeback: true, end: { stopped: true, late: [] } });
        const h = workspaceHarness(v4, async () => ({ type: "completed", content: "done" }));
        const result = await h.runTurn("s", workspaceInput(), "runTurnV4");
        expect(result).toMatchObject({ type: "stopped", workspaceAttached: true });
    });
});

describe("runTurnV4: a turn whose activity lock is lost (review SF-5, #382)", () => {
    const carriedSteers = [{ seq: 5, text: "carried guidance" }];

    /** Two workers' session-state dirs over one shared filesystem snapshot store. */
    function twoWorkers() {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-tc-lost-lock-"));
        roots.push(root);
        const storeDir = path.join(root, "session-store");
        const dirA = path.join(root, "worker-a");
        const dirB = path.join(root, "worker-b");
        fs.mkdirSync(dirA, { recursive: true });
        fs.mkdirSync(dirB, { recursive: true });
        return {
            storeDir, dirA, dirB,
            storeA: new FilesystemSessionStore(storeDir, dirA),
            storeB: new FilesystemSessionStore(storeDir, dirB),
        };
    }

    /** A turn body that writes into the session's dir, as the CLI does. */
    function appendEvent(dir, sessionId, line) {
        if (!fs.existsSync(path.join(dir, sessionId, "workspace.yaml"))) makeSessionLayout(dir, sessionId);
        fs.appendFileSync(path.join(dir, sessionId, "events.jsonl"), `${JSON.stringify({ m: line })}\n`);
    }

    it("the cut attempt commits nothing and its retry on another worker runs the turn from the last commit", { timeout: 15_000 }, async () => {
        const { dirA, dirB, storeA, storeB } = twoWorkers();
        const sessionId = `tc-${randomUUID()}`;
        let lockLostA = false;
        let aborted;
        const abortedOnce = new Promise((resolve) => { aborted = resolve; });
        let releaseB;
        const gateB = new Promise((resolve) => { releaseB = resolve; });
        let bReachedBody;
        const bStarted = new Promise((resolve) => { bReachedBody = resolve; });
        const markTurnCut = vi.fn();
        const vA = turnControlCatalog({ writeback: false });
        const vB = turnControlCatalog({ writeback: false });
        const turn2 = { turnIndex: 2, prompt: "the original prompt", snapshot: { turnKey: "k2" }, carriedSteers };

        const hB = makeRunTurnHarness({
            catalogExtras: vB.extras, sessionStore: storeB, sessionStateDir: dirB,
            turn: async () => {
                bReachedBody();
                await gateB;
                appendEvent(dirB, sessionId, "b-turn2");
                return { type: "completed", content: "turn 2 on worker B" };
            },
        });
        let bRun;
        let aRuns = 0;
        const hA = makeRunTurnHarness({
            catalogExtras: vA.extras, sessionStore: storeA, sessionStateDir: dirA,
            cancelled: () => lockLostA,
            sessionExtras: { abort: vi.fn(() => aborted()) },
            managerExtras: { currentGeneration: () => 7, markTurnCut, clearTurnCut: vi.fn() },
            turn: async () => {
                aRuns += 1;
                if (aRuns === 1) {
                    appendEvent(dirA, sessionId, "a-turn1");
                    return { type: "completed", content: "turn 1" };
                }
                // Turn 2: the lock is lost mid-run, duroxide hands the turn to worker B, and the run here returns only
                // when the cancellation poll aborts it.
                appendEvent(dirA, sessionId, "a-partial");
                lockLostA = true;
                bRun = hB.runTurn(sessionId, turn2, "runTurnV4");
                await bStarted;
                await abortedOnce;
                return { type: "completed", content: "aborted run" };
            },
        });

        expect((await hA.runTurn(sessionId, { turnIndex: 1, snapshot: { turnKey: "k1" } }, "runTurnV4")).type).toBe("completed");
        expect((await storeA.probeSnapshot(sessionId)).version).toBe(1);

        const cut = await hA.runTurn(sessionId, turn2, "runTurnV4");
        expect(cut.type).toBe("cancelled");
        expect((await storeA.probeSnapshot(sessionId)).version).toBe(1);
        expect(readTurnSentinel(path.join(dirA, sessionId))).not.toBeNull();
        expect(markTurnCut).toHaveBeenCalledWith(sessionId, 7);
        expect(hA.recordedEvents).toContainEqual(expect.objectContaining({
            eventType: "session.snapshot_unpublished",
            data: expect.objectContaining({ reason: "cancelled", modelMemoryCommitted: false }),
        }));
        expect(vA.calls.some((c) => c[0] === "turnEnd")).toBe(false);
        expect(cut.carriedSteersConsumed).toBeUndefined();

        releaseB();
        const retried = await bRun;
        expect(retried.type).toBe("completed");
        expect(retried.snapshotVersion).toBe(2);
        expect(hB.session.runTurn).toHaveBeenCalledTimes(1);
        // The retry runs the original prompt with its carried steer (and the rehydration notice, since B hydrated).
        const retriedPrompt = hB.session.runTurn.mock.calls[0][0];
        expect(retriedPrompt.startsWith("carried guidance\n\n")).toBe(true);
        expect(retriedPrompt.endsWith("the original prompt")).toBe(true);
        expect((await storeB.probeSnapshot(sessionId)).version).toBe(2);
        const events = fs.readFileSync(path.join(dirB, sessionId, "events.jsonl"), "utf8");
        expect(events).toContain("a-turn1");
        expect(events).toContain("b-turn2");
        expect(events).not.toContain("a-partial");
        expect(vB.calls.at(-1)).toEqual(["turnEnd", sessionId, 2, 0, "other", [5]]);
        expect(retried.carriedSteersConsumed).toBe(true);
    });

    it("a lock lost before the send starts no run and commits nothing (review SF-3)", async () => {
        const { dirA, storeA } = twoWorkers();
        const sessionId = `tc-${randomUUID()}`;
        let lockLost = false;
        const markTurnCut = vi.fn();
        const v4 = turnControlCatalog({ writeback: false });
        const h = makeRunTurnHarness({
            catalogExtras: v4.extras, sessionStore: storeA, sessionStateDir: dirA,
            cancelled: () => lockLost,
            managerExtras: { currentGeneration: () => 7, markTurnCut, clearTurnCut: vi.fn() },
            turn: async () => { appendEvent(dirA, sessionId, "ran"); return { type: "completed", content: "ok" }; },
        });
        await h.runTurn(sessionId, { turnIndex: 1, snapshot: { turnKey: "k1" } }, "runTurnV4");
        lockLost = true;
        const result = await h.runTurn(sessionId, { turnIndex: 2, snapshot: { turnKey: "k2" }, carriedSteers }, "runTurnV4");
        expect(result.type).toBe("cancelled");
        expect(result.carriedSteersConsumed).toBeUndefined();
        expect(h.session.runTurn).toHaveBeenCalledTimes(1);
        expect((await storeA.probeSnapshot(sessionId)).version).toBe(1);
        expect(markTurnCut).toHaveBeenCalledWith(sessionId, 7);
        expect(h.recordedEvents).toContainEqual(expect.objectContaining({
            eventType: "session.snapshot_unpublished",
            data: expect.objectContaining({ reason: "cancelled" }),
        }));
    });

    it("an older build's cancelled commit that won the CAS leaves the turn unpublished, uncredited and its carried steers kept (review SF-2)", async () => {
        const { dirA, storeA, storeDir, dirB } = twoWorkers();
        const oldBuild = new FilesystemSessionStore(storeDir, dirB);
        const sessionId = `tc-${randomUUID()}`;
        let starts = 0;
        const v4 = turnControlCatalog({
            start: () => (++starts === 2 ? { stopped: false, controls: [control(31, "steer")] } : { stopped: false, controls: [] }),
            writeback: true,
        });
        const h = makeRunTurnHarness({
            catalogExtras: v4.extras, sessionStore: storeA, sessionStateDir: dirA,
            turn: async () => {
                if (starts === 2) {
                    // An older worker build ran a cancelled attempt of this turn and committed it under the turn's key.
                    await oldBuild.hydrateSnapshot(sessionId);
                    appendEvent(dirB, sessionId, "old-build-cancelled-attempt");
                    fs.writeFileSync(path.join(dirB, sessionId, ".ps-turn-commit.json"), JSON.stringify({ turnKey: "k2", result: { type: "cancelled" } }));
                    await oldBuild.commitSnapshot(sessionId, { baseVersion: 1, turnKey: "k2" });
                }
                appendEvent(dirA, sessionId, `turn-${starts}`);
                return { type: "completed", content: "ok" };
            },
        });
        await h.runTurn(sessionId, { turnIndex: 1, snapshot: { turnKey: "k1" } }, "runTurnV4");
        const result = await h.runTurn(sessionId, { turnIndex: 2, snapshot: { turnKey: "k2" }, carriedSteers }, "runTurnV4");
        expect(result.type).toBe("completed");
        expect(result.snapshotVersion).toBe(2);
        expect(result.carriedSteersConsumed).toBeUndefined();
        expect(v4.calls.at(-1)).toEqual(["turnEnd", sessionId, 2, 0, "other", []]);
        expect(h.recordedEvents).toContainEqual(expect.objectContaining({
            eventType: "session.snapshot_unpublished",
            data: expect.objectContaining({ reason: "foreign_cancelled_winner", modelMemoryCommitted: false }),
        }));
    });

    it("a cancellation latched after the commit published marks nothing (review SF-1)", { timeout: 15_000 }, async () => {
        const { dirA, storeA } = twoWorkers();
        const sessionId = `tc-${randomUUID()}`;
        let lockLost = false;
        let aborted;
        const abortedOnce = new Promise((resolve) => { aborted = resolve; });
        const markTurnCut = vi.fn();
        const clearTurnCut = vi.fn();
        const v4 = turnControlCatalog({
            writeback: true,
            // The lock is lost after the snapshot commit, while the turn end runs: the poll latches the cancellation.
            end: async () => { lockLost = true; await abortedOnce; return { stopped: false, late: [] }; },
        });
        const h = makeRunTurnHarness({
            catalogExtras: v4.extras, sessionStore: storeA, sessionStateDir: dirA,
            cancelled: () => lockLost,
            sessionExtras: { abort: vi.fn(() => aborted()) },
            managerExtras: { currentGeneration: () => 7, markTurnCut, clearTurnCut },
            turn: async () => { appendEvent(dirA, sessionId, "turn-1"); return { type: "completed", content: "ok" }; },
        });
        const result = await h.runTurn(sessionId, { turnIndex: 1, snapshot: { turnKey: "k1" } }, "runTurnV4");
        expect(result.type).toBe("completed");
        expect((await storeA.probeSnapshot(sessionId)).version).toBe(1);
        expect(h.session.abort).toHaveBeenCalled();
        expect(markTurnCut).not.toHaveBeenCalled();
        expect(clearTurnCut).toHaveBeenCalledTimes(2);
    });

    it("a retry here whose store read fails leaves the cut mark in place (review MF-2)", async () => {
        const { dirA, storeA } = twoWorkers();
        const sessionId = `tc-${randomUUID()}`;
        let probeFails = false;
        const store = Object.create(storeA);
        store.probeSnapshot = (...args) => (probeFails ? Promise.reject(new Error("store unavailable")) : storeA.probeSnapshot(...args));
        const clearTurnCut = vi.fn();
        const h = makeRunTurnHarness({
            catalogExtras: turnControlCatalog({ writeback: false }).extras, sessionStore: store, sessionStateDir: dirA,
            managerExtras: { currentGeneration: () => 7, markTurnCut: vi.fn(), clearTurnCut },
            turn: async () => { appendEvent(dirA, sessionId, "ran"); return { type: "completed", content: "ok" }; },
        });
        await h.runTurn(sessionId, { turnIndex: 1, snapshot: { turnKey: "k1" } }, "runTurnV4");
        clearTurnCut.mockClear();
        probeFails = true;
        await expect(h.runTurn(sessionId, { turnIndex: 2, snapshot: { turnKey: "k2" } }, "runTurnV4")).rejects.toThrow("store unavailable");
        expect(clearTurnCut).not.toHaveBeenCalled();
        expect(h.session.runTurn).toHaveBeenCalledTimes(1);
        probeFails = false;
        expect((await h.runTurn(sessionId, { turnIndex: 2, snapshot: { turnKey: "k2" } }, "runTurnV4")).type).toBe("completed");
        expect(clearTurnCut).toHaveBeenCalled();
    });

    // Review TH-7 (#382): each exit reads the cancellation now, not the poll's last sample (taken every 2 s).
    const lostLockHarness = (turn) => {
        const { dirA, storeA } = twoWorkers();
        const sessionId = `tc-${randomUUID()}`;
        const state = { lockLost: false };
        const markTurnCut = vi.fn();
        const h = makeRunTurnHarness({
            catalogExtras: turnControlCatalog({ writeback: false }).extras, sessionStore: storeA, sessionStateDir: dirA,
            cancelled: () => state.lockLost,
            managerExtras: { currentGeneration: () => 7, markTurnCut, clearTurnCut: vi.fn() },
            turn: (opts) => turn(opts, { dirA, sessionId, state }),
        });
        return { h, storeA, sessionId, state, markTurnCut };
    };

    it("a lock lost while the reply is written commits nothing and returns cancelled (review TH-7)", async () => {
        let runs = 0;
        const t = lostLockHarness(async (opts, { dirA, sessionId }) => {
            runs += 1;
            appendEvent(dirA, sessionId, `turn-${runs}`);
            if (runs === 2) opts.onEvent({ eventType: "assistant.message", data: { content: "ok" } });
            return { type: "completed", content: "ok" };
        });
        // The lock is lost after the run returned, while the activity writes its reply, before the poll samples it again.
        t.h.catalog.recordEvents.mockImplementation(async (_id, events) => {
            t.h.recordedEvents.push(...events);
            if (events.some((e) => e.eventType === "assistant.message")) {
                await new Promise((resolve) => setTimeout(resolve, 50));
                t.state.lockLost = true;
            }
        });
        expect((await t.h.runTurn(t.sessionId, { turnIndex: 1, snapshot: { turnKey: "k1" } }, "runTurnV4")).type).toBe("completed");
        const result = await t.h.runTurn(t.sessionId, { turnIndex: 2, snapshot: { turnKey: "k2" } }, "runTurnV4");
        expect(result.type).toBe("cancelled");
        expect((await t.storeA.probeSnapshot(t.sessionId)).version).toBe(1);
        expect(t.markTurnCut).toHaveBeenCalledWith(t.sessionId, 7);
        expect(t.h.recordedEvents).toContainEqual(expect.objectContaining({
            eventType: "session.snapshot_unpublished",
            data: expect.objectContaining({ reason: "cancelled" }),
        }));
    });

    const fatalRecoveries = [
        ["a lost session", (id) => `Session not found: ${id}`, true],
        ["an inconsistent transcript", () => "assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'", false],
    ];
    for (const [name, message, recordsFailure] of fatalRecoveries) {
        it(`a lock lost while ${name}'s recovery fails records no failure and returns cancelled (review TH-7)`, async () => {
            for (const cut of [true, false]) {
                const t = lostLockHarness(async (_opts, { dirA, sessionId }) => {
                    appendEvent(dirA, sessionId, "ran");
                    return { type: "error", message: message(sessionId) };
                });
                let opened = 0;
                t.h.sessionManager.getOrCreate.mockImplementation(async () => {
                    opened += 1;
                    if (opened === 1) return t.h.session;
                    // The recovery cannot reopen the session, and the lock is lost meanwhile.
                    t.state.lockLost = cut;
                    throw new Error(`${SESSION_STATE_MISSING_PREFIX} gone`);
                });
                const result = await t.h.runTurn(t.sessionId, { turnIndex: 1, snapshot: { turnKey: "k1" } }, "runTurnV4");
                expect(opened).toBe(2);
                expect(result.type).toBe(cut ? "cancelled" : "error");
                const failed = t.h.catalog.updateSession.mock.calls.filter(([, patch]) => patch?.state === "failed");
                expect(failed).toHaveLength(!cut && recordsFailure ? 1 : 0);
            }
        });
    }

    it("a body that throws after its runtime is lost, with its lock lost, marks the cut and drops the warm session (review TH-7)", async () => {
        const t = lostLockHarness(async (_opts, { dirA, sessionId, state }) => {
            appendEvent(dirA, sessionId, "ran");
            state.lockLost = true;
            throw new Error("Connection is closed.");
        });
        await expect(t.h.runTurn(t.sessionId, { turnIndex: 1, snapshot: { turnKey: "k1" } }, "runTurnV4")).rejects.toThrow(/Connection is closed/);
        expect(t.markTurnCut).toHaveBeenCalledWith(t.sessionId, 7);
        expect(t.h.sessionManager.invalidateWarmSession).toHaveBeenCalled();
        expect((await t.storeA.probeSnapshot(t.sessionId)).exists).toBe(false);
    });
});

describe("runTurnV4: attempt-scoped writeback fence (issue #386)", () => {
    it("passes the same non-empty attemptId to turnStart and completeTurnWriteback, and a distinct attemptId on retry at the same turn index", async () => {
        const seenStarts = [];
        const seenWritebacks = [];
        const mkExtras = () => ({
            turnStart: vi.fn(async (...args) => { seenStarts.push(args); return { stopped: false, controls: [] }; }),
            completeTurnWriteback: vi.fn(async (input) => { seenWritebacks.push(input); return false; }),
            turnEnd: vi.fn(async () => ({ stopped: false, late: [] })),
        });

        await makeRunTurnHarness({ catalogExtras: mkExtras() }).runTurn("s", { turnIndex: 5 }, "runTurnV4");
        await makeRunTurnHarness({ catalogExtras: mkExtras() }).runTurn("s", { turnIndex: 5 }, "runTurnV4");

        expect(seenStarts).toHaveLength(2);
        expect(seenWritebacks).toHaveLength(2);
        const attemptA = seenStarts[0][4];
        const attemptB = seenStarts[1][4];
        expect(typeof attemptA).toBe("string");
        expect(attemptA.length).toBeGreaterThan(0);
        expect(typeof attemptB).toBe("string");
        expect(attemptB.length).toBeGreaterThan(0);
        expect(attemptA).not.toBe(attemptB);
        expect(seenWritebacks[0].attemptId).toBe(attemptA);
        expect(seenWritebacks[1].attemptId).toBe(attemptB);
    });

    it("keeps the same attemptId across in-attempt turnStart retries and omits attemptId on runTurnV3", async () => {
        const startAttempts = [];
        let failOnce = true;
        const v4Extras = {
            turnStart: vi.fn(async (...args) => {
                startAttempts.push(args[4]);
                if (failOnce) {
                    failOnce = false;
                    throw Object.assign(new Error("transient db error"), { code: "08006" });
                }
                return { stopped: false, controls: [] };
            }),
            completeTurnWriteback: vi.fn(async () => false),
            turnEnd: vi.fn(async () => ({ stopped: false, late: [] })),
        };
        await makeRunTurnHarness({ catalogExtras: v4Extras }).runTurn("s", { turnIndex: 3 }, "runTurnV4");
        expect(startAttempts).toHaveLength(2);
        expect(typeof startAttempts[0]).toBe("string");
        expect(startAttempts[0]).toBe(startAttempts[1]);
        expect(v4Extras.completeTurnWriteback.mock.calls[0][0].attemptId).toBe(startAttempts[0]);

        const v3Writebacks = [];
        const v3Extras = {
            setActiveTurnIndex: vi.fn(async () => {}),
            completeTurnWriteback: vi.fn(async (input) => { v3Writebacks.push(input); return false; }),
        };
        await makeRunTurnHarness({ catalogExtras: v3Extras }).runTurn("legacy", { turnIndex: 3 }, "runTurnV3");
        expect(v3Writebacks).toHaveLength(1);
        expect(v3Writebacks[0].attemptId).toBeUndefined();
    });
});
