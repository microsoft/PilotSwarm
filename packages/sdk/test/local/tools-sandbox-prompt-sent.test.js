/**
 * An error of a turn says whether the model got the prompt. If not (`notRun`), the orchestration keeps what came with the
 * prompt for the next attempt: held prompts, their images and the notes about the folder. The real turn activity runs with
 * a fake session.
 */
// TLA+: docs/formal/session-consistency/TurnConsistency.tla Ack
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ToolsSandboxProviderError } from "../../src/index.ts";
import { ManagedSession } from "../../src/managed-session.ts";
import { SessionLockAcquireTimeoutError } from "../../src/session-manager.ts";
import { FilesystemSessionStore } from "../../src/session-store.ts";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";

const noAnswer = () => new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "no answer" });
const damaged = { type: "error", message: "400 An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'. The following tool_call_ids did not have response messages: call_a" };
const lost = { type: "error", message: "Request session.send failed with message: Session not found: s" };

describe("the turn activity says whether the model got the prompt", () => {
    it("the session does not open: the model did not get it", async () => {
        const h = makeRunTurnHarness({ managerExtras: { getOrCreate: vi.fn(async () => { throw noAnswer(); }) } });
        expect(await h.runTurn()).toMatchObject({ type: "error", message: "no answer", retryable: true, notRun: true });
    });

    it("the lock of the session is not free: the model did not get it", async () => {
        const h = makeRunTurnHarness({ managerExtras: { withRunTurnLock: vi.fn(async () => { throw new SessionLockAcquireTimeoutError("s", "runTurn", 1); }) } });
        expect(await h.runTurn()).toMatchObject({ type: "error", notRun: true });
    });

    it("the session says that it did not send it", async () => {
        const h = makeRunTurnHarness({ turn: async () => ({ type: "error", message: "before", notRun: true }) });
        expect(await h.runTurn()).toMatchObject({ type: "error", notRun: true });
    });

    it.each([[3, true], [2, undefined], [null, undefined]])("the session does not open, and the last turn that ran in the store is %s: this turn ran before: %s", async (activeTurnIndex, ranBefore) => {
        const h = makeRunTurnHarness({ catalogExtras: { getSession: vi.fn(async () => ({ sessionId: "s", activeTurnIndex })) }, managerExtras: { getOrCreate: vi.fn(async () => { throw noAnswer(); }) } });
        const result = await h.runTurn("s", { turnIndex: 3 });
        expect([result.type, result.notRun, result.ranBefore]).toEqual(["error", true, ranBefore]);
    });

    it("the model ran and failed", async () => {
        const h = makeRunTurnHarness({ turn: async () => ({ type: "error", message: "boom" }) });
        expect((await h.runTurn()).notRun).toBeUndefined();
    });

    it.each([["a lost conversation", lost], ["a damaged transcript", damaged]])("after %s, the second run in the same attempt gets the same text again: the held prompt and the note of the folder", async (_what, first) => {
        const prompts = [], runs = [first, { type: "completed", content: "ok", events: [] }];
        const h = makeRunTurnHarness({ sessionExtras: { runTurn: vi.fn(async (prompt) => { prompts.push(prompt); return runs.shift(); }) } });
        const result = await h.runTurn("s", { prompt: "And now?", stashedPrompts: ["Deploy the site."], workspaceNotice: "The working folder changed." });
        expect(result).toMatchObject({ type: "completed", content: "ok" });
        expect(prompts).toHaveLength(2);
        expect(prompts[1].endsWith(prompts[0])).toBe(true);
        for (const text of ["Deploy the site.", "And now?", "The working folder changed."]) expect(prompts[0].split(text)).toHaveLength(2);
    });

    it.each([["breaks its connection", "Connection is closed.", { transportLoss: true }], ["is lost, too", lost.message, {}]])("the conversation is damaged, and the one of the second run %s: no conversation has the prompt, or the note about a restarted sandbox", async (_what, message, more) => {
        const runs = [damaged, { type: "error", message, ...more }];
        const sandboxRestartNoteSaved = vi.fn(async () => {});
        const h = makeRunTurnHarness({ turn: async () => runs.shift(), managerExtras: { sandboxRestartNoteSaved } });
        const result = await h.runTurn();
        expect([runs.length, result.type, result.conversationLost, sandboxRestartNoteSaved.mock.calls.length]).toEqual([0, "error", true, 0]);
    });

    it.each([["is there after the turn", { type: "completed", content: "ok", events: [] }, 1], ["lost its connection", { type: "error", message: "Connection is closed.", transportLoss: true }, 0]])(
        "without a store for conversations, the note about a restarted sandbox counts as read only if the conversation %s", async (_what, result, times) => {
            const sandboxRestartNoteSaved = vi.fn(async () => {});
            await makeRunTurnHarness({ turn: async () => result, managerExtras: { sandboxRestartNoteSaved } }).runTurn();
            expect(sandboxRestartNoteSaved).toHaveBeenCalledTimes(times);
        });

    it.each([["is damaged, too", damaged, false], ["only fails", { type: "error", message: "boom" }, true]])("the conversation is damaged, and the one of the second run %s: a lost one is not saved", async (_what, second, saved) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-prompt-sent-"));
        try {
            const sessionStateDir = path.join(root, "state"), runs = [damaged, second];
            const store = new FilesystemSessionStore(path.join(root, "store"), sessionStateDir);
            fs.mkdirSync(path.join(sessionStateDir, "s"), { recursive: true });
            const h = makeRunTurnHarness({ sessionStore: store, sessionStateDir, turn: async () => {
                fs.writeFileSync(path.join(sessionStateDir, "s", "workspace.yaml"), "id: s\n");
                fs.writeFileSync(path.join(sessionStateDir, "s", "events.jsonl"), "{}\n");
                return runs.shift();
            } });
            const result = await h.runTurn("s", { snapshot: { turnKey: "turn-1" } });
            expect([runs.length, result.type, result.conversationLost]).toEqual([0, "error", saved ? undefined : true]);
            expect(Boolean((await store.probeSnapshot("s"))?.version)).toBe(saved);
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });

    /** Runs one turn. Says in which order the conversation was saved and the rows were marked, and with which words. */
    async function toldAfter(result, { saves = true, sandboxed = true, store = true, row = { lifetimeId: "life-1" } } = {}) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-told-"));
        try {
            const sessionStateDir = path.join(root, "state"), order = [];
            fs.mkdirSync(path.join(sessionStateDir, "s"), { recursive: true });
            const sessionStore = new FilesystemSessionStore(path.join(root, "store"), sessionStateDir);
            const commit = sessionStore.commitSnapshot.bind(sessionStore);
            sessionStore.commitSnapshot = async (...args) => { if (order.at(-1) !== "save") order.push("save"); if (!saves) throw new Error("the disk is full"); return await commit(...args); };
            await makeRunTurnHarness({
                ...(store ? { sessionStore, sessionStateDir } : {}), sessionExtras: { hasToolsSandbox: () => sandboxed },
                catalogExtras: { getSession: vi.fn(async () => ({ sessionId: "s", ...row })), markToolsSandboxCallsTold: vi.fn(async (...args) => { order.push(args.join(" ")); return 1; }) },
                turn: async () => {
                    fs.writeFileSync(path.join(sessionStateDir, "s", "workspace.yaml"), "id: s\n");
                    fs.writeFileSync(path.join(sessionStateDir, "s", "events.jsonl"), "{}\n");
                    return result;
                },
            }).runTurn("s", { turnIndex: 3, transcriptEpoch: 1, turnName: "1.3-b", snapshot: { turnKey: "turn-1" } }).catch(() => {});
            return order;
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
    const WELL = { type: "completed", content: "ok", events: [] }, TOLD = "s life-1 1.3-b 1.3";

    it.each([
        ["ended well", WELL, true], ["waits for a timer", { type: "wait", seconds: 60, reason: "later", events: [] }, true],
        ["failed", { type: "error", message: "boom" }, false], ["never sent its prompt", { type: "error", message: "before", notRun: true }, false],
        ["was stopped", { type: "stopped", reason: "enough" }, false], ["lost its conversation", { type: "error", message: "Connection is closed.", transportLoss: true }, false],
    ])("the rows of the sandbox commands are not needed any more only when the turn %s", async (_what, result, told) => {
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla ModelEnds
        expect((await toldAfter(result)).filter((step) => step !== "save")).toEqual(told ? [TOLD] : []);
    });

    it("they are still needed when nothing proves that the conversation is saved, when nobody knows the lifetime of the session, or on the Worker", async () => {
        expect(await toldAfter(WELL)).toEqual(["save", TOLD]);
        expect(await toldAfter(WELL, { saves: false })).toEqual(["save"]);
        expect(await toldAfter(WELL, { store: false })).toEqual([]);
        expect(await toldAfter(WELL, { row: {} })).toEqual(["save"]);
        expect(await toldAfter(WELL, { sandboxed: false })).toEqual(["save"]);
    });

    it("a Stop says whether it came before the model got the prompt", async () => {
        const extras = { managerExtras: { sandboxRestartNoteSaved: vi.fn(async () => {}) }, sessionExtras: { closeWorkflowTools: vi.fn(), endSandboxCommandsOfTurn: vi.fn(async () => {}) } };
        const store = (stopped, activeTurnIndex) => ({ getSession: vi.fn(async () => ({ sessionId: "s", activeTurnIndex })), turnStart: vi.fn(async () => ({ controls: [], stopped })),
            completeTurnWriteback: vi.fn(async () => true), turnEnd: vi.fn(async () => ({ stopped, late: [], replaced: [] })) });
        const said = async (h) => { const { type, notRun, ranBefore } = await h.runTurn("s", { turnIndex: 3 }, "runTurnV4"); return [type, notRun, ranBefore]; };
        expect(await said(makeRunTurnHarness({ ...extras, catalogExtras: store(true, 2) }))).toEqual(["stopped", true, undefined]);
        expect(await said(makeRunTurnHarness({ ...extras, catalogExtras: store(true, 3) }))).toEqual(["stopped", true, true]);
        expect(await said(makeRunTurnHarness({ ...extras, catalogExtras: store(false, 2), turn: async () => ({ type: "stopped", reason: "enough" }) }))).toEqual(["stopped", undefined, undefined]);
    });

    it.each([["while the turn waits for the sandbox", false, true], ["after the prompt was sent", true, undefined]])("the real session: a Stop %s", async (_when, sent, notRun) => {
        const listeners = new Set();
        let waits = false;
        const copilotSession = {
            on: (type, handler) => {
                const entry = typeof type === "function" ? [null, type] : [type, handler];
                listeners.add(entry);
                return () => listeners.delete(entry);
            },
            registerTools() {}, abort: vi.fn(async () => {}), send: vi.fn(async () => "message"),
        };
        const managed = new ManagedSession("stopped-session", copilotSession, { toolsSandboxManaged: { catalog: {}, reconcileBeforeTurn: async (_signal, giveUp) => {
            waits = true;
            if (!sent) await expect.poll(giveUp, { timeout: 5_000 }).toBe(true);
            return { blocked: false, resolved: [], runningCalls: [] };
        } } });
        const turn = managed.runTurn("Deploy the site.", { turnIndex: 1 });
        await expect.poll(() => (sent ? copilotSession.send.mock.calls.length === 1 : waits), { timeout: 10_000 }).toBe(true);
        managed.requestStop("enough");
        for (const [type, handler] of [...listeners]) if (type === null || type === "session.idle") handler({ type: "session.idle", data: {} });
        const result = await turn;
        expect([result.type, result.reason, result.notRun, copilotSession.send.mock.calls.length]).toEqual(["stopped", "enough", notRun, sent ? 1 : 0]);
    });

    it("a Stop before the model runs says nothing about the note that an earlier, lost conversation got", async () => {
        const sandboxRestartNoteSaved = vi.fn(async () => {});
        const h = makeRunTurnHarness({ managerExtras: { sandboxRestartNoteSaved }, sessionExtras: { closeWorkflowTools: vi.fn(), endSandboxCommandsOfTurn: vi.fn(async () => {}) }, catalogExtras: {
            turnStart: vi.fn(async () => ({ controls: [], stopped: true })), completeTurnWriteback: vi.fn(async () => true), turnEnd: vi.fn(async () => ({ stopped: true, late: [], replaced: [] })),
        } });
        const result = await h.runTurn("s", { turnIndex: 1 }, "runTurnV4");
        expect([result.type, h.session.runTurn.mock.calls.length, sandboxRestartNoteSaved.mock.calls.length]).toEqual(["stopped", 0, 0]);
    });

    it("the connection to the runtime breaks after the model ran: no conversation has the prompt", async () => {
        const h = makeRunTurnHarness({ turn: async () => ({ type: "error", message: "Connection is closed.", transportLoss: true }) });
        const result = await h.runTurn();
        expect([result.type, result.notRun, result.conversationLost]).toEqual(["error", undefined, true]);
    });

    it("the model ran, the session was lost, and the second run of the same turn did not send: the model got it, and no conversation has it", async () => {
        const runs = [lost, { type: "error", message: "before", notRun: true }];
        const h = makeRunTurnHarness({ turn: async () => runs.shift() });
        const result = await h.runTurn();
        expect(runs).toEqual([]);
        expect([result.type, result.notRun, result.conversationLost]).toEqual(["error", undefined, true]);
    });
});
